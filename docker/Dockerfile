# ---- build: compile TypeScript (server + web) ----
FROM docker.io/library/node:22-alpine AS build
WORKDIR /src
COPY package.json tsconfig.json tsconfig.web.json ./
RUN npm install --no-audit --no-fund
COPY src ./src
COPY web ./web
RUN npx tsc -p tsconfig.json
RUN npx tsc -p tsconfig.web.json
RUN cp web/index.html web/style.css dist/web/

# ---- runtime: node + docker/compose CLI + openconnect (for "local" profiles) ----
FROM docker.io/library/node:22-alpine
RUN apk add --no-cache docker-cli docker-cli-compose openconnect vpnc tini
WORKDIR /app
COPY --from=build /src/dist ./dist
# first-start content of /services (copied by the entrypoint only when missing)
COPY seed ./seed
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh
ENV PORT=8080 \
    DATA_DIR=/data \
    WORKSPACE=/services \
    TOKEN=auto \
    DOCKER_BIN=docker
EXPOSE 8080
VOLUME ["/data", "/services"]
ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/entrypoint.sh"]
