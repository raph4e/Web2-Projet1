import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { findOrCreateAccount } from '../repository/joueurs.js';
import { createGame, findGame, joinGame, leaveGame, updateGameClock } from '../repository/parties.js';
import db from '../db.js';

// Les tests s'exécutent sur la base configurée par db.js (PostgreSQL via DATABASE_URL ou le port local).
// Chaque test crée ses propres joueurs et nettoie les tables avant de démarrer pour éviter les interférences.
beforeEach(async () => {
  // db.query() retourne une promesse : plus besoin de l'envelopper dans new Promise
  for (const table of ['coups', 'parties', 'joueurs']) {
    await db.query(`DELETE FROM ${table}`);
  }
});

let prochainId = 1;
function nouveauJoueur() {
  const id = prochainId++;
  return findOrCreateAccount({ githubId: id, login: `joueur${id}`, name: null, avatarUrl: null });
}

test('createGame renvoie un code de 6 caracteres en majuscules', async () => {
  const joueur = await nouveauJoueur();

  const code = await createGame(joueur.id);

  assert.match(code, /^[0-9A-F]{6}$/);
});

test('createGame initialise la pendule a 5 minutes (300000 ms) par joueur', async () => {
  const joueur = await nouveauJoueur();

  const code = await createGame(joueur.id);
  const partie = await findGame(code);

  assert.equal(partie.statut, 'en_attente');
  assert.equal(partie.temps_blanc_ms, 300000);
  assert.equal(partie.temps_noir_ms, 300000);
  assert.equal(partie.dernier_coup_at, null);
});

test('createGame refuse une 2e partie pour le meme joueur', async () => {
  const joueur = await nouveauJoueur();
  await createGame(joueur.id);

  assert.equal(await createGame(joueur.id), null);
});

test('joinGame refuse de rejoindre sa propre partie', async () => {
  const joueur = await nouveauJoueur();
  const code = await createGame(joueur.id);

  assert.equal(await joinGame(code, joueur.id), null);
});

test('joinGame renvoie l\'adversaire et passe la partie en cours', async () => {
  const blanc = await nouveauJoueur();
  const noir = await nouveauJoueur();
  const code = await createGame(blanc.id);

  const resultat = await joinGame(code, noir.id);

  assert.equal(resultat.adversaire, blanc.login);
  assert.equal(resultat.joueur_est_blanc, 0);
  assert.equal(resultat.monTour, false);
  assert.equal(resultat.temps_blanc_ms, 300000);
  assert.equal(resultat.temps_noir_ms, 300000);
  assert.equal(resultat.dernier_coup_at, null);

  const partie = await findGame(code);
  assert.equal(partie.statut, 'en_cours');
  assert.equal(partie.joueur_noir_login, noir.login);
  // dernier_coup_at reste null à l'arrivée du 2e joueur tant que le 1er coup n'a pas démarré la pendule
  assert.equal(partie.dernier_coup_at, null);
});

test('joinGame refuse un 3e joueur', async () => {
  const blanc = await nouveauJoueur();
  const noir = await nouveauJoueur();
  const troisieme = await nouveauJoueur();
  const code = await createGame(blanc.id);
  await joinGame(code, noir.id);

  assert.equal(await joinGame(code, troisieme.id), null);
});

test('updateGameClock met a jour les temps et dernier_coup_at sur une partie en cours', async () => {
  const blanc = await nouveauJoueur();
  const noir = await nouveauJoueur();
  const code = await createGame(blanc.id);
  const partieEnCours = await joinGame(code, noir.id);

  const horodatage = Date.now() + 1000;
  const modifie = await updateGameClock(partieEnCours.id, 245000, 290000, horodatage);
  assert.equal(modifie, true);

  const partie = await findGame(code);
  assert.equal(partie.temps_blanc_ms, 245000);
  assert.equal(partie.temps_noir_ms, 290000);
  assert.equal(Number(partie.dernier_coup_at), horodatage);
});

test('leaveGame refuse un joueur qui n\'est pas dans la partie', async () => {
  const blanc = await nouveauJoueur();
  const intrus = await nouveauJoueur();
  const code = await createGame(blanc.id);

  assert.equal(await leaveGame(code, intrus.id), false);
});

test('leaveGame marque la partie comme quittee', async () => {
  const blanc = await nouveauJoueur();
  const code = await createGame(blanc.id);

  assert.equal(await leaveGame(code, blanc.id), true);

  const partie = await findGame(code);
  // leaveGame enregistre le statut 'terminee' dans la base lorsqu'un joueur quitte
  assert.equal(partie.statut, 'terminee');
  assert.equal(partie.resultat, blanc.login);
  // On ne peut pas quitter deux fois
  assert.equal(await leaveGame(code, blanc.id), false);
});

test('apres avoir quitte, le joueur peut creer une nouvelle partie', async () => {
  const joueur = await nouveauJoueur();
  const code = await createGame(joueur.id);
  await leaveGame(code, joueur.id);

  assert.ok(await createGame(joueur.id));
});

test('findGame renvoie undefined pour un code inconnu', async () => {
  assert.equal(await findGame('ZZZZZZ'), undefined);
});