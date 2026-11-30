# Node 24 = version LTS actuelle (Node 20 n'a plus de mises à jour de sécurité depuis avril 2026).
# Alpine suffit ici : environnement léger pour exécuter Vite en conteneur.
FROM node:24-alpine

# Dossier de travail dans le conteneur
WORKDIR /app

# Copie des fichiers de dépendances du frontend
COPY frontend/package*.json ./

# Installation des dépendances du frontend
RUN npm install

# Copie du reste du code source du frontend
COPY frontend/ .

# Exposition du port du serveur de développement Vite
EXPOSE 5173

# Commande pour démarrer Vite en écoutant sur toutes les interfaces réseau
CMD ["npx", "vite", "--host", "0.0.0.0", "--port", "5173"]