FROM node:22.23.5-bookworm-slim AS build
WORKDIR /app
COPY deploy/web-shell/package.json deploy/web-shell/package-lock.json ./
RUN npm ci
COPY deploy/web-shell/tsconfig.json ./
COPY deploy/web-shell/src ./src
RUN npm run build

FROM node:22.23.5-bookworm-slim AS production-deps
WORKDIR /app
COPY deploy/web-shell/package.json deploy/web-shell/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22.23.5-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/johanstromquist/nemo-public"
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY --from=production-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node deploy/web-shell/package.json ./package.json
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
