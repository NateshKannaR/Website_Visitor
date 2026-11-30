FROM node:24-bookworm-slim AS build
WORKDIR /app
ENV MONGOMS_DISABLE_POSTINSTALL=1
COPY package*.json ./
COPY frontend ./frontend
RUN --mount=type=secret,id=npm_ca,target=/run/secrets/npm_ca.pem \
    if [ -f /run/secrets/npm_ca.pem ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/npm_ca.pem; fi; \
    npm ci --no-audit --no-fund && npm run build && npm prune --omit=dev --offline --no-audit --no-fund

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
