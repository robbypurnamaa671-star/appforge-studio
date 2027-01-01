// Credentials are AES-256-GCM encrypted. On Windows the master key is itself wrapped with DPAPI,
// so the database is useless when copied to another account or computer.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DATA, isWin, q } from "./core.ts";

const keyFile = path.join(DATA, "master.key");
function dpapi(op: "Protect" | "Unprotect", b64: string) {
  const script = `$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;$b=[Convert]::FromBase64String([Console]::In.ReadLine());[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${op}($b,$null,'CurrentUser'))`;
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { input: b64 + "\n", encoding: "utf8", windowsHide: true });
  if (r.status !== 0 || !r.stdout.trim()) throw new Error("Windows could not unlock the credential key (DPAPI). " + (r.stderr || "").slice(0, 300));
  return r.stdout.trim();
}
let master: Buffer | undefined;
function key() {
  if (master) return master;
  if (fs.existsSync(keyFile)) {
    const [kind, v] = fs.readFileSync(keyFile, "utf8").trim().split(":");
    master = Buffer.from(kind === "dpapi" ? dpapi("Unprotect", v) : v, "base64");
  } else {
    const k = crypto.randomBytes(32);
    const v = isWin ? "dpapi:" + dpapi("Protect", k.toString("base64")) : "raw:" + k.toString("base64");
    fs.writeFileSync(keyFile, v, { mode: 0o600, flag: "wx" });
    master = k;
  }
  if (master.length !== 32) throw new Error("Credential key is damaged.");
  return master;
}
const remembered = new Set<string>();
/** Every secret that passes through here is masked in every log line. */
export const remember = (s: string) => { if (s && s.length >= 4) remembered.add(s); return s; };
export function redact(line: string) {
  for (const s of remembered) if (line.includes(s)) line = line.split(s).join("••••••");
  return line.replace(/(https?:\/\/)[^\s/@]+@/g, "$1••••••@").replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,})/g, "••••••");
}
function gcm(k: Buffer, plain: string) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", k, iv);
  const d = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), d]).toString("base64");
}
function ungcm(k: Buffer, s: string) {
  const b = Buffer.from(s, "base64"), d = crypto.createDecipheriv("aes-256-gcm", k, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8");
}
export const encrypt = (s: string) => { remember(s); return gcm(key(), s); };
export const decrypt = (s: string) => remember(ungcm(key(), s));
export function sealWithPassphrase(pass: string, plain: string) {
  const salt = crypto.randomBytes(16);
  return JSON.stringify({ format: "appforge-keystore-backup", v: 1, salt: salt.toString("base64"), data: gcm(crypto.scryptSync(pass, salt, 32), plain) });
}
export function openWithPassphrase(pass: string, sealed: string) {
  const o = JSON.parse(sealed);
  if (o.format !== "appforge-keystore-backup") throw new Error("Not an AppForge backup file.");
  return ungcm(crypto.scryptSync(pass, Buffer.from(o.salt, "base64"), 32), o.data);
}
export function setGithubToken(t: string | null) {
  if (!t) q.run("DELETE FROM settings WHERE key='_github'");
  else q.run("INSERT INTO settings VALUES('_github',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", encrypt(t));
}
export function githubToken() {
  const r = q.get("SELECT value FROM settings WHERE key='_github'");
  return r ? decrypt(r.value) : null;
}
