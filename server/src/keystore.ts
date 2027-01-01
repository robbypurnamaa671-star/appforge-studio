import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { dirs, now, q, rmrf, safeJoin, uid, UserError } from "./core.ts";
import { run } from "./proc.ts";
import { decrypt, encrypt, openWithPassphrase, remember, sealWithPassphrase } from "./secrets.ts";
import { anyJdk, jbin } from "./tools.ts";

const keytool = (args: string[], env: Record<string, string>) => run(jbin(anyJdk(), "keytool"), ["-J-Duser.language=en", ...args], { env, timeoutMs: 60_000 });
export interface Ks { id: string; name: string; file: string; alias: string; store_pass: string; key_pass: string; sha256: string; [k: string]: any }
export const publicKs = (k: any) => { const { store_pass, key_pass, file, ...r } = k; return { ...r, filename: path.basename(file).replace(/^[0-9a-f]{10}-/, ""), apps: q.all("SELECT id, package_name, json_extract(config,'$.appName') AS name FROM apps WHERE keystore_id=?", k.id) }; };
export const jksName = (k: any) => `${k.name.replace(/[^\w.-]/g, "-")}.jks`;
/** Plain text on purpose: it exists so the owner can use the key elsewhere. Written only when asked for. */
export function infoText(k: Ks, file: string) {
  const s = secretsOf(k), apps = q.all("SELECT package_name FROM apps WHERE keystore_id=?", k.id).map((a) => a.package_name);
  return ["KEYSTORE INFO - KEEP PRIVATE", "Anyone with this file and the .jks can sign apps as you.", "", `Keystore file:      ${file}`, `Key alias:          ${k.alias}`, `Keystore password:  ${s.store}`, `Key password:       ${s.key}`, "", `Name in AppForge:   ${k.name}`, `Used by:            ${apps.join(", ") || "-"}`, `Owner:              ${k.subject}`, `Valid until:        ${k.valid_until}`, `SHA-1:              ${k.sha1}`, `SHA-256:            ${k.sha256}`, ""].join("\r\n");
}
export const getKs = (id: string) => { const k = q.get<Ks>("SELECT * FROM keystores WHERE id=?", id); if (!k) throw new UserError("Keystore not found.", 404); return k; };
export const secretsOf = (k: Ks) => ({ store: decrypt(k.store_pass), key: decrypt(k.key_pass) });

export async function inspect(file: string, alias: string, store: string) {
  let r; try { r = await keytool(["-list", "-v", "-keystore", file, "-alias", alias, "-storepass:env", "AF_SP"], { AF_SP: store }); }
  catch (e: any) { throw new UserError(/password was incorrect|tampered/i.test(e.message) ? "The keystore password is wrong." : /does not exist/i.test(e.message) ? `Alias "${alias}" is not in this keystore.` : "The keystore could not be read.\n" + e.message.split("\n").slice(-2).join("\n")); }
  const g = (re: RegExp) => r.out.match(re)?.[1].trim() ?? null;
  if (!/PrivateKeyEntry/.test(r.out)) throw new UserError(`Alias "${alias}" holds a certificate only, not a private key.`);
  const until = g(/until: (.+)/);
  return { sha256: g(/SHA256:\s*([0-9A-F:]+)/)!, sha1: g(/SHA1:\s*([0-9A-F:]+)/), subject: g(/Owner: (.+)/), until: until && !isNaN(Date.parse(until)) ? new Date(until).toISOString() : until };
}
async function checkKeyPass(file: string, alias: string, store: string, key: string) {
  // certreq signs with the private key, so it fails when the key password is wrong.
  try { await keytool(["-certreq", "-keystore", file, "-alias", alias, "-storepass:env", "AF_SP", "-keypass:env", "AF_KP"], { AF_SP: store, AF_KP: key }); } catch { throw new UserError("The key password is wrong."); }
}
const cleanName = (n: string) => { const s = String(n || "").trim(); if (!/^[\w][\w .()-]{0,79}$/.test(s)) throw new UserError("Use letters, digits, spaces, dots and dashes in the keystore name."); return s; };
const pass = (p: any, what: string) => { if (typeof p !== "string" || p.length < 6 || p.length > 128 || /[\0\r\n]/.test(p)) throw new UserError(`${what} must have 6 to 128 characters.`); return remember(p); };
const aliasOk = (a: any) => { if (typeof a !== "string" || !/^[\w][\w .-]{0,63}$/.test(a)) throw new UserError("Key alias may contain letters, digits, dots and dashes."); return a; };
async function register(name: string, file: string, alias: string, store: string, key: string, backed: string | null) {
  const i = await inspect(file, alias, store), id = uid();
  const dup = q.get("SELECT name FROM keystores WHERE sha256=?", i.sha256); if (dup) throw new UserError(`This key is already registered as "${dup.name}".`);
  q.run("INSERT INTO keystores VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", id, name, file, alias, encrypt(store), encrypt(key), i.sha256, i.sha1, i.subject, i.until, now(), backed);
  return getKs(id);
}
const freeName = (n: string) => { if (q.get("SELECT 1 FROM keystores WHERE name=?", n)) throw new UserError(`A keystore named "${n}" already exists.`); };
export async function generate(b: any) {
  const name = cleanName(b.name), alias = aliasOk(b.alias), store = pass(b.storePassword, "Keystore password"), key = pass(b.keyPassword || b.storePassword, "Key password"); freeName(name);
  const years = Number(b.validityYears ?? 30); if (!Number.isInteger(years) || years < 25 || years > 100) throw new UserError("Validity must be 25 to 100 years. Google Play requires keys valid past 2033.");
  const dn = [["CN", b.commonName || name], ["OU", b.orgUnit], ["O", b.organization], ["L", b.city], ["ST", b.state], ["C", b.country]].filter(([, v]) => v).map(([k, v]) => { if (/[\0\r\n]/.test(v) || v.length > 100) throw new UserError("Invalid certificate details."); return `${k}=${String(v).replace(/([\\,+"<>;=#])/g, "\\$1")}`; }).join(", ");
  if (b.country && !/^[A-Za-z]{2}$/.test(b.country)) throw new UserError("Country must be a two-letter code, such as ID.");
  const file = safeJoin(dirs.keystores, `${uid()}-${(b.filename || "app-release").replace(/\.jks$/i, "").replace(/[^\w.-]/g, "-")}.jks`);
  try {
    await keytool(["-genkeypair", "-keystore", file, "-storetype", "JKS", "-alias", alias, "-keyalg", "RSA", "-keysize", "2048", "-sigalg", "SHA256withRSA", "-validity", String(years * 365), "-dname", dn, "-storepass:env", "AF_SP", "-keypass:env", "AF_KP"], { AF_SP: store, AF_KP: key });
    return await register(name, file, alias, store, key, null);
  } catch (e) { rmrf(file); throw e; }
}
export const generateFor = (pkg: string, appName: string) => {
  let n = pkg, i = 2; while (q.get("SELECT 1 FROM keystores WHERE name=?", n)) n = `${pkg}-${i++}`;
  const p = crypto.randomBytes(18).toString("base64url"); return generate({ name: n, alias: "release", storePassword: p, commonName: appName });
};
export async function importKs(b: any) {
  const name = cleanName(b.name), alias = aliasOk(b.alias), store = pass(b.storePassword, "Keystore password"), key = pass(b.keyPassword || b.storePassword, "Key password"); freeName(name);
  const data = Buffer.from(String(b.data || ""), "base64"); if (data.length < 100 || data.length > 1_000_000) throw new UserError("Choose a .jks or .keystore file.");
  const file = safeJoin(dirs.keystores, `${uid()}-${String(b.filename || "imported").replace(/\.(jks|keystore|p12)$/i, "").replace(/[^\w.-]/g, "-")}.jks`);
  fs.writeFileSync(file, data, { mode: 0o600 });
  try { await inspect(file, alias, store); await checkKeyPass(file, alias, store, key); return await register(name, file, alias, store, key, now()); } catch (e) { rmrf(file); throw e; }
}
export function backup(id: string, passphrase: string) {
  if (typeof passphrase !== "string" || passphrase.length < 10) throw new UserError("Choose a passphrase of at least 10 characters.");
  const k = getKs(id), s = secretsOf(k); const out = sealWithPassphrase(passphrase, JSON.stringify({ name: k.name, alias: k.alias, filename: path.basename(k.file).slice(11), store: s.store, key: s.key, data: fs.readFileSync(k.file).toString("base64") }));
  q.run("UPDATE keystores SET backed_up_at=? WHERE id=?", now(), id); return out;
}
export async function restore(sealed: string, passphrase: string) {
  let o; try { o = JSON.parse(openWithPassphrase(passphrase, sealed)); } catch { throw new UserError("Wrong passphrase, or the backup file is damaged."); }
  return importKs({ name: o.name, alias: o.alias, storePassword: o.store, keyPassword: o.key, data: o.data, filename: o.filename });
}
export function removeKs(id: string) {
  const k = getKs(id), a = q.get("SELECT package_name FROM apps WHERE keystore_id=? OR signed_sha256=?", id, k.sha256);
  if (a) throw new UserError(`This key signs ${a.package_name}. Without it that app can never be updated, so it can't be removed while the app is here.`);
  if (!k.backed_up_at) throw new UserError("Export or back up this keystore first. A deleted signing key can't be recovered.");
  q.run("DELETE FROM keystores WHERE id=?", id); rmrf(k.file);
}
