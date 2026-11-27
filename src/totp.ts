import { createHmac } from "node:crypto";

const ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const TOTP_STEP = 30;

/** Accepts a raw base32 secret or a full otpauth://totp/...?secret=... URI. */
function secretBytes(input: string): Buffer {
  let s = input.trim();
  if (s.startsWith("otpauth://")) s = new URL(s).searchParams.get("secret") ?? "";
  const clean = s.toUpperCase().replace(/[\s=-]/g, "");
  if (!clean) throw new Error("empty TOTP secret");
  let bits = 0;
  let val = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = ALPHA.indexOf(ch);
    if (i < 0) throw new Error(`invalid base32 character '${ch}'`);
    val = (val << 5) | i;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((val >>> bits) & 0xff);
      val &= (1 << bits) - 1;
    }
  }
  return Buffer.from(out);
}

export function totpCounter(now = Date.now()): number {
  return Math.floor(now / 1000 / TOTP_STEP);
}

/** RFC 6238 TOTP, SHA1, 6 digits, 30s (Google Authenticator defaults). */
export function totp(secret: string, now = Date.now()): string {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(totpCounter(now)));
  const h = createHmac("sha1", secretBytes(secret)).update(buf).digest();
  const off = h[h.length - 1] & 0xf;
  const code = (h.readUInt32BE(off) & 0x7fffffff) % 1_000_000;
  return code.toString().padStart(6, "0");
}
