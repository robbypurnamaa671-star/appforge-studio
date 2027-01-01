// Paths, settings, database, event bus, small helpers.
import { DatabaseSync } from "node:sqlite";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export const isWin = process.platform === "win32";
export const DATA = path.resolve(
  process.env.APPFORGE_DATA ||
    (isWin ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "AppForge") : path.join(os.homedir(), ".appforge")),
);
export const dirs = {
  repos: path.join(DATA, "repos"),
  keystores: path.join(DATA, "keystores"),
  assets: path.join(DATA, "assets"),
  builds: path.join(DATA, "builds"),
};
for (const d of [DATA, ...Object.values(dirs)]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });

export class UserError extends Error {
  constructor(message: string, public status = 400, public code?: string) { super(message); }
}

export const bus = new EventEmitter();
bus.setMaxListeners(100);
export const emit = (type: string, data: any) => bus.emit("event", { type, ...data });

export const db = new DatabaseSync(path.join(DATA, "appforge.db"));
db.exec(`
PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS keystores(
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, file TEXT NOT NULL, alias TEXT NOT NULL,
  store_pass TEXT NOT NULL, key_pass TEXT NOT NULL, sha256 TEXT NOT NULL, sha1 TEXT, subject TEXT,
  valid_until TEXT, created_at TEXT NOT NULL, backed_up_at TEXT);
CREATE TABLE IF NOT EXISTS apps(
  id TEXT PRIMARY KEY, repo_url TEXT NOT NULL, repo_dir TEXT NOT NULL, branch TEXT, commit_hash TEXT, commit_msg TEXT,
  commit_date TEXT, remote_hash TEXT, detection TEXT, config TEXT NOT NULL, package_name TEXT UNIQUE,
  keystore_id TEXT REFERENCES keystores(id), signed_sha256 TEXT, trusted INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'importing', error TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS builds(
  id INTEGER PRIMARY KEY AUTOINCREMENT, app_id TEXT, batch_id TEXT, app_name TEXT, package_name TEXT, options TEXT NOT NULL,
  status TEXT NOT NULL, stage TEXT, stages TEXT NOT NULL DEFAULT '{}', out_dir TEXT, report TEXT, error TEXT,
  created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT);
CREATE TABLE IF NOT EXISTS batches(id TEXT PRIMARY KEY, fail_fast INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS presets(id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, config TEXT NOT NULL);
`);

export const q = {
  all: <T = any>(sql: string, ...a: any[]) => db.prepare(sql).all(...a) as T[],
  get: <T = any>(sql: string, ...a: any[]) => db.prepare(sql).get(...a) as T | undefined,
  run: (sql: string, ...a: any[]) => db.prepare(sql).run(...a),
};
export const now = () => new Date().toISOString();
export const uid = () => crypto.randomBytes(5).toString("hex");

const defaults = {
  javaHome: "", sdkPath: "", emulatorPath: "", gitPath: "", flutterPath: "", bundletoolPath: "",
  outputDir: path.join(os.homedir(), "AppForge-Output"),
  // Short on purpose: Windows + node_modules + Gradle easily exceed 260 characters.
  workspaceDir: path.join(os.homedir(), "AFW"),
  concurrency: 2, buildTimeoutMin: 60, copyKeystore: true, writeKeystoreInfo: false, keepFailedWorkspace: false,
  avd: "", headlessEmulator: false, screenWidth: 1080, screenHeight: 1920, screenDensity: 420, bootTimeoutSec: 300,
};
export type Settings = typeof defaults;
export function settings(): Settings {
  const s: any = { ...defaults };
  for (const r of q.all("SELECT key,value FROM settings")) if (r.key in defaults) s[r.key] = JSON.parse(r.value);
  return s;
}
export function saveSettings(p: Record<string, any>) {
  for (const [k, v] of Object.entries(p)) {
    if (!(k in defaults)) continue;
    const d = (defaults as any)[k];
    if (typeof v !== typeof d) throw new UserError(`Setting "${k}" has the wrong type.`);
    if (typeof v === "string" && /[\0\r\n"]/.test(v)) throw new UserError(`Setting "${k}" contains invalid characters.`);
    if (k.endsWith("Dir") && (!v || !path.isAbsolute(v) || path.resolve(v) === path.parse(path.resolve(v)).root)) throw new UserError(`"${k}" must be a full path to a folder, not a drive root.`);
    if (typeof v === "number") {
      const [lo, hi] = ({ concurrency: [1, 8], buildTimeoutMin: [5, 600], screenWidth: [320, 2160], screenHeight: [480, 3840], screenDensity: [120, 640], bootTimeoutSec: [60, 1800] } as any)[k];
      if (!Number.isInteger(v) || v < lo || v > hi) throw new UserError(`"${k}" must be a whole number from ${lo} to ${hi}.`);
    }
    q.run("INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", k, JSON.stringify(v));
  }
  const s = settings(), w = path.resolve(s.workspaceDir), o = path.resolve(s.outputDir);
  if (inside(w, o) || inside(o, w)) { q.run("DELETE FROM settings WHERE key IN ('workspaceDir','outputDir')"); throw new UserError("The workspace and output folders can't contain each other. Both were reset to their defaults."); }
}

/** True when child is parent or lives under it. */
export function inside(parent: string, child: string) {
  const r = path.relative(path.resolve(parent), path.resolve(child));
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
}
/** Join and refuse to leave the base folder. */
export function safeJoin(base: string, ...p: string[]) {
  const r = path.resolve(base, ...p);
  if (!inside(base, r)) throw new UserError("Unsafe path rejected.");
  return r;
}
export const rmrf = (p: string) => fs.rmSync(p, { recursive: true, force: true, maxRetries: 6, retryDelay: 300 });
export const read = (p: string) => { try { return fs.readFileSync(p, "utf8"); } catch { return ""; } };
export const exists = (p: string) => fs.existsSync(p);

const KEYWORDS = new Set("abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import in instanceof int interface is long native new null object package private protected public return short static strictfp super switch synchronized this throw throws transient true false try typealias typeof val var void volatile when while fun".split(" "));
export function packageError(id: string): string | null {
  if (!id) return "Enter a package name.";
  if (id.length > 150) return "Package name is too long.";
  if (/\s/.test(id)) return "Package names can't contain spaces.";
  if (/[A-Z]/.test(id)) return "Use lowercase letters only.";
  const parts = id.split(".");
  if (parts.length < 2) return "Use at least two parts, such as com.company.app.";
  for (const s of parts) {
    if (!/^[a-z][a-z0-9_]*$/.test(s)) return `"${s || "(empty)"}" is not valid. Each part starts with a letter and uses a-z, 0-9 or _.`;
    if (KEYWORDS.has(s)) return `"${s}" is a reserved Java/Kotlin word.`;
    if (/^(con|prn|aux|nul|com\d|lpt\d)$/.test(s) && s === parts[0]) return `"${s}" is a reserved Windows folder name.`;
  }
  return null;
}
export const outDirFor = (pkg: string) => {
  const e = packageError(pkg); if (e) throw new UserError(e);
  return safeJoin(settings().outputDir, pkg);
};
