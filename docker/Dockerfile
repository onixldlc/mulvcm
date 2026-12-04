# ---- build: compile TypeScript (server + web) ----
FROM docker.io/library/node:22-alpine AS build
WORKDIR /src
COPY package.json tsconfig.json tsconfig.web.json ./
RUN npm install --no-audit --no-fund
COPY src ./src
COPY web ./web
COPY scripts ./scripts
# compiles server + web and copies index.html, style.css and Monaco's vs/ into dist/web
RUN npm run build

# ---- runtime: node + docker/compose CLI ----
FROM docker.io/library/node:22-alpine
RUN apk add --no-cache docker-cli docker-cli-compose tini
WORKDIR /app
COPY --from=build /src/dist ./dist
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
