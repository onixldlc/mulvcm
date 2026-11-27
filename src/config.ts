import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export const PORT = Number(process.env.PORT ?? 8080);
export const HOST = process.env.HOST ?? "0.0.0.0";
export const WORKSPACE = path.resolve(process.env.WORKSPACE ?? "./workspace");
export const DATA_DIR = path.resolve(process.env.DATA_DIR ?? "./data");
export const STATIC_DIR = path.resolve(process.env.STATIC_DIR ?? path.join(here, "..", "web"));
/** CLI used for `exec`, `ps`, `build` (docker or podman). */
export const DOCKER_BIN = process.env.DOCKER_BIN ?? "docker";
/** Command prefix for compose, e.g. "docker compose" or "podman-compose". */
export const COMPOSE_CMD = (process.env.COMPOSE_CMD ?? `${DOCKER_BIN} compose`).split(/\s+/).filter(Boolean);
/** "auto" = generate once, persist in DATA_DIR/token, print the login link on start. */
export const TOKEN_SETTING = process.env.TOKEN ?? "auto";
