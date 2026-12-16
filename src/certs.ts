import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CERT_HOSTS } from "./config.js";
import { CERTS_DIR } from "./connfile.js";
import { mkdirOwned, resolveSafe } from "./files.js";

export const CERT_FILE = "mulvcm.crt";
export const KEY_FILE = "mulvcm.key";

/**
 * One self-signed certificate for nginx in every connector, made fresh on every MulVCM
 * start into certs/ (mounted read-only on each connector's /etc/nginx/ssl). One pair for
 * all of them, so the browser has a single certificate to trust. Connectors pick up a
 * new one on their next (re)start.
 */
/** localhost, mulvcm, 127.0.0.1 and CERT_HOSTS, as openssl's subjectAltName list */
export function subjectAltNames(): string {
  const ip = /^(\d{1,3}\.){3}\d{1,3}$|:/;
  const names = ["localhost", "mulvcm", "127.0.0.1", ...CERT_HOSTS];
  return [...new Set(names)].map((n) => (ip.test(n) ? `IP:${n}` : `DNS:${n}`)).join(",");
}

export async function renewCert(): Promise<void> {
  const dir = resolveSafe(CERTS_DIR);
  await mkdirOwned(dir);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mulvcm-cert-"));
  try {
    await new Promise<void>((resolve, reject) =>
      execFile(
        "openssl",
        [
          "req", "-x509", "-nodes", "-newkey", "rsa:2048", "-days", "365",
          "-subj", "/CN=mulvcm",
          "-addext", `subjectAltName=${subjectAltNames()}`,
          "-keyout", path.join(tmp, KEY_FILE), "-out", path.join(tmp, CERT_FILE),
        ],
        (err, _out, stderr) => (err ? reject(new Error(stderr.trim() || err.message)) : resolve()),
      ),
    );
    // copy, not rename: tmp may sit on another filesystem than the workspace
    for (const [f, mode] of [[KEY_FILE, 0o600], [CERT_FILE, 0o644]] as const) {
      const dst = path.join(dir, f);
      await fs.copyFile(path.join(tmp, f), dst);
      await fs.chmod(dst, mode);
      // the services folder's owner, like every file MulVCM writes
      const st = await fs.stat(dir);
      if (process.getuid?.() === 0) await fs.chown(dst, st.uid, st.gid).catch(() => {});
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}
