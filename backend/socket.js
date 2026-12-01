import { Server } from "socket.io";
import { Chess } from "chess.js";
import { currentAccount } from "./auth.js";
import { findGame, updateGameFEN, updateGameClock, leaveGame, updatePlayersElo } from "./repository/parties.js";
import { scoreBlancDepuisFen } from "./repository/outils.js";

const TEMPS_INITIAL_MS = 300_000; // 5 minutes par joueur

export function initSocket(server) {

    if (!server) {
        return {
            on: () => { },
            to: () => ({ emit: () => { } }),
            emit: () => { },
        };
    }

    const io = new Server(server, {
        cors: {
            origin: process.env.FRONTEND_URL ?? "http://localhost:5173",
            credentials: true,
        },
    });

    // Stocke { timer, expiresAt, login, playerId, roomCode } pour connaître l'heure exacte d'expiration
    const reconnexionTimers = new Map();
    const DELAI_RECONNEXION_MS = 60_000;

    // Stocke le timeout de pendule actif par code de partie (clé : roomCode en majuscules)
    const penduleTimers = new Map();

    // Garde la trace des autres timeouts (ex. mise à jour de présence différée) pour les nettoyer à la fermeture
    const pendingTimeouts = new Set();
    let isClosing = false;

    function scheduleTimeout(fn, delayMs) {
        if (isClosing) return null;
        const timer = setTimeout(async () => {
            pendingTimeouts.delete(timer);
            if (isClosing) return;
            try {
                await fn();
            } catch (err) {
                if (!isClosing) {
                    console.error("Erreur timeout différé:", err);
                }
            }
        }, delayMs);
        timer.unref?.();
        pendingTimeouts.add(timer);
        return timer;
    }

    function cleanupAllTimers() {
        isClosing = true;

        for (const timer of pendingTimeouts) {
            clearTimeout(timer);
        }
        pendingTimeouts.clear();

        for (const entry of reconnexionTimers.values()) {
            clearTimeout(entry.timer);
        }
        reconnexionTimers.clear();

        for (const timer of penduleTimers.values()) {
            clearTimeout(timer);
        }
        penduleTimers.clear();
    }

    io.on("close", cleanupAllTimers);
    io.engine?.on("close", cleanupAllTimers);
    server.once?.("close", cleanupAllTimers);

    function annulerTimerPendule(roomCode) {
        const key = String(roomCode).toUpperCase();
        const timer = penduleTimers.get(key);
        if (timer) {
            clearTimeout(timer);
            penduleTimers.delete(key);
        }
    }

    // Calcule les temps restants réels des deux joueurs à l'instant `now`
    function getTempsActuels(game, now = Date.now()) {
        let tempsBlancMs = Number(game.temps_blanc_ms ?? TEMPS_INITIAL_MS);
        let tempsNoirMs = Number(game.temps_noir_ms ?? TEMPS_INITIAL_MS);
        const dernierCoupAt = game.dernier_coup_at ? Number(game.dernier_coup_at) : null;
        const fenTurn = game.FEN?.split(" ")[1] ?? "w";

        // Tant que dernier_coup_at est null, la pendule n'a pas encore démarré (attente du 1er coup des Blancs)
        if (game.statut === "en_cours" && dernierCoupAt) {
            const ecouleMs = Math.max(0, now - dernierCoupAt);
            if (fenTurn === "w") {
                tempsBlancMs = Math.max(0, tempsBlancMs - ecouleMs);
            } else {
                tempsNoirMs = Math.max(0, tempsNoirMs - ecouleMs);
            }
        }

        return {
            tempsBlancMs,
            tempsNoirMs,
            dernierCoupAt,
            tour: fenTurn,
        };
    }

    // Déclenche la défaite au temps si le joueur actif épuise sa pendule
    async function traiterExpirationPendule(roomCode, couleurPerdante) {
        annulerTimerPendule(roomCode);
        if (isClosing) return;
        try {
            const currentGame = await findGame(roomCode);
            if (isClosing || !currentGame || currentGame.statut !== "en_cours" || !currentGame.dernier_coup_at) return;

            const { tempsBlancMs, tempsNoirMs } = getTempsActuels(currentGame);
            const estBlancPerdant = couleurPerdante === "w";
            if (estBlancPerdant && tempsBlancMs > 0) return;
            if (!estBlancPerdant && tempsNoirMs > 0) return;

            await updateGameClock(
                currentGame.id,
                estBlancPerdant ? 0 : tempsBlancMs,
                estBlancPerdant ? tempsNoirMs : 0,
                Date.now(),
            );

            // scoreBlanc = 0 si les blancs perdent au temps, 1 si les noirs perdent au temps
            const scoreBlanc = estBlancPerdant ? 0 : 1;
            const referenceId = estBlancPerdant ? currentGame.joueur_blanc_id : currentGame.joueur_noir_id;
            const terminee = await updatePlayersElo(roomCode, referenceId, scoreBlanc);

            if (terminee && !isClosing) {
                annulerTimerReconnexion(roomCode, currentGame.joueur_blanc_id);
                annulerTimerReconnexion(roomCode, currentGame.joueur_noir_id);
                io.to(roomCode).emit("partie:terminee", {
                    code: roomCode,
                    scoreBlanc,
                    raison: "temps_ecoule",
                });
                const state = await getGameState(roomCode, io);
                if (state && !isClosing) io.to(roomCode).emit("partie:etat", state);
            }
        } catch (err) {
            if (!isClosing) {
                console.error("Erreur expiration pendule:", err);
            }
        }
    }

    // Planifie le timer serveur correspondant au temps restant du joueur dont c'est le tour
    function planifierTimerPendule(roomCode, game) {
        const key = String(roomCode).toUpperCase();
        annulerTimerPendule(key);
        if (isClosing) return;

        // Ne démarre le timer qu'une fois la pendule lancée (après le 1er coup des Blancs)
        if (!game || game.statut !== "en_cours" || !game.dernier_coup_at) return;

        const { tempsBlancMs, tempsNoirMs, tour } = getTempsActuels(game);
        const restantMs = tour === "w" ? tempsBlancMs : tempsNoirMs;

        if (restantMs <= 0) {
            traiterExpirationPendule(key, tour);
            return;
        }

        const timer = setTimeout(() => {
            penduleTimers.delete(key);
            traiterExpirationPendule(key, tour);
        }, restantMs);
        timer.unref?.();

        penduleTimers.set(key, timer);
    }

    // Retourne le décompte actif pour une partie (null s'il n'y en a pas)
    function getReconnexionActive(roomCode, game) {
        const prefix = `${roomCode}:`;
        const now = Date.now();

        for (const [key, entry] of reconnexionTimers.entries()) {
            if (!key.startsWith(prefix)) continue;

            const remainingMs = entry.expiresAt - now;
            if (remainingMs <= 0) {
                reconnexionTimers.delete(key);
                continue;
            }

            const estBlanc = Number(entry.playerId) === Number(game.joueur_blanc_id);
            const estNoir = Number(entry.playerId) === Number(game.joueur_noir_id);
            if (!estBlanc && !estNoir) continue;

            return {
                playerId: Number(entry.playerId),
                login: entry.login,
                expiresAt: entry.expiresAt,
                delaiSecondes: Math.max(1, Math.ceil(remainingMs / 1000)),
            };
        }

        return null;
    }

    /* Calcule l'etat de la partie + presense en ligne des joueurs + reconnexion en cours */
    async function getGameState(code, ioInstance) {
        if (isClosing) return null;
        const roomCode = String(code).toUpperCase();
        const game = await findGame(roomCode);
        if (!game || isClosing) {
            return null;
        }

        const sockets = await ioInstance.in(roomCode).fetchSockets();
        let whiteOnline = false;
        let blackOnline = false;
        let nbSpectateurs = 0;

        for (const s of sockets) {
            // L'identité vient du cookie de session (socket.data.account), jamais du client
            const playerId = Number(s.data.account?.id);
            const isWhite = Boolean(playerId) && playerId === Number(game.joueur_blanc_id);
            const isBlack = Boolean(playerId) && playerId === Number(game.joueur_noir_id);

            if (isWhite) whiteOnline = true;
            if (isBlack) blackOnline = true;
            if (!isWhite && !isBlack) nbSpectateurs++;
        }

        const reconnexionEnCours =
            game.statut === "en_cours" ? getReconnexionActive(roomCode, game) : null;

        const pendule = getTempsActuels(game);

        return {
            id: game.id,
            code: game.code,
            statut: game.statut,
            FEN: game.FEN ?? "start",
            joueur_blanc_id: game.joueur_blanc_id,
            joueur_noir_id: game.joueur_noir_id,
            joueur_blanc_login: game.joueur_blanc_login,
            joueur_noir_login: game.joueur_noir_login,
            whiteOnline,
            blackOnline,
            nbSpectateurs,
            reconnexionEnCours,
            tempsBlancMs: pendule.tempsBlancMs,
            tempsNoirMs: pendule.tempsNoirMs,
            dernierCoupAt: pendule.dernierCoupAt,
            tour: pendule.tour,
        };
    }

    function annulerTimerReconnexion(roomCode, playerId) {
        const timerKey = `${roomCode}:${Number(playerId)}`;
        const existing = reconnexionTimers.get(timerKey);
        if (existing) {
            clearTimeout(existing.timer);
            reconnexionTimers.delete(timerKey);
            return true;
        }
        return false;
    }

    // Planifie le délai de 60 s avec un timestamp d'expiration côté serveur
    async function planifierDelaiReconnexion(roomCode, account) {
        if (isClosing) return;
        const game = await findGame(roomCode);
        if (isClosing || !game || game.statut !== "en_cours") return;

        const playerId = Number(account.id);
        const estJoueur =
            playerId === Number(game.joueur_blanc_id) ||
            playerId === Number(game.joueur_noir_id);
        if (!estJoueur) return;

        // Évite de démarrer un timer si un autre socket du même joueur est déjà présent dans la room
        const socketsActifs = await io.in(roomCode).fetchSockets();
        const dejaConnecteAilleurs = socketsActifs.some(
            (s) => Number(s.data.account?.id) === playerId
        );
        if (dejaConnecteAilleurs || isClosing) return;

        annulerTimerReconnexion(roomCode, playerId);

        const expiresAt = Date.now() + DELAI_RECONNEXION_MS;
        const timerKey = `${roomCode}:${playerId}`;

        // ajout du timer lorsqu'en attente
        io.to(roomCode).emit("partie:reconnexion_attente", {
            code: roomCode,
            playerId,
            login: account.login,
            expiresAt,
            delaiSecondes: Math.ceil(DELAI_RECONNEXION_MS / 1000),
        });

        const timer = setTimeout(async () => {
            reconnexionTimers.delete(timerKey);
            if (isClosing) return;
            try {
                const currentGame = await findGame(roomCode);
                if (isClosing || !currentGame || currentGame.statut !== "en_cours") return;

                // Si le joueur ne s'est toujours pas reconnecté dans la room
                const sockets = await io.in(roomCode).fetchSockets();
                const estToujoursLa = sockets.some(
                    (s) => Number(s.data.account?.id) === playerId
                );
                if (estToujoursLa || isClosing) return;

                const left = await leaveGame(roomCode, playerId);
                if (left && !isClosing) {
                    annulerTimerPendule(roomCode);
                    io.to(roomCode).emit("partie:quitte", {
                        code: roomCode,
                        message: `${account.login} ne s'est pas reconnecté dans les 60 secondes.`,
                    });
                    const state = await getGameState(roomCode, io);
                    if (state && !isClosing) {
                        io.to(roomCode).emit("partie:etat", state);
                    }
                }
            } catch (err) {
                if (!isClosing) {
                    console.error("Erreur expiration 60s reconnexion:", err);
                }
            }
        }, DELAI_RECONNEXION_MS);
        timer.unref?.();

        reconnexionTimers.set(timerKey, {
            timer,
            expiresAt,
            login: account.login,
            playerId,
            roomCode,
        });
    }

    // Le portier : lit le cookie de session une seule fois, à l'ouverture de la connexion.
    // Pas de compte = spectateur (account = null) : il peut regarder, mais pas jouer.
    io.use(async (socket, next) => {
        try {
            const compte = await currentAccount(socket.request);
            socket.data.account = compte;
            next();
        } catch (err) {
            next(err);
        }
    });

    io.on("connection", (socket) => {

        // On envoie aussi l'état de la partie pour la reconnexion (exigence technique)
        socket.on("partie:rejoindre", async ({ code }) => {
            if (isClosing) return;
            const roomCode = String(code).toUpperCase();

            socket.join(roomCode);
            socket.data.code = roomCode;

            // ajout 60 s : annule le délai si le joueur revient dans la partie
            const playerId = Number(socket.data.account?.id);
            if (playerId) {
                const annule = annulerTimerReconnexion(roomCode, playerId);
                if (annule) {
                    io.to(roomCode).emit("partie:reconnexion_ok", {
                        code: roomCode,
                        playerId,
                    });
                }
            }

            const game = await findGame(roomCode);
            if (isClosing) return;
            if (!game) {
                socket.emit("partie:erreur", { message: "Partie introuvable." });
                return;
            }

            // La pendule ne démarre pas à la connexion/rejointe : elle attend le 1er coup des Blancs.
            // Si dernier_coup_at est déjà défini (partie déjà entamée), on replanifie le timer actif.
            if (game.statut === "en_cours" && game.dernier_coup_at) {
                planifierTimerPendule(roomCode, game);
            }

            // Récupère directement l'état complet avec la présence en ligne et le délai actif
            const state = await getGameState(roomCode, io);
            if (isClosing) return;
            if (!state) {
                socket.emit("partie:erreur", { message: "Partie introuvable." });
                return;
            }

            // Diffuse l'état complet à tout le monde dans le salon d'un seul coup
            io.to(roomCode).emit("partie:etat", state);
            io.to(roomCode).emit("partie:spectateurs", { nbSpectateurs: state.nbSpectateurs });
        });

        socket.on("coup:joue", async ({ code, from, to, promotion = "q" }) => {
            try {
                if (isClosing) return;
                // Vérifier que la personne est connectée (pas un spectateur)
                const account = socket.data.account;
                if (!account) {
                    socket.emit("coup:erreur", { message: "Les spectateurs ne peuvent pas jouer." });
                    return;
                }
                // Vérifier que la partie existe bel et bien
                const roomCode = String(code).toUpperCase();
                const game = await findGame(roomCode);
                if (isClosing) return;
                if (!game) {
                    socket.emit("coup:erreur", { message: "Partie introuvable." });
                    return;
                }

                // Vérifie que c'est bel et bien au tour du joueur
                const joueurBlancId = Number(game.joueur_blanc_id);
                const joueurNoirId = Number(game.joueur_noir_id);
                const idJoueur = Number(account.id);

                const estBlanc = joueurBlancId === idJoueur;
                const estNoir = joueurNoirId === idJoueur;

                if (!estBlanc && !estNoir) {
                    socket.emit("coup:erreur", { message: "Tu ne fais pas partie de cette partie." });
                    return;
                }

                // La position vient de la base de données, jamais du message du client
                const chess = game.FEN ? new Chess(game.FEN) : new Chess();
                const couleurAJouer = chess.turn();
                // Si le joueur est blanc et que le FEN dit "w", il peut jouer
                // Si le joueur est blanc et que le FEN dit "b", il ne peut pas jouer
                const couleurJoueur = estBlanc ? "w" : "b";

                if (couleurAJouer !== couleurJoueur) {
                    socket.emit("coup:erreur", { message: "Ce n'est pas ton tour." });
                    return;
                }

                // Vérifie le temps restant du joueur actif côté serveur avant d'accepter le coup
                const now = Date.now();
                let tempsBlancMs = Number(game.temps_blanc_ms ?? TEMPS_INITIAL_MS);
                let tempsNoirMs = Number(game.temps_noir_ms ?? TEMPS_INITIAL_MS);
                if (game.dernier_coup_at) {
                    const ecouleMs = Math.max(0, now - Number(game.dernier_coup_at));
                    if (couleurJoueur === "w") {
                        tempsBlancMs = Math.max(0, tempsBlancMs - ecouleMs);
                    } else {
                        tempsNoirMs = Math.max(0, tempsNoirMs - ecouleMs);
                    }
                }

                const tempsJoueurRestant = couleurJoueur === "w" ? tempsBlancMs : tempsNoirMs;
                if (tempsJoueurRestant <= 0) {
                    await updateGameClock(game.id, tempsBlancMs, tempsNoirMs, now);
                    annulerTimerPendule(roomCode);
                    const scoreBlanc = couleurJoueur === "w" ? 0 : 1;
                    const terminee = await updatePlayersElo(roomCode, account.id, scoreBlanc);
                    if (terminee && !isClosing) {
                        annulerTimerReconnexion(roomCode, joueurBlancId);
                        annulerTimerReconnexion(roomCode, joueurNoirId);
                        io.to(roomCode).emit("partie:terminee", {
                            code: roomCode,
                            scoreBlanc,
                            raison: "temps_ecoule",
                        });
                    }
                    const state = await getGameState(roomCode, io);
                    if (state && !isClosing) io.to(roomCode).emit("partie:etat", state);
                    socket.emit("coup:erreur", { message: "Temps écoulé." });
                    return;
                }

                const pieceSource = chess.get(from);
                if (!pieceSource || pieceSource.color !== couleurJoueur) {
                    socket.emit("coup:erreur", { message: "Tu ne peux pas déplacer cette pièce." });
                    return;
                }

                const move = chess.move({ from, to, promotion });
                if (!move) {
                    socket.emit("coup:erreur", { message: "Coup illégal." });
                    return;
                }

                const nouveauFen = chess.fen();

                // Enregistrer dans la DB (position + pendule mise à jour)
                const updated = await updateGameFEN(game.id, nouveauFen, account.id);
                if (!updated) {
                    socket.emit("coup:erreur", { message: "Partie inaccessible ou ce n'est pas ton tour." });
                    return;
                }

                // Démarre ou actualise l'horodatage de la pendule à partir du coup enregistré
                await updateGameClock(game.id, tempsBlancMs, tempsNoirMs, now);

                // Diffuser le coup (les rooms sont nommées avec le code en majuscules)
                io.to(roomCode).emit("coup:annonce", {
                    code: roomCode,
                    joueurId: account.id,
                    from,
                    to,
                    promotion,
                    fen: nouveauFen,
                    san: move.san,
                });

                // Fin de partie : c'est le serveur qui calcule le résultat, à partir de SA position
                const scoreBlanc = scoreBlancDepuisFen(nouveauFen);
                if (scoreBlanc !== null) {
                    annulerTimerPendule(roomCode);
                    const terminee = await updatePlayersElo(roomCode, account.id, scoreBlanc);
                    if (terminee && !isClosing) {
                        annulerTimerReconnexion(roomCode, joueurBlancId);
                        annulerTimerReconnexion(roomCode, joueurNoirId);
                        io.to(roomCode).emit("partie:terminee", { code: roomCode, scoreBlanc });
                    }
                } else {
                    const updatedGame = await findGame(roomCode);
                    if (updatedGame?.statut === "en_cours" && !isClosing) {
                        planifierTimerPendule(roomCode, updatedGame);
                    }
                }

                // Diffuse l'état actualisé (position + présence + pendule) à toute la room
                const state = await getGameState(roomCode, io);
                if (state && !isClosing) io.to(roomCode).emit("partie:etat", state);
            } catch (err) {
                if (!isClosing) {
                    console.error("Erreur coup:joue", err);
                    socket.emit("coup:erreur", { message: err.message });
                }
            }
        });

        socket.on("partie:abandonner", async ({ code }) => {
            try {
                if (isClosing) return;
                const roomCode = String(code).toUpperCase();

                // 1. Refuser les spectateurs
                const account = socket.data.account;
                if (!account) {
                    socket.emit("partie:erreur", { message: "Les spectateurs ne peuvent pas abandonner." });
                    return;
                }
                // enlever le timeKey lorsque la partie est abandonner
                annulerTimerReconnexion(roomCode, account.id);
                annulerTimerPendule(roomCode);

                // Récupère la partie avant abandon pour identifier qui a abandonné et qui gagne
                const gameAvantAbandon = await findGame(roomCode);

                // 2. Quitter la partie (refusé si le joueur ne fait pas partie de cette partie)
                const left = await leaveGame(roomCode, account.id);
                if (!left) {
                    socket.emit("partie:erreur", { message: "Tu ne fais pas partie de cette partie." });
                    return;
                }

                // scoreBlanc = 0 si les Blancs abandonnent (Noirs gagnent), 1 si les Noirs abandonnent (Blancs gagnent)
                const estBlancAbandon = Number(gameAvantAbandon?.joueur_blanc_id) === Number(account.id);
                const scoreBlanc = estBlancAbandon ? 0 : 1;

                // 3. Prévenir tout le monde dans la room avec l'auteur de l'abandon et le score résultant
                io.to(roomCode).emit("partie:quitte", {
                    code: roomCode,
                    joueurId: Number(account.id),
                    scoreBlanc,
                    message: `${account.login} a abandonné la partie`,
                });

                const state = await getGameState(roomCode, io);
                if (state && !isClosing) {
                    io.to(roomCode).emit("partie:etat", state);
                }
            } catch (err) {
                if (!isClosing) {
                    console.error("Erreur partie:abandonner", err);
                    socket.emit("partie:erreur", { message: err.message });
                }
            }
        });

        // Gestion de la déconnexion pour mettre à jour la présence instantanément
        socket.on("disconnect", async () => {
            if (isClosing) return;
            const roomCode = socket.data.code;
            if (!roomCode) return;

            try {
                scheduleTimeout(async () => {
                    const state = await getGameState(roomCode, io);
                    if (state && !isClosing) {
                        io.to(roomCode).emit("partie:etat", state);
                        io.to(roomCode).emit("partie:spectateurs", { nbSpectateurs: state.nbSpectateurs });
                    }
                }, 100);

                const account = socket.data.account;
                if (!account || isClosing) return;

                await planifierDelaiReconnexion(roomCode, account);
            } catch (err) {
                if (!isClosing) {
                    console.error("Erreur disconnect:", err);
                }
            }
        });

        socket.on("partie:observer", async ({ code }) => {
            if (isClosing || !code) return;
            const roomCode = String(code).toUpperCase();

            // Si le socket observait déjà une autre partie, on quitte l'ancienne room d'abord
            if (socket.data.code && socket.data.code !== roomCode) {
                const previousCode = socket.data.code;
                socket.leave(previousCode);
                const prevState = await getGameState(previousCode, io);
                if (prevState && !isClosing) {
                    io.to(previousCode).emit("partie:spectateurs", {
                        nbSpectateurs: prevState.nbSpectateurs,
                    });
                }
            }

            socket.join(roomCode);
            socket.data.code = roomCode;

            const state = await getGameState(roomCode, io);
            if (isClosing) return;
            if (!state) {
                socket.emit("partie:erreur", { message: "Partie introuvable." });
                return;
            }

            // Envoie l'état actuel au spectateur qui vient d'arriver et met à jour le compteur pour toute la room
            socket.emit("partie:etat", state);
            io.to(roomCode).emit("partie:spectateurs", {
                nbSpectateurs: state.nbSpectateurs,
            });
        });

        socket.on("partie:quitter_observation", async ({ code }) => {
            if (isClosing) return;
            const targetCode = String(code || socket.data.code || "").toUpperCase();
            if (!targetCode) return;

            socket.leave(targetCode);
            if (socket.data.code === targetCode) {
                socket.data.code = null;
            }

            const state = await getGameState(targetCode, io);
            if (state && !isClosing) {
                io.to(targetCode).emit("partie:spectateurs", {
                    nbSpectateurs: state.nbSpectateurs,
                });
            }
        });

        socket.on("partie:quitter_salon", async ({ code }) => {
            if (isClosing) return;
            const roomCode = String(code || socket.data.code || "").toUpperCase();
            if (!roomCode) return;

            try {
                socket.leave(roomCode);
                if (socket.data.code === roomCode) {
                    socket.data.code = null;
                }

                scheduleTimeout(async () => {
                    const state = await getGameState(roomCode, io);
                    if (state && !isClosing) {
                        io.to(roomCode).emit("partie:etat", state);
                        io.to(roomCode).emit("partie:spectateurs", { nbSpectateurs: state.nbSpectateurs });
                    }
                }, 100);

                const account = socket.data.account;
                if (!account || isClosing) return;

                await planifierDelaiReconnexion(roomCode, account);
            } catch (err) {
                if (!isClosing) {
                    console.error("Erreur partie:quitter_salon:", err);
                }
            }
        });
    });

    return io;
}