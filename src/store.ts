import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./config.js";
import { HttpError } from "./util.js";

export interface Profile {
  id: string;
  name: string;
  /** Container to `exec` openconnect in. Empty = run inside the mulvcm container. */
  container: string;
  server: string;
  protocol: string;
  user: string;
  password: string;
  authgroup: string;
  /** e.g. pin-sha256:xxxx — filled automatically when you trust a cert. */
  servercert: string;
  /** base32 secret or otpauth:// URI; when set, OTP prompts are answered automatically. */
  totpSecret: string;
  extraArgs: string;
  autoStart: boolean;
  autoRestart: boolean;
  /** Pin unknown certs without asking (convenient, but trusts whatever cert you get). */
  autoTrustCert: boolean;
  /**
   * Workspace-relative .env (connectors/<name>/.env) whose OC_* values override the
   * fields above; pinned certs are written back there. Empty = profile-only.
   */
  envFile: string;
}

export type PublicProfile = Profile & { hasPassword: boolean; hasTotp: boolean };

export interface ProfileInput extends Partial<Omit<Profile, "id">> {
  clearPassword?: boolean;
  clearTotp?: boolean;
}

const DEFAULTS: Omit<Profile, "id"> = {
  name: "",
  container: "",
  server: "",
  protocol: "anyconnect",
  user: "",
  password: "",
  authgroup: "",
  servercert: "",
  totpSecret: "",
  extraArgs: "",
  autoStart: false,
  autoRestart: true,
  autoTrustCert: false,
  envFile: "",
};

const STRING_KEYS = ["name", "container", "server", "protocol", "user", "authgroup", "servercert", "extraArgs", "envFile"] as const;
const BOOL_KEYS = ["autoStart", "autoRestart", "autoTrustCert"] as const;

export function publicProfile(p: Profile): PublicProfile {
  return { ...p, password: "", totpSecret: "", hasPassword: !!p.password, hasTotp: !!p.totpSecret };
}

export class ProfileStore {
  private readonly file = path.join(DATA_DIR, "profiles.json");
  private items: Profile[] = [];

  load(): void {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(this.file)) return;
    const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as Partial<Profile>[];
    this.items = raw.map((p) => ({ ...DEFAULTS, ...p, id: p.id ?? randomUUID().slice(0, 8) }));
  }

  private save(): void {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.items, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  list(): Profile[] {
    return this.items;
  }

  get(id: string): Profile | undefined {
    return this.items.find((p) => p.id === id);
  }

  create(input: ProfileInput): Profile {
    const p: Profile = { ...DEFAULTS, id: randomUUID().slice(0, 8) };
    this.apply(p, input);
    if (!p.name) p.name = p.container || p.server || p.id;
    this.items.push(p);
    this.save();
    return p;
  }

  update(id: string, input: ProfileInput): Profile {
    const p = this.get(id);
    if (!p) throw new HttpError(404, "profile not found");
    this.apply(p, input);
    this.save();
    return p;
  }

  remove(id: string): void {
    this.items = this.items.filter((p) => p.id !== id);
    this.save();
  }

  private apply(p: Profile, input: ProfileInput): void {
    for (const k of STRING_KEYS) {
      if (typeof input[k] === "string") p[k] = input[k]!.trim();
    }
    for (const k of BOOL_KEYS) {
      if (typeof input[k] === "boolean") p[k] = input[k]!;
    }
    // secrets: empty string = keep current, explicit clear flag = wipe
    if (input.clearPassword) p.password = "";
    else if (typeof input.password === "string" && input.password !== "") p.password = input.password;
    if (input.clearTotp) p.totpSecret = "";
    else if (typeof input.totpSecret === "string" && input.totpSecret.trim() !== "") p.totpSecret = input.totpSecret.trim();
  }
}
