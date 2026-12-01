import { useEffect,useRef, useState } from "react";
import { Chess } from "chess.js";
import { Chessboard } from "react-chessboard";

function Pastille({ enLigne, taille = 12 }) {
    return (
        <span
            title={enLigne ? "En ligne" : "Hors ligne"}
            style={{
                display: "inline-block",
                width: taille,
                height: taille,
                flex: `0 0 ${taille}px`,
                borderRadius: "50%",
                backgroundColor: enLigne ? "#48c774" : "#b5b5b5",
                marginRight: 8,
            }}
        />
    );
}

// Calcule les secondes restantes à partir de l'horodatage d'expiration envoyé par le serveur
function calculerSecondesRestantes(expiresAt) {
    if (!expiresAt) return 0;
    return Math.max(0, Math.ceil((Number(expiresAt) - Date.now()) / 1000));
}

// Formate un temps en millisecondes sous forme MM:SS pour l'affichage de la pendule
function formaterChrono(ms) {
    const totalSecondes = Math.max(0, Math.ceil(Number(ms ?? 0) / 1000));
    const minutes = Math.floor(totalSecondes / 60);
    const secondes = totalSecondes % 60;
    return `${String(minutes).padStart(2, "0")}:${String(secondes).padStart(2, "0")}`;
}

function Echiquier({
    socket,
    positionInitiale,
    adversaire,
    eloBlanc,
    eloNoir,
    partieQuittee,
    erreurSauvegarde,
    partieCode,
    monJoueurId,
    joueurBlancId,
    joueurBlancLogin,
    joueurNoirLogin,
    whiteOnline,
    blackOnline,
    reconnexionEnCours,
    tempsBlancMs = 300_000,
    tempsNoirMs = 300_000,
    dernierCoupAt = null,
    partieStatut = "en_cours",
    estSpectateur = false,
    nbSpectateurs = 0,
    onPartieTerminee,
}) {
    const [nombrePoints, setNombrePoints] = useState(1);
    const [game, setGame] = useState(() => new Chess(positionInitiale));
    const [attenteReconnexion, setAttenteReconnexion] = useState(null);
    // Stocke { scoreBlanc, raison } reçu lors de l'événement "partie:terminee" ou "partie:quitte"
    const [resultatFinPartie, setResultatFinPartie] = useState(null);
    const [pendule, setPendule] = useState(() => ({
        blancMs: Number(tempsBlancMs ?? 300_000),
        noirMs: Number(tempsNoirMs ?? 300_000),
    }));
    // Mémorise l'instant de réception des valeurs déjà ajustées par le serveur pour éviter de soustraire deux fois le temps écoulé depuis dernierCoupAt
    const dernierSyncAtRef = useRef(Date.now());

    // Logique pour permettre seulement au joueur à qui est le tour de bouger les pièces.
    // monJoueurId sert seulement à l'affichage : il n'est jamais envoyé au serveur.
    const jeSuisBlanc = !estSpectateur && monJoueurId != null && Number(monJoueurId) === Number(joueurBlancId);
    const maCouleur = jeSuisBlanc ? "w" : "b";
    const monTourReel = !estSpectateur && game.turn() === maCouleur;


    const loginAdv = jeSuisBlanc ? joueurNoirLogin : joueurBlancLogin;

    const advEnLigne = jeSuisBlanc ? blackOnline : whiteOnline;

    const eloAdv = jeSuisBlanc ? eloNoir : eloBlanc;

    useEffect(() => {
        setGame(new Chess(positionInitiale));
        setResultatFinPartie(null);
    }, [positionInitiale, partieCode]);

    // Resynchronise l'affichage de la pendule à partir des valeurs autoritaires du serveur (déjà calculées côté serveur)
    useEffect(() => {
        const baseBlanc = Math.max(0, Number(tempsBlancMs ?? 300_000));
        const baseNoir = Math.max(0, Number(tempsNoirMs ?? 300_000));

        dernierSyncAtRef.current = Date.now();
        setPendule({
            blancMs: baseBlanc,
            noirMs: baseNoir,
        });
    }, [tempsBlancMs, tempsNoirMs, dernierCoupAt, partieStatut, partieQuittee, game]);

    // Défilement visuel uniquement : ne démarre que lorsque dernierCoupAt est défini (après le 1er coup des Blancs)
    // et ne décide jamais de la fin de partie côté client
    useEffect(() => {
        const partieActive =
            !partieQuittee &&
            !game.isGameOver() &&
            !resultatFinPartie &&
            partieStatut === "en_cours";
        if (!partieActive || !dernierCoupAt) return undefined;

        const baseBlanc = Math.max(0, Number(tempsBlancMs ?? 300_000));
        const baseNoir = Math.max(0, Number(tempsNoirMs ?? 300_000));
        const tourActif = game.turn();
        const originSync = dernierSyncAtRef.current;

        const intervalle = setInterval(() => {
            const ecouleDepuisSync = Math.max(0, Date.now() - originSync);
            setPendule({
                blancMs: tourActif === "w" ? Math.max(0, baseBlanc - ecouleDepuisSync) : baseBlanc,
                noirMs: tourActif === "b" ? Math.max(0, baseNoir - ecouleDepuisSync) : baseNoir,
            });
        }, 250);

        return () => clearInterval(intervalle);
    }, [tempsBlancMs, tempsNoirMs, dernierCoupAt, partieStatut, partieQuittee, resultatFinPartie, game]);

    // Synchronise le décompte actif reçu via l'état de la partie (utile au rafraîchissement)
    useEffect(() => {
        if (!reconnexionEnCours) {
            setAttenteReconnexion(null);
            return;
        }

        // N'affiche l'alerte qu'aux autres joueurs / spectateurs
        if (!estSpectateur && Number(reconnexionEnCours.playerId) === Number(monJoueurId)) {
            setAttenteReconnexion(null);
            return;
        }

        const expiresAt = reconnexionEnCours.expiresAt
            ? Number(reconnexionEnCours.expiresAt)
            : Date.now() + Number(reconnexionEnCours.delaiSecondes || 60) * 1000;

        const secondes = calculerSecondesRestantes(expiresAt);
        if (secondes <= 0) {
            setAttenteReconnexion(null);
            return;
        }

        setAttenteReconnexion({
            playerId: Number(reconnexionEnCours.playerId),
            login: reconnexionEnCours.login || "Le joueur",
            expiresAt,
            secondes,
        });
    }, [reconnexionEnCours, estSpectateur, monJoueurId]);

    useEffect(() => {
        if (!partieCode || !socket) return undefined;

        const handleCoupAnnonce = (data) => {
            setGame(new Chess(data.fen));
        };

        const handleCoupErreur = ({ message }) => {
            alert(message);
        };

        const handleAttente = ({ code, playerId, login, expiresAt, delaiSecondes = 60 }) => {
            if (code !== partieCode) return;
            // N'affiche l'alerte qu'aux autres joueurs / spectateurs
            if (!estSpectateur && Number(playerId) === Number(monJoueurId)) return;

            const finTimestamp = expiresAt
                ? Number(expiresAt)
                : Date.now() + Number(delaiSecondes) * 1000;

            const secondes = calculerSecondesRestantes(finTimestamp);
            if (secondes <= 0) return;

            setAttenteReconnexion({
                playerId: Number(playerId),
                login: login || "Le joueur",
                expiresAt: finTimestamp,
                secondes,
            });
        };

        const handleOk = ({ code, playerId }) => {
            if (code !== partieCode) return;
            setAttenteReconnexion((prev) => {
                if (!prev) return null;
                if (playerId && Number(prev.playerId) !== Number(playerId)) return prev;
                return null;
            });
        };

        const handlePartieTerminee = (payload) => {
            if (payload?.code && String(payload.code).toUpperCase() !== String(partieCode).toUpperCase()) {
                return;
            }
            setAttenteReconnexion(null);
            setResultatFinPartie({
                scoreBlanc: payload?.scoreBlanc ?? null,
                raison: payload?.raison ?? null,
            });
        };

        const handlePartieQuitteEvent = (payload) => {
            if (payload?.code && String(payload.code).toUpperCase() !== String(partieCode).toUpperCase()) {
                return;
            }
            setAttenteReconnexion(null);
            if (payload?.scoreBlanc !== undefined && payload?.scoreBlanc !== null) {
                setResultatFinPartie({
                    scoreBlanc: payload.scoreBlanc,
                    raison: "abandon",
                });
            }
        };

        const handleFinPartie = () => {
            setAttenteReconnexion(null);
        };

        socket.on("coup:annonce", handleCoupAnnonce);
        socket.on("coup:erreur", handleCoupErreur);
        socket.on("partie:reconnexion_attente", handleAttente);
        socket.on("partie:reconnexion_ok", handleOk);
        socket.on("partie:quitte", handlePartieQuitteEvent);
        socket.on("partie:quitte", handleFinPartie);
        socket.on("partie:terminee", handlePartieTerminee);

        return () => {
            socket.off("coup:annonce", handleCoupAnnonce);
            socket.off("coup:erreur", handleCoupErreur);
            socket.off("partie:reconnexion_attente", handleAttente);
            socket.off("partie:reconnexion_ok", handleOk);
            socket.off("partie:quitte", handlePartieQuitteEvent);
            socket.off("partie:quitte", handleFinPartie);
            socket.off("partie:terminee", handlePartieTerminee);
        };
    }, [partieCode, socket, monJoueurId, estSpectateur]);

    // Décompte de seconde en seconde pour l'affichage visuel
    useEffect(() => {
        if (!attenteReconnexion?.expiresAt) return undefined;

        const intervalle = setInterval(() => {
            const restantes = calculerSecondesRestantes(attenteReconnexion.expiresAt);
            if (restantes <= 0) {
                setAttenteReconnexion(null);
            } else {
                setAttenteReconnexion((prev) =>
                    prev ? { ...prev, secondes: restantes } : null
                );
            }
        }, 500);

        return () => clearInterval(intervalle);
    }, [attenteReconnexion?.expiresAt]);

    // Met à jour le nombre de points affichés pour l'animation de l'attente de l'adversaire
    useEffect(() => {
        if (estSpectateur || monTourReel || game.isGameOver() || resultatFinPartie) return undefined;

        const intervalle = setInterval(() => {
            setNombrePoints((points) => points === 3 ? 1 : points + 1);
        }, 500);

        return () => clearInterval(intervalle);
    }, [estSpectateur, monTourReel, game, resultatFinPartie]);
    // Detecte lorsque partie terminer 
    const partieTermineeNotifieeRef = useRef(false);

    useEffect(() => {
        partieTermineeNotifieeRef.current = false;
    }, [partieCode, positionInitiale]);

    useEffect(() => {
        if (estSpectateur || !game.isGameOver() || partieTermineeNotifieeRef.current) return undefined;
        partieTermineeNotifieeRef.current = true;
        onPartieTerminee?.();
    }, [estSpectateur, game, onPartieTerminee]);

    // Émet l'événement d'abandon vers le serveur pour déclarer forfait et donner la victoire à l'adversaire
    function handleAbandonner() {
        if (!socket || !partieCode || estSpectateur || partieEstTerminee) return;
        socket.emit("partie:abandonner", { code: partieCode });
    }

    // Gestion du déplacement via react-chessboard et chess.js
    function onDrop(sourceSquare, targetSquare) {
        const current = new Chess(game.fen());
        if (estSpectateur) return false;
        if (!monTourReel || current.turn() !== maCouleur || game.isGameOver() || resultatFinPartie) return false;

        const piece = current.get(sourceSquare);
        if (!piece) return false;

        if (piece.color !== maCouleur) {
            return false;
        }

        try {
            const gameCopy = new Chess(game.fen());
            const result = gameCopy.move({
                from: sourceSquare,
                to: targetSquare,
                promotion: "q",
            });

            if (result) {
                socket.emit("coup:joue", {
                    code: partieCode,
                    from: sourceSquare,
                    to: targetSquare,
                    promotion: "q",
                });

                setGame(gameCopy);
                return true;
            }
        } catch {
            return false;
        }

        return false;
    }

    // Construit le texte décrivant le gagnant ou le match nul à partir de scoreBlanc (ou de la position)
    const getTexteGagnant = () => {
        const nomBlanc = joueurBlancLogin || "Blancs";
        const nomNoir = joueurNoirLogin || "Noirs";

        let score = resultatFinPartie?.scoreBlanc;
        if (score === undefined || score === null) {
            if (game.isCheckmate()) {
                score = game.turn() === "w" ? 0 : 1;
            } else if (game.isDraw() || game.isStalemate()) {
                score = 0.5;
            }
        }

        if (score === 1) return `Victoire de ${nomBlanc} (Blancs)`;
        if (score === 0) return `Victoire de ${nomNoir} (Noirs)`;
        if (score === 0.5) return "Match nul";
        return null;
    };

    // Détermine le message de titre en fonction de l'état du jeu
    const getTitreMessage = () => {
        if (partieQuittee) return partieQuittee;
        const texteGagnant = getTexteGagnant();
        if (texteGagnant) return `${texteGagnant} !`;
        if (game.isCheckmate()) return "Échec et mat !";
        if (game.isDraw()) return "Match nul !";
        if (game.isStalemate()) return "Pat ! (Match nul)";
        if (resultatFinPartie?.raison === "temps_ecoule") return "Temps écoulé !";
        if (estSpectateur) {
            const tourTexte = game.turn() === "w" ? "Blancs" : "Noirs";
            return `Mode spectateur — Tour des ${tourTexte}`;
        }

        return monTourReel
            ? "À vous de jouer!"
            : `En attente de l’adversaire${".".repeat(nombrePoints)}`;
    };

    const tourActif = game.turn();
    const texteGagnant = getTexteGagnant();
    const partieEstTerminee = Boolean(partieQuittee || game.isGameOver() || resultatFinPartie);

    return (
        <div className="hero-body p-0">
            <div className="container pt-4 has-text-centered">
                <h1 className="title has-text-centered has-text-white">
                    {getTitreMessage()}
                </h1>
                <div className="mb-3">
                    <span className="tag is-dark has-text-white is-medium">
                        Spectateurs : <strong className="has-text-white ml-1">{nbSpectateurs}</strong>
                    </span>
                </div>
                {erreurSauvegarde && (
                    <p className="has-text-danger-light mb-4" role="alert">
                        Erreur lors de l'enregistrement : {erreurSauvegarde}
                    </p>
                )}

                {attenteReconnexion && !partieQuittee && !game.isGameOver() && !resultatFinPartie && (
                    <div className="notification is-warning mb-4 mx-auto" style={{ maxWidth: "520px" }} role="status">
                        Le joueur <strong>{attenteReconnexion.login}</strong> est déconnecté, veuillez patienter{" "}
                        <strong>{attenteReconnexion.secondes}</strong> de seconde sinon il sera déclaré forfait.
                    </div>
                )}

                {/* --- AFFICHAGE PERMANENT DES PSEUDOS ET DES PASTILLES DE PRÉSENCE --- */}
                <div className="has-text-white mb-4">
                    {estSpectateur ? (
                        <div className="is-flex is-justify-content-center is-flex-wrap-wrap" style={{ gap: "1.5rem" }}>
                            <p className="is-flex is-align-items-center">
                                <Pastille enLigne={!!whiteOnline} />
                                <span>Blancs : <strong>{joueurBlancLogin || "En attente"}</strong></span>
                            </p>
                            <p className="is-flex is-align-items-center">
                                <Pastille enLigne={!!blackOnline} />
                                <span>Noirs : <strong>{joueurNoirLogin || "En attente"}</strong></span>
                            </p>
                        </div>
                    ) : (
                        <p className="is-flex is-align-items-center is-justify-content-center">
                            <Pastille enLigne={!!advEnLigne} />
                            <span>Adversaire : <strong>{loginAdv ?? adversaire}</strong></span>
                            {eloAdv && <span className="tag is-dark ml-2">Elo : {eloAdv}</span>}
                        </p>
                    )}
                </div>

                {/* --- PENDULE (AFFICHAGE DU TEMPS RESTANT) --- */}
                <div className="is-flex is-justify-content-center is-flex-wrap-wrap mb-4" style={{ gap: "1rem" }}>
                    <span className={`tag is-medium ${tourActif === "w" ? "is-info" : "is-dark has-text-white"}`}>
                        Blancs ({joueurBlancLogin || "Blancs"}) : <strong className="ml-1">{formaterChrono(pendule.blancMs)}</strong>
                    </span>
                    <span className={`tag is-medium ${tourActif === "b" ? "is-info" : "is-dark has-text-white"}`}>
                        Noirs ({joueurNoirLogin || "Noirs"}) : <strong className="ml-1">{formaterChrono(pendule.noirMs)}</strong>
                    </span>
                </div>

                {/* --- BOUTON ABANDONNER POUR LE JOUEUR ACTIF --- */}
                {!estSpectateur && !partieEstTerminee && partieCode && (
                    <div className="mb-4">
                        <button
                            type="button"
                            className="button is-danger is-outlined is-small"
                            onClick={handleAbandonner}
                        >
                            Abandonner
                        </button>
                    </div>
                )}

                {/* --- MESSAGE DE FIN DE PARTIE SI NÉCESSAIRE --- */}
                {partieEstTerminee && (
                    <div className="mb-4">
                        {texteGagnant && (
                            <p className="has-text-white has-text-weight-bold mb-1">
                                Gagnant : {texteGagnant}
                            </p>
                        )}
                        <p className="has-text-white">
                            {resultatFinPartie?.raison === "abandon"
                                ? "La partie est terminée par abandon."
                                : resultatFinPartie?.raison === "temps_ecoule"
                                    ? "La partie est terminée par dépassement de temps."
                                    : game.isCheckmate()
                                        ? "La partie est terminée par échec et mat."
                                        : game.isDraw() || game.isStalemate()
                                            ? "La partie s'est terminée sur un match nul."
                                            : "La partie est terminée."}
                        </p>
                    </div>
                )}

                {/* --- L'ÉCHIQUIER --- */}
                {!partieQuittee && (
                    <div
                        className="mx-auto"
                        style={{
                            width: "min(90vw, 480px)",
                            maxWidth: "100%",
                        }}
                    >
                        <div className="box p-3 has-background-light">
                            <Chessboard
                                position={game.fen()}
                                boardOrientation={jeSuisBlanc ? "white":"black"}
                                onPieceDrop={onDrop}
                                arePiecesDraggable={!estSpectateur && monTourReel && !game.isGameOver() && !resultatFinPartie}
                            />
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}

export default Echiquier;