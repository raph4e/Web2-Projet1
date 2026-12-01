# Web2 Echecs

## Lancer le projet

- Cloner le projet et se déplacer dans le dossier deploy
- Copier le fichier .env.example en .env : cp .env.example .env
- Remplir le fichier `.env` :
  - `REGISTRY_OWNER` : raph4e
  - `IMAGE_TAG` : v2
  - `SESSION_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `POSTGRES_PASSWORD` : demander les valeurs à l'équipe (elles ne doivent jamais être mises dans le dépôt)
  - `PUBLIC_URL` : l'adresse publique du site, sans `/` à la fin
- Lancer `docker compose pull`
- Lancer la commande `docker compose up -d`

Sinon, le site web est disponible ici : https://echec.andydouangpanya.com/
