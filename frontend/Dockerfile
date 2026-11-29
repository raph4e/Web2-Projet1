# --- Étape "dev" : serveur Vite (utilisé par docker-compose.yml en développement)
FROM node:24-alpine AS dev
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
EXPOSE 5173
CMD ["npx", "vite", "--host", "0.0.0.0", "--port", "5173"]

# --- Étape "build" : compile le React en fichiers statiques (dist/)
FROM dev AS build
RUN npm run build

# --- Étape finale (prod) : nginx sert le build et relaie l'API + WebSocket
FROM nginx:alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80