import fs from "node:fs";
import path from "node:path";
import { WORKSPACE } from "./config.js";
import { readEnvSync, upsertEnvFile } from "./files.js";
import type { Profile, ProfileStore } from "./store.js";

/**
 * Workspace layout:
 *   connector/<name>/   Dockerfile + start.sh for that connection's container
 *   creds/<name>.env    its credentials — the source of truth MulVCM reads and writes
 *
 * Any creds/*.env with an OC_SERVER line is a connection; MulVCM lists it under that
 * file's name and execs openconnect into the container it names (OC_CONTAINER).
 */

export const CONNECTOR_DIR = "connector";
export const CREDS_DIR = "creds";

const ENV_MAP = {
  name: "OC_NAME",
  type: "VPN_TYPE",
  server: "OC_SERVER",
  protocol: "OC_PROTOCOL",
  container: "OC_CONTAINER",
  user: "OC_USER",
  password: "OC_PASSWORD",
  authgroup: "OC_AUTHGROUP",
  servercert: "OC_SERVERCERT",
  extraArgs: "OC_EXTRA_ARGS",
} as const satisfies Partial<Record<keyof Profile, string>>;

/** Profile with non-empty values from its linked .env applied on top. */
export function effective(p: Profile): Profile {
  if (!p.envFile) return p;
  const env = readEnvSync(p.envFile);
  const out = { ...p };
  for (const [field, key] of Object.entries(ENV_MAP) as [keyof typeof ENV_MAP, string][]) {
    const v = env[key];
    if (v) (out as unknown as Record<string, string>)[field] = v;
  }
  if (out.type !== "openvpn") out.type = "openconnect"; // anything else is a typo
  if (env.OC_HAS_OTP) out.hasOtp = env.OC_HAS_OTP !== "0";
  if (env.OVPN_OTP_MANUAL) out.manualOtp = env.OVPN_OTP_MANUAL !== "0";
  if (env.OC_VERBOSE) out.verbose = env.OC_VERBOSE !== "0";
  return out;
}

/** Create a profile for every creds/*.env that doesn't have one yet. */
export function syncConnectors(store: ProfileStore): void {
  let files: string[];
  try {
    files = fs.readdirSync(path.join(WORKSPACE, CREDS_DIR));
  } catch {
    return;
  }
  for (const f of files) {
    if (!f.endsWith(".env")) continue;
    const rel = `${CREDS_DIR}/${f}`;
    const env = readEnvSync(rel);
    if (!("OC_SERVER" in env)) continue;
    if (store.list().some((p) => p.envFile === rel)) continue;
    const slug = f.slice(0, -4);
    // OC_NAME is the name as it was typed; the file name is its lowercase form
    const name = env.OC_NAME || slug;
    store.create({ name, container: env.OC_CONTAINER || `VPN-${name}`, envFile: rel });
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
