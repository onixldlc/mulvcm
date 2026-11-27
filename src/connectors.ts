import fs from "node:fs";
import path from "node:path";
import { WORKSPACE } from "./config.js";
import { readEnvSync, upsertEnvFile } from "./files.js";
import type { Profile, ProfileStore } from "./store.js";

/**
 * Connectors live in <workspace>/connectors/<name>/ with a Dockerfile and a .env.
 * An openconnect connector is one whose .env has an OC_SERVER key; MulVCM links it
 * to a VPN profile named <name> that execs into the container named <name>.
 */

export const CONNECTORS_DIR = "connectors";

const ENV_MAP = {
  server: "OC_SERVER",
  protocol: "OC_PROTOCOL",
  user: "OC_USER",
  password: "OC_PASSWORD",
  authgroup: "OC_AUTHGROUP",
  servercert: "OC_SERVERCERT",
  totpSecret: "OC_TOTP_SECRET",
  extraArgs: "OC_EXTRA_ARGS",
} as const satisfies Partial<Record<keyof Profile, string>>;

/** Profile with non-empty values from its linked .env applied on top. */
export function effective(p: Profile): Profile {
  if (!p.envFile) return p;
  const env = readEnvSync(p.envFile);
  const out = { ...p };
  for (const [field, key] of Object.entries(ENV_MAP) as [keyof typeof ENV_MAP, string][]) {
    const v = env[key];
    if (v) out[field] = v;
  }
  return out;
}

/** Create a profile for every openconnect connector that doesn't have one yet. */
export function syncConnectors(store: ProfileStore): void {
  const root = path.join(WORKSPACE, CONNECTORS_DIR);
  let dirs: fs.Dirent[];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const rel = `${CONNECTORS_DIR}/${d.name}/.env`;
    if (!("OC_SERVER" in readEnvSync(rel))) continue;
    if (store.list().some((p) => p.envFile === rel)) continue;
    store.create({ name: d.name, container: d.name, envFile: rel });
  }
}

/** Persist a pinned cert: into the linked .env when there is one, else the profile. */
export async function savePin(store: ProfileStore, id: string, pin: string): Promise<void> {
  const p = store.get(id);
  if (!p) return;
  if (p.envFile) {
    await upsertEnvFile(p.envFile, ENV_MAP.servercert, pin);
    if (p.servercert) store.update(id, { servercert: "" }); // the .env is the source of truth
  } else {
    store.update(id, { servercert: pin });
  }
}
