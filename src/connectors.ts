import { CONNECTOR_DIR, CREDS_DIR, listConns, readConnSync, writeConn } from "./connfile.js";
import type { Profile, ProfileStore } from "./store.js";

/**
 * Workspace layout:
 *   connector/<name>/   Dockerfile + mulvcm-agent for that connection's container
 *   creds/<name>.json   the connection itself — the source of truth MulVCM reads and writes
 *
 * Every creds/*.json with a "type" is a connection; MulVCM lists it under that file's
 * name and drives the agent in the container it names.
 */

export { CONNECTOR_DIR, CREDS_DIR };

/** Profile with the values from its linked connection file applied on top. */
export function effective(p: Profile): Profile {
  if (!p.connFile) return p;
  const c = readConnSync(p.connFile);
  if (!c) return p;
  const oc = c.openconnect;
  const out: Profile = {
    ...p,
    name: c.name || p.name,
    type: c.type,
    container: c.container || p.container,
    server: oc?.server ?? "",
    protocol: oc?.protocol || "anyconnect",
    authgroup: oc?.authgroup ?? "",
    servercert: oc?.servercert ?? "",
    extraArgs: oc?.extraArgs ?? c.openvpn?.extraArgs ?? "",
    user: c.auth?.user ?? "",
    password: c.auth?.password ?? "",
    hasOtp: c.otp.enabled,
    manualOtp: c.otp.manual !== false,
    verbose: !!c.verbose,
  };
  return out;
}

/** Create a profile for every creds/*.json that doesn't have one yet. */
export function syncConnectors(store: ProfileStore): void {
  for (const { rel, slug, conn } of listConns()) {
    if (store.list().some((p) => p.connFile === rel)) continue;
    store.create({ name: conn.name || slug, type: conn.type, container: conn.container || `VPN-${conn.name || slug}`, connFile: rel });
  }
}

/** Persist a pinned cert: into the linked connection file when there is one, else the profile. */
export async function savePin(store: ProfileStore, id: string, pin: string): Promise<void> {
  const p = store.get(id);
  if (!p) return;
  const c = p.connFile ? readConnSync(p.connFile) : null;
  if (p.connFile && c) {
    await writeConn(p.connFile, { ...c, openconnect: { server: "", ...c.openconnect, servercert: pin } });
    if (p.servercert) store.update(id, { servercert: "" }); // the file is the source of truth
  } else {
    store.update(id, { servercert: pin });
  }
}
