import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./config.js";
import { HttpError } from "./util.js";

/** openconnect (Cisco/GlobalProtect/…), an OpenVPN client with a .ovpn config, WireGuard with a wg .conf, or strongSwan IPsec with a swanctl.conf. */
export type VpnType = "openconnect" | "openvpn" | "wireguard" | "ipsec";

export interface Profile {
  id: string;
  name: string;
  /** Which client the connector runs: openconnect, openvpn or wireguard. */
  type: VpnType;
  /** Container to `exec` openconnect in (required). */
  container: string;
  server: string;
  protocol: string;
  user: string;
  password: string;
  authgroup: string;
  /** e.g. pin-sha256:xxxx — filled automatically when you trust a cert. */
  servercert: string;
  extraArgs: string;
  /** This VPN asks for a one-time code, so it can never log in unattended. */
  hasOtp: boolean;
  /**
   * openvpn only: the code is typed next to the password (`pw123456`) in one attempt,
   * which is how an OpenVPN server with a token asks for it. Off = the code goes on
   * its own line, for a server that asks a separate challenge.
   */
  manualOtp: boolean;
  /** Pass -v to openconnect: full protocol/HTTP debug in the session log. */
  verbose: boolean;
  autoStart: boolean;
  autoRestart: boolean;
  /** Pin unknown certs without asking (convenient, but trusts whatever cert you get). */
  autoTrustCert: boolean;
  /**
   * Workspace-relative connection file (creds/<name>.json) whose values override the
   * fields above; pinned certs are written back there. Empty = profile-only.
   */
  connFile: string;
}

export type PublicProfile = Profile & { hasPassword: boolean };

export interface ProfileInput extends Partial<Omit<Profile, "id">> {
  clearPassword?: boolean;
}

const DEFAULTS: Omit<Profile, "id"> = {
  name: "",
  type: "openconnect",
  container: "",
  server: "",
  protocol: "anyconnect",
  user: "",
  password: "",
  authgroup: "",
  servercert: "",
  extraArgs: "",
  hasOtp: true,
  manualOtp: true,
  verbose: false,
  autoStart: false,
  autoRestart: true,
  autoTrustCert: false,
  connFile: "",
};

const STRING_KEYS = ["name", "container", "server", "protocol", "user", "authgroup", "servercert", "extraArgs", "connFile"] as const;
/** Free-text fields with a fixed set of values. */
const ENUM_KEYS = { type: ["openconnect", "openvpn", "wireguard", "ipsec"] } as const;
const BOOL_KEYS = ["hasOtp", "manualOtp", "verbose", "autoStart", "autoRestart", "autoTrustCert"] as const;

export function publicProfile(p: Profile): PublicProfile {
  return { ...p, password: "", hasPassword: !!p.password };
}

export class ProfileStore {
  private readonly file = path.join(DATA_DIR, "profiles.json");
  private items: Profile[] = [];

  load(): void {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(this.file)) return;
    const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as (Partial<Profile> & { envFile?: string })[];
    this.items = raw.map(({ envFile, ...p }) => ({
      ...DEFAULTS,
      ...p,
      // saved before creds/<name>.env became creds/<name>.json
      connFile: p.connFile ?? (envFile ? envFile.replace(/\.env$/, ".json") : ""),
      id: p.id ?? randomUUID().slice(0, 8),
    }));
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
    for (const [k, allowed] of Object.entries(ENUM_KEYS) as [keyof typeof ENUM_KEYS, readonly string[]][]) {
      const v = input[k];
      if (typeof v === "string" && allowed.includes(v)) p[k] = v as Profile[typeof k];
    }
    for (const k of BOOL_KEYS) {
      if (typeof input[k] === "boolean") p[k] = input[k]!;
    }
    // secrets: empty string = keep current, explicit clear flag = wipe
    if (input.clearPassword) p.password = "";
    else if (typeof input.password === "string" && input.password !== "") p.password = input.password;
  }
}
