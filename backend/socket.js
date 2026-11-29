import { Server } from "socket.io";
import { Chess } from "chess.js";
import { currentAccount } from "./auth.js";
import { findGame, updateGameFEN, leaveGame, updatePlayersElo } from "./repository/parties.js";
import { scoreBlancDepuisFen } from "./repository/outils.js";

/* Calcule l'etat de la partie + presense en ligne des joueurs  */

async function getGameState(code, ioInstance) {
    const roomCode = String(code).toUpperCase();
    const game = await findGame(code.toUpperCase());
    if (!game) {
        return null;
    }

    const sockets = await ioInstance.in(code).fetchSockets();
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
    };
}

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

    const reconnexionTimers = new Map();
    const DELAI_RECONNEXION_MS = 60_000;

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
            const roomCode = String(code).toUpperCase();

            socket.join(roomCode);
            socket.data.code = roomCode;
            //ajout  60 s
            const playerId = Number(socket.data.account?.id);
            if (playerId) {
                const timerKey = `${roomCode}:${playerId}`;
                if (reconnexionTimers.has(timerKey)) {
                    clearTimeout(reconnexionTimers.get(timerKey));
                    reconnexionTimers.delete(timerKey);
                    io.to(roomCode).emit("partie:reconnexion_ok", {
                        code: roomCode,
                        playerId,
                    });
                }
            }

            const game = await findGame(roomCode);
            if (!game) {
                socket.emit("partie:erreur", { message: "Partie introuvable." });
                return;
            }

            // Récupère directement l'état complet avec la présence en ligne
            const state = await getGameState(roomCode, io);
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
                // Vérifier que la personne est connectée (pas un spectateur)
                const account = socket.data.account;
                if (!account) {
                    socket.emit("coup:erreur", { message: "Les spectateurs ne peuvent pas jouer." });
                    return;
                }
                // Vérifier que la partie existe bel et bien
                const game = await findGame(code.toUpperCase());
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

                // Enregistrer dans la DB
                const updated = await updateGameFEN(game.id, nouveauFen, account.id);
                if (!updated) {
                    socket.emit("coup:erreur", { message: "Partie inaccessible ou ce n'est pas ton tour." });
                    return;
                }

                // Diffuser le coup (les rooms sont nommées avec le code en majuscules)
                const roomCode = String(code).toUpperCase();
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
                    const terminee = await updatePlayersElo(roomCode, account.id, scoreBlanc);
                    if (terminee) {
                        io.to(roomCode).emit("partie:terminee", { code: roomCode, scoreBlanc });
                    }
                }

                // Diffuse l'état actualisé (position + présence) à toute la room
                const state = await getGameState(roomCode, io);
                if (state) io.to(roomCode).emit("partie:etat", state);
            } catch (err) {
                console.error("Erreur coup:joue", err);
                socket.emit("coup:erreur", { message: err.message });
            }
        });

        socket.on("partie:abandonner", async ({ code }) => {
            try {
                const roomCode = String(code).toUpperCase();

                // 1. Refuser les spectateurs
                const account = socket.data.account;
                if (!account) {
                    socket.emit("partie:erreur", { message: "Les spectateurs ne peuvent pas abandonner." });
                    return;
                }
                // enlever le timeKey lorsque la partie est abandonner         
                const timerKey = `${roomCode}:${account.id}`;
                if (reconnexionTimers.has(timerKey)) {
                    clearTimeout(reconnexionTimers.get(timerKey));
                    reconnexionTimers.delete(timerKey);
                }

                // 2. Quitter la partie (refusé si le joueur ne fait pas partie de cette partie)
                const left = await leaveGame(roomCode, account.id);
                if (!left) {
                    socket.emit("partie:erreur", { message: "Tu ne fais pas partie de cette partie." });
                    return;
                }

                // 3. Prévenir tout le monde dans la room
                io.to(roomCode).emit("partie:quitte", {
                    code: roomCode,
                    message: `${account.login} a abandonné la partie`,
                });
            } catch (err) {
                console.error("Erreur partie:abandonner", err);
                socket.emit("partie:erreur", { message: err.message });
            }
        });

        // Gestion de la déconnexion pour mettre à jour la présence instantanément
        socket.on("disconnect", async () => {
            const roomCode = socket.data.code;
            if (roomCode) {
                try {
                    setTimeout(async () => {
                        const state = await getGameState(roomCode, io);
                        if (state) {
                            io.to(roomCode).emit("partie:etat", state);
                            io.to(roomCode).emit("partie:spectateurs", { nbSpectateurs: state.nbSpectateurs });
                        }
                    }, 100);
                    const account = socket.data.account;
                    if (!account) return;

                    const game = await findGame(roomCode);
                    if (!game || game.statut !== "en_cours") return;

                    const playerId = Number(account.id);
                    const estJoueur =
                        playerId === Number(game.joueur_blanc_id) ||
                        playerId === Number(game.joueur_noir_id);
                    if (!estJoueur) return;

                    const timerKey = `${roomCode}:${playerId}`;
                    if (reconnexionTimers.has(timerKey)) {
                        clearTimeout(reconnexionTimers.get(timerKey));
                    }
                    // ajout du timer lorsqu'en attente
                    io.to(roomCode).emit("partie:reconnexion_attente", {
                        code: roomCode,
                        playerId,
                        login: account.login,
                        delaiSecondes: 60,
                    });
                    const timer = setTimeout(async () => {
                        reconnexionTimers.delete(timerKey);
                        try {
                            const currentGame = await findGame(roomCode);
                            if (!currentGame || currentGame.statut !== "en_cours") return;

                            // Si le joueur ne s'est toujours pas reconnecté dans la room
                            const sockets = await io.in(roomCode).fetchSockets();
                            const estToujoursLa = sockets.some(
                                (s) => Number(s.data.account?.id) === playerId
                            );
                            if (estToujoursLa) return;

                            const left = await leaveGame(roomCode, playerId);
                            if (left) {
                                                                io.to(roomCode).emit("partie:quitte", {
                                    code: roomCode,
                                    message                                        : `${account.login} ne s'est pas reconnecté dans les 60 secondes.`,
                                });
                            }
                        } catch (err) {
                            console.error("Erreur expiration 60s reconnexion:", err);
                        }
                    }, DELAI_RECONNEXION_MS);

                    reconnexionTimers.set(timerKey, timer);
                } catch (err) {
                    console.error("Erreur disconnect:", err);
                }
            }
        });
        socket.on("partie:observer", async ({ code }) => {
            if (!code) return;
            const roomCode = String(code).toUpperCase();

            // Si le socket observait déjà une autre partie, on quitte l'ancienne room d'abord
            if (socket.data.code && socket.data.code !== roomCode) {
                const previousCode = socket.data.code;
                socket.leave(previousCode);
                const prevState = await getGameState(previousCode, io);
                if (prevState) {
                    io.to(previousCode).emit("partie:spectateurs", {
                        nbSpectateurs: prevState.nbSpectateurs,
                    });
                }
            }

            socket.join(roomCode);
            socket.data.code = roomCode;

            const state = await getGameState(roomCode, io);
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
            const targetCode = String(code || socket.data.code || "").toUpperCase();
            if (!targetCode) return;

            socket.leave(targetCode);
            if (socket.data.code === targetCode) {
                socket.data.code = null;
            }

            const state = await getGameState(targetCode, io);
            if (state) {
                io.to(targetCode).emit("partie:spectateurs", {
                    nbSpectateurs: state.nbSpectateurs,
                });
            }
        });
        socket.on("partie:quitter_salon", async ({ code }) => {
            const roomCode = String(code || socket.data.code || "").toUpperCase();
            if (!roomCode) return;

            try {
                socket.leave(roomCode);
                if (socket.data.code === roomCode) {
                    socket.data.code = null;
                }

                setTimeout(async () => {
                    const state = await getGameState(roomCode, io);
                    if (state) {
                        io.to(roomCode).emit("partie:etat", state);
                        io.to(roomCode).emit("partie:spectateurs", { nbSpectateurs: state.nbSpectateurs });
                    }
                }, 100);

                const account = socket.data.account;
                if (!account) return;

                const game = await findGame(roomCode);
                if (!game || game.statut !== "en_cours") return;

                const playerId = Number(account.id);
                const estJoueur =
                    playerId === Number(game.joueur_blanc_id) ||
                    playerId === Number(game.joueur_noir_id);
                if (!estJoueur) return;

                const timerKey = `${roomCode}:${playerId}`;
                if (reconnexionTimers.has(timerKey)) {
                    clearTimeout(reconnexionTimers.get(timerKey));
                }

                io.to(roomCode).emit("partie:reconnexion_attente", {
                    code: roomCode,
                    playerId,
                    login: account.login,
                    delaiSecondes: 60,
                });

                const timer = setTimeout(async () => {
                    reconnexionTimers.delete(timerKey);
                    try {
                        const currentGame = await findGame(roomCode);
                        if (!currentGame || currentGame.statut !== "en_cours") return;

                        const sockets = await io.in(roomCode).fetchSockets();
                        const estToujoursLa = sockets.some(
                            (s) => Number(s.data.account?.id) === playerId
                        );
                        if (estToujoursLa) return;

                        const left = await leaveGame(roomCode, playerId);
                        if (left) {
                            io.to(roomCode).emit("partie:quitte", {
                                code: roomCode,
                                message: `${account.login} ne s'est pas reconnecté dans les 60 secondes.`,
                            });
                        }
                    } catch (err) {
                        console.error("Erreur expiration 60s reconnexion:", err);
                    }
                }, DELAI_RECONNEXION_MS);

                reconnexionTimers.set(timerKey, timer);
            } catch (err) {
                console.error("Erreur partie:quitter_salon:", err);
            }
        });
    });

    return io;
}