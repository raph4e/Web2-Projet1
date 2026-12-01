# Le contexte de build est la racine du dépôt (voir ci.yml / publish-v2.yml),
# d'où les chemins "frontend/..." ci-dessous.

# --- Étape "dev" : serveur Vite (utilisé par docker-compose.yml en développement)
# Node 24 = version LTS actuelle (Node 20 n'a plus de mises à jour de sécurité depuis avril 2026).
FROM node:24-alpine AS dev
WORKDIR /app
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ .
EXPOSE 5173
CMD ["npx", "vite", "--host", "0.0.0.0", "--port", "5173"]

# --- Étape "build" : compile le React en fichiers statiques (dist/)
FROM dev AS build
RUN npm run build

# --- Étape finale (prod) : nginx sert le build et relaie l'API + WebSocket
FROM nginx:alpine
COPY frontend/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
