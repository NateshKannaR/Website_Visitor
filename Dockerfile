FROM node:24-bookworm-slim AS build
WORKDIR /app
ENV MONGOMS_DISABLE_POSTINSTALL=1
COPY package*.json ./
RUN npm ci
COPY frontend ./frontend
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/frontend/dist ./frontend/dist
COPY --chown=node:node package.json ./
COPY --chown=node:node backend ./backend
COPY --chown=node:node database ./database
COPY --chown=node:node tracker ./tracker
USER node
EXPOSE 3000
CMD ["node", "backend/server.js"]
