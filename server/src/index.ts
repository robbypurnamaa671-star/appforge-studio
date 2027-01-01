import express from "express";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { bus, DATA, dirs, emit, exists, inside, isWin, now, outDirFor, packageError, q, rmrf, safeJoin, saveSettings, settings, uid, UserError } from "./core.ts";
import { assetFile, loadApp, STAGES } from "./build.ts";
import type { AppConfig } from "./customize.ts";
import { detect } from "./detect.ts";
import * as G from "./git.ts";
import { analyse, checkIcon, isColor, openPng } from "./images.ts";
import * as K from "./keystore.ts";
import { cancel, enqueue, isActive, recover, shutdown } from "./queue.ts";
import { githubToken, setGithubToken } from "./secrets.ts";
import { act, checkScenario, createAvd, Device, emulators, ensureEmulator, withDevice } from "./shots.ts";
import { avds, diagnostics } from "./tools.ts";
import { apkInfo } from "./validate.ts";
import { zipFiles } from "./zip.ts";
import { writeReport } from "./report.ts";

const PORT = Number(process.env.PORT || 3000), HOST = "127.0.0.1", SESSION = crypto.randomBytes(24).toString("base64url"), COOKIE = `appforge_${PORT}`;
const here = path.dirname(fileURLToPath(import.meta.url)), WEB = path.join(here, exists(path.join(here, "web")) ? "web" : "../../dist/web");
const app = express(); app.disable("x-powered-by");
const okHost = (h?: string) => h === `localhost:${PORT}` || h === `127.0.0.1:${PORT}`;
const authed = (c?: string) => (c || "").split(/;\s*/).includes(`${COOKIE}=${SESSION}`);

// Local only: exact Host (stops DNS rebinding), same-origin writes, and a per-run session cookie.
app.use((req, res, next) => {
  if (!okHost(req.headers.host)) return void res.status(403).send("Forbidden");
  const o = req.headers.origin; if (o && !okHost(o.replace(/^http:\/\//, ""))) return void res.status(403).send("Forbidden");
  if (req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(String(req.headers["sec-fetch-site"])) && req.path.startsWith("/api")) return void res.status(403).send("Forbidden");
  res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("X-Frame-Options", "DENY"); res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' blob: data:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://localhost:" + PORT + " ws://127.0.0.1:" + PORT + "; frame-ancestors 'none'");
  if (req.path.startsWith("/api")) { if (!authed(req.headers.cookie)) return void res.status(401).json({ error: "AppForge was restarted. Reload this page." }); res.setHeader("Cache-Control", "no-store"); }
  next();
});
app.use("/api", express.json({ limit: "45mb" }));
const api = express.Router(); app.use("/api", api);

// --- applications --------------------------------------------------------
const defaults = (): AppConfig => ({ appName: "", packageName: "", versionName: "1.0.0", versionCode: 1, minSdk: null, targetSdk: null, icon: false, iconBackground: "#FFFFFF", iconPadding: 0, splash: false, splashBackground: "#FFFFFF", splashScale: 50, renameSource: false, allowInstallScripts: false, variant: "", published: false, googleServices: false, webEnv: "", buildScript: "", scenario: { auto: true, minimum: 4, maximum: 6, steps: [] } });
const view = (id: string) => { const a = loadApp(id), { repo_dir, trusted, ...r } = a; const last = q.get("SELECT id,status,stage,stages,error,created_at,finished_at FROM builds WHERE app_id=? ORDER BY id DESC LIMIT 1", id); return { ...r, trusted: !!trusted, outdated: !!(a.remote_hash && a.commit_hash && a.remote_hash !== a.commit_hash), last: last ? { ...last, stages: JSON.parse(last.stages) } : null, ok_builds: q.get("SELECT count(*) n FROM builds WHERE app_id=? AND status IN ('success','partial')", id)!.n }; };
const changed = (id: string) => emit("app", { appId: id });
function cleanConfig(id: string, p: any): AppConfig {
  const c: any = { ...defaults(), ...loadApp(id).config }, bad = (m: string): never => { throw new UserError(m); };
  for (const k of Object.keys(defaults())) if (k in p && !["icon", "splash", "googleServices"].includes(k)) c[k] = p[k];
  c.appName = String(c.appName).trim(); if (/[\0-\x1f]/.test(c.appName) || c.appName.length > 50) bad("App name must be at most 50 characters.");
  c.packageName = String(c.packageName).trim(); const e = packageError(c.packageName); if (e) bad(e);
  const d = q.get("SELECT json_extract(config,'$.appName') n FROM apps WHERE package_name=? AND id<>?", c.packageName, id); if (d) bad(`"${d.n}" already uses the package name ${c.packageName}.`);
  if (!/^[\w.+-]{1,50}$/.test(c.versionName)) bad("Version name may contain letters, digits, dots, + and -.");
  if (!Number.isInteger(c.versionCode) || c.versionCode < 1 || c.versionCode > 2100000000) bad("Version code must be a whole number from 1 to 2100000000.");
  for (const k of ["minSdk", "targetSdk"]) if (c[k] !== null && (!Number.isInteger(c[k]) || c[k] < 16 || c[k] > 40)) bad(`${k} must be 16 to 40, or empty to keep the project's value.`);
  if (c.minSdk && c.targetSdk && c.minSdk > c.targetSdk) bad("Minimum SDK can't be higher than target SDK.");
  if (!isColor(c.iconBackground) || !isColor(c.splashBackground)) bad("Colours must look like #1A2B3C.");
  if (!(c.iconPadding >= 0 && c.iconPadding <= 40) || !(c.splashScale >= 10 && c.splashScale <= 100)) bad("Image scale is out of range.");
  for (const k of ["renameSource", "allowInstallScripts", "published"]) c[k] = !!c[k];
  if (c.variant && !/^[A-Za-z]\w{0,60}$/.test(c.variant)) bad("Build variant may contain only letters and digits, such as freeRelease.");
  if (c.buildScript && !/^[\w:.-]{1,60}$/.test(c.buildScript)) bad("Build script must be the name of a script in package.json.");
  for (const l of String(c.webEnv).split("\n")) if (l.trim() && !/^\s*(VITE_|REACT_APP_|NEXT_PUBLIC_|NUXT_PUBLIC_|PUBLIC_|NG_APP_|VUE_APP_|EXPO_PUBLIC_)\w+=/.test(l)) bad("Web variables look like VITE_API_URL=https://… and must start with VITE_, REACT_APP_, NEXT_PUBLIC_, PUBLIC_, NG_APP_ or VUE_APP_.");
  c.scenario = checkScenario(c.scenario); return c;
}
const store = (id: string, c: AppConfig) => { q.run("UPDATE apps SET config=?, package_name=? WHERE id=?", JSON.stringify(c), c.packageName, id); changed(id); };
const busy = (id: string) => { if (isActive(id)) throw new UserError("This app is building. Wait for it to finish or cancel the build."); };
const freePkg = (p: string | null, id: string) => { let b = (p || "").toLowerCase().replace(/[^a-z0-9_.]/g, ""); if (packageError(b)) b = "com.example.app" + id.slice(0, 4).replace(/\W/g, ""); let n = b, i = 2; while (q.get("SELECT 1 FROM apps WHERE package_name=? AND id<>?", n, id)) n = b + i++; return n; };

async function scan(id: string, dir: string, first: boolean, subdir?: string) {
  const h = await G.head(dir), d = detect(dir, subdir);
  q.run("UPDATE apps SET repo_dir=?, branch=?, commit_hash=?, commit_msg=?, commit_date=?, remote_hash=?, detection=?, status='ready', error=NULL WHERE id=?", dir, h.branch, h.hash, h.msg, h.date, h.hash, JSON.stringify(d), id);
  if (first) { const c = loadApp(id).config; store(id, { ...defaults(), ...c, appName: d.appName || c.appName, packageName: freePkg(d.applicationId, id), versionName: d.versionName && /^[\w.+-]{1,50}$/.test(d.versionName) ? d.versionName : "1.0.0", versionCode: d.versionCode || 1 }); }
  changed(id);
}
let importing = 0; const waiting: (() => void)[] = [];
async function importOne(id: string, url: string, branch: string | undefined, first: boolean) {
  if (importing >= 3) await new Promise<void>((r) => waiting.push(r)); importing++;
  try { const dir = await G.clone(url, branch); await scan(id, dir, first, first ? undefined : loadApp(id).detection?.subdir); } catch (e: any) { q.run("UPDATE apps SET status='failed', error=? WHERE id=?", e.message, id); changed(id); } finally { importing--; waiting.shift()?.(); }
}
api.get("/apps", (_q, r) => { r.json(q.all("SELECT id FROM apps ORDER BY created_at, rowid").map((a) => view(a.id))); });
api.get("/apps/:id", (x, r) => { r.json(view(x.params.id)); });
api.post("/import", (x, r) => {
  const lines = String(x.body.urls || "").split(/[\s,]+/).filter(Boolean); if (!lines.length) throw new UserError("Paste at least one GitHub URL."); if (lines.length > 100) throw new UserError("At most 100 repositories at once.");
  const parsed = lines.map(G.parseRepoUrl), out: any[] = [];
  for (const p of parsed) { if (q.get("SELECT 1 FROM apps WHERE lower(repo_url)=lower(?)", p.url)) { out.push({ url: p.url, skipped: "Already imported. Use Duplicate to build a second version." }); continue; } const id = uid(); q.run("INSERT INTO apps(id,repo_url,repo_dir,branch,config,trusted,created_at) VALUES(?,?,?,?,?,?,?)", id, p.url, "", p.branch || null, JSON.stringify({ ...defaults(), appName: p.repo }), x.body.trust ? 1 : 0, now()); importOne(id, p.url, p.branch, true); out.push({ url: p.url, id }); }
  r.json(out);
});
api.get("/github/repos", async (x, r) => { r.json(await G.listGithubRepos(Math.max(1, Number(x.query.page) || 1))); });
api.put("/apps/:id/config", (x, r) => { busy(x.params.id); store(x.params.id, cleanConfig(x.params.id, x.body)); r.json(view(x.params.id)); });
api.put("/apps/:id/trust", (x, r) => { q.run("UPDATE apps SET trusted=? WHERE id=?", x.body.trusted ? 1 : 0, x.params.id); changed(x.params.id); r.json(view(x.params.id)); });
api.put("/apps/:id/project", async (x, r) => { const a = loadApp(x.params.id); busy(a.id); await scan(a.id, a.repo_dir, true, String(x.body.subdir)); r.json(view(a.id)); });
api.put("/apps/:id/keystore", (x, r) => {
  const a = loadApp(x.params.id); busy(a.id); const k = x.body.keystoreId ? K.getKs(x.body.keystoreId) : null;
  if (a.signed_sha256 && k?.sha256 !== a.signed_sha256 && !x.body.confirm) throw new UserError("This app was already signed with another key. People who installed it can't update to a version signed with a different one, and Google Play will reject it.", 409, "signing-change");
  q.run("UPDATE apps SET keystore_id=? WHERE id=?", k?.id ?? null, a.id); changed(a.id); r.json(view(a.id));
});
const b64 = (s: any, max: number) => { const b = Buffer.from(String(s || "").replace(/^data:[^,]*,/, ""), "base64"); if (!b.length || b.length > max) throw new UserError("Choose a file of up to " + Math.round(max / 1e6) + " MB."); return b; };
api.put("/apps/:id/asset/:kind", async (x, r) => {
  const { id, kind } = x.params as any, a = loadApp(id); busy(id); const names: any = { icon: "icon.png", splash: "splash.png", googleServices: "google-services.json" }; if (!names[kind]) throw new UserError("Unknown asset.");
  if (x.body.data === null) { rmrf(assetFile(id, names[kind])); (a.config as any)[kind] = false; store(id, a.config); return void r.json(view(id)); }
  const b = b64(x.body.data, 20e6);
  if (kind === "icon") await checkIcon(b); else if (kind === "splash") await openPng(b); else { let j; try { j = JSON.parse(b.toString()); } catch { /* below */ } if (!Array.isArray(j?.client)) throw new UserError("This is not a google-services.json file."); }
  fs.mkdirSync(path.dirname(assetFile(id, names[kind])), { recursive: true }); fs.writeFileSync(assetFile(id, names[kind]), b); (a.config as any)[kind] = true; store(id, a.config); r.json(view(id));
});
api.get("/apps/:id/asset/:kind", (x, r) => { const f = assetFile(loadApp(x.params.id).id, x.params.kind === "icon" ? "icon.png" : "splash.png"); if (!exists(f)) throw new UserError("No image.", 404); r.sendFile(f, { dotfiles: "allow" }); });
api.post("/apps/:id/check", async (x, r) => { const a = loadApp(x.params.id); const h = await G.remoteHead(a.repo_dir, a.branch); q.run("UPDATE apps SET remote_hash=? WHERE id=?", h, a.id); changed(a.id); r.json(view(a.id)); });
api.post("/apps/:id/pull", async (x, r) => { const a = loadApp(x.params.id); busy(a.id); await G.pull(a.repo_dir, a.branch); await scan(a.id, a.repo_dir, false, a.detection?.subdir); r.json(view(a.id)); });
const dropRepo = (dir: string, id: string) => { if (dir && inside(dirs.repos, dir) && dir !== dirs.repos && !q.get("SELECT 1 FROM apps WHERE repo_dir=? AND id<>?", dir, id)) rmrf(dir); };
api.post("/apps/:id/reclone", (x, r) => { const a = loadApp(x.params.id); busy(a.id); dropRepo(a.repo_dir, a.id); q.run("UPDATE apps SET status='importing', error=NULL WHERE id=?", a.id); importOne(a.id, a.repo_url, a.branch || undefined, !a.detection); r.json(view(a.id)); });
api.delete("/apps/:id", (x, r) => { const a = loadApp(x.params.id); busy(a.id); q.run("DELETE FROM apps WHERE id=?", a.id); dropRepo(a.repo_dir, a.id); rmrf(safeJoin(dirs.assets, a.id)); changed(a.id); r.json({ ok: true }); });
api.post("/apps/:id/duplicate", (x, r) => {
  const a = q.get("SELECT * FROM apps WHERE id=?", x.params.id); if (!a || a.status !== "ready") throw new UserError("Import must finish first."); const id = uid(), c = JSON.parse(a.config); c.packageName = freePkg(c.packageName + "_copy", id); c.appName = (c.appName + " copy").slice(0, 50); c.published = false; c.googleServices = false;
  q.run("INSERT INTO apps(id,repo_url,repo_dir,branch,commit_hash,commit_msg,commit_date,remote_hash,detection,config,package_name,trusted,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'ready',?)", id, a.repo_url, a.repo_dir, a.branch, a.commit_hash, a.commit_msg, a.commit_date, a.remote_hash, a.detection, JSON.stringify(c), c.packageName, a.trusted, now());
  if (exists(safeJoin(dirs.assets, a.id))) { fs.cpSync(safeJoin(dirs.assets, a.id), safeJoin(dirs.assets, id), { recursive: true }); rmrf(assetFile(id, "google-services.json")); } changed(id); r.json(view(id));
});
// Look-and-build settings that make sense to share between apps. Identity and keys never travel.
const SHARED = ["minSdk", "targetSdk", "iconBackground", "iconPadding", "splashBackground", "splashScale", "renameSource", "allowInstallScripts", "variant", "buildScript", "webEnv", "scenario"];
const shared = (c: any) => Object.fromEntries(SHARED.map((k) => [k, c[k]]));
api.get("/presets", (_q, r) => { r.json(q.all("SELECT id,name FROM presets ORDER BY name")); });
api.post("/presets", (x, r) => { const n = String(x.body.name || "").trim(); if (!n || n.length > 60) throw new UserError("Enter a preset name."); q.run("INSERT INTO presets VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET config=excluded.config", uid(), n, JSON.stringify(shared(loadApp(x.body.appId).config))); r.json({ ok: true }); });
api.delete("/presets/:id", (x, r) => { q.run("DELETE FROM presets WHERE id=?", x.params.id); r.json({ ok: true }); });
api.post("/apps/:id/apply", (x, r) => { busy(x.params.id); const src = x.body.presetId ? JSON.parse(q.get("SELECT config FROM presets WHERE id=?", x.body.presetId)?.config || "{}") : shared(loadApp(x.body.fromApp).config); store(x.params.id, cleanConfig(x.params.id, src)); r.json(view(x.params.id)); });
api.post("/bulk", (x, r) => {
  const { ids, versionName, bump, prefix } = x.body; if (!Array.isArray(ids) || !ids.length) throw new UserError("Choose at least one application."); const next: [string, AppConfig][] = [], seen = new Set<string>();
  for (const id of ids) { busy(id); const a = loadApp(id), p: any = {}; if (versionName) p.versionName = versionName; if (bump) p.versionCode = a.config.versionCode + 1; if (prefix) p.packageName = String(prefix).replace(/\.+$/, "") + "." + a.config.packageName.split(".").pop(); if (prefix && a.signed_sha256 && p.packageName !== a.config.packageName) throw new UserError(`${a.config.appName} was already built as ${a.config.packageName}. Changing it creates a different app; do that on the app's own page.`); const c = cleanConfig(id, p); if (seen.has(c.packageName)) throw new UserError(`Two selected apps would both become ${c.packageName}.`); seen.add(c.packageName); next.push([id, c]); }
  for (const [id, c] of next) store(id, c); r.json({ updated: next.length });
});

// --- builds --------------------------------------------------------------
const buildView = (b: any) => { const { options, report, stages, out_dir, ...r } = b, rep = report ? JSON.parse(report) : null; return { ...r, options: JSON.parse(options), stages: JSON.parse(stages), outDir: out_dir, report: rep, files: out_dir ? { apk: exists(path.join(out_dir, "app-release.apk")), aab: exists(path.join(out_dir, "app-release.aab")) } : { apk: false, aab: false }, shots: shotList(b) }; };
const shotList = (b: any) => { const d = b.out_dir && path.join(b.out_dir, "screenshots"); return d && exists(d) ? fs.readdirSync(d).filter((f) => /^screenshot-\d+\.png$/.test(f)).sort() : []; };
const getBuild = (id: any) => { const b = q.get("SELECT * FROM builds WHERE id=?", Number(id)); if (!b) throw new UserError("Build not found.", 404); return b; };
const flags = (o: any) => ({ apk: !!o?.apk, aab: !!o?.aab, screenshots: !!o?.screenshots, autoKeystore: !!o?.autoKeystore });
api.get("/stages", (_q, r) => { r.json(STAGES); });
api.get("/builds", (_q, r) => { r.json(q.all("SELECT * FROM builds ORDER BY id DESC LIMIT 400").map(buildView)); });
api.post("/builds", (x, r) => { r.json(enqueue(x.body.appIds || [], flags(x.body.options), !!x.body.failFast)); });
api.post("/builds/:id/cancel", (x, r) => { cancel(getBuild(x.params.id).id); r.json({ ok: true }); });
api.post("/builds/:id/retry", (x, r) => { const b = getBuild(x.params.id); r.json(enqueue([b.app_id], JSON.parse(b.options))); });
api.post("/builds/cancel-queued", (_q, r) => { for (const b of q.all("SELECT id FROM builds WHERE status='queued'")) cancel(b.id); r.json({ ok: true }); });
api.post("/builds/retry-failed", (_q, r) => { const f = q.all("SELECT b.app_id, b.options FROM builds b JOIN apps a ON a.id=b.app_id WHERE b.id=(SELECT max(id) FROM builds WHERE app_id=b.app_id) AND b.status='failed'"); if (!f.length) throw new UserError("No app's latest build has failed."); const out = f.map((b) => enqueue([b.app_id], JSON.parse(b.options))); r.json({ builds: out.flatMap((o) => o.builds), skipped: out.flatMap((o) => o.skipped) }); });
api.delete("/builds/:id", (x, r) => { const b = getBuild(x.params.id); if (["queued", "running"].includes(b.status)) throw new UserError("Cancel the build first."); if (b.out_dir && x.query.files === "1") { const d = path.resolve(b.out_dir); if (inside(settings().outputDir, d) && /[\\/]_history[\\/]build-\d+/.test(d)) rmrf(d); else for (const f of ["app-release.apk", "app-release.aab", "screenshots", "build-report.json", "build-report.html", "build-log.txt"]) rmrf(path.join(d, f)); } rmrf(safeJoin(dirs.builds, String(b.id))); q.run("DELETE FROM builds WHERE id=?", b.id); emit("queue", {}); r.json({ ok: true }); });
const inBuild = (id: number, f: string) => safeJoin(dirs.builds, String(id), f);
api.get("/builds/:id/log", (x, r) => { const f = inBuild(getBuild(x.params.id).id, "build-log.txt"); r.type("text/plain").send(exists(f) ? fs.readFileSync(f, "utf8").slice(-1_500_000) : ""); });
api.get("/builds/:id/report", (x, r) => { const f = inBuild(getBuild(x.params.id).id, "build-report.html"); if (!exists(f)) throw new UserError("This build has no report.", 404); r.type("html").send(fs.readFileSync(f, "utf8")); });
api.get("/builds/:id/file/:kind", (x, r) => { const b = getBuild(x.params.id), n = ({ apk: "app-release.apk", aab: "app-release.aab" } as any)[x.params.kind]; if (!n || !b.out_dir || !exists(path.join(b.out_dir, n))) throw new UserError("File not found. It may have been deleted.", 404); r.download(path.join(b.out_dir, n), `${b.package_name}-${n}`, { dotfiles: "allow" }); });
api.get("/builds/:id/shot/:name", (x, r) => { const b = getBuild(x.params.id); if (!shotList(b).includes(x.params.name)) throw new UserError("Screenshot not found.", 404); r.sendFile(path.join(b.out_dir, "screenshots", x.params.name), { dotfiles: "allow" }); });
api.delete("/builds/:id/shot/:name", (x, r) => { const b = getBuild(x.params.id); if (!shotList(b).includes(x.params.name)) throw new UserError("Screenshot not found.", 404); fs.rmSync(path.join(b.out_dir, "screenshots", x.params.name)); syncShots(b); r.json(buildView(getBuild(b.id))); });
api.get("/zip", (x, r) => {
  const ids = String(x.query.builds || "").split(",").map(Number).filter(Boolean).slice(0, 100), files: any[] = [], used = new Set<string>();
  for (const id of ids) { const b = getBuild(id); if (!b.out_dir || !exists(b.out_dir)) continue; let root = b.package_name; if (used.has(root)) root += "-build-" + id; used.add(root); for (const f of ["app-release.apk", "app-release.aab", "build-report.json", "build-report.html", "build-log.txt", ...(x.query.keys === "1" ? ["app-release.jks"] : [])]) if (exists(path.join(b.out_dir, f))) files.push({ path: path.join(b.out_dir, f), as: `${root}/${f}` }); for (const f of shotList(b)) files.push({ path: path.join(b.out_dir, "screenshots", f), as: `${root}/screenshots/${f}` }); }
  if (!files.length) throw new UserError("Nothing to export yet. Finish a build first.", 404);
  r.setHeader("Content-Type", "application/zip"); r.setHeader("Content-Disposition", `attachment; filename="${ids.length === 1 ? files[0].as.split("/")[0] : "AppForge-batch"}.zip"`); zipFiles(files).pipe(r);
});
api.post("/builds/:id/open", (x, r) => { const b = getBuild(x.params.id); openFolder(b.out_dir || outDirFor(b.package_name)); r.json({ ok: true }); });
api.post("/open-output", (_q, r) => { openFolder(settings().outputDir); r.json({ ok: true }); });
function openFolder(d: string) { if (!exists(d)) throw new UserError("That folder doesn't exist yet."); spawn(isWin ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open", [path.resolve(d)], { detached: true, stdio: "ignore" }).on("error", () => {}).unref(); }

// --- manual capture ------------------------------------------------------
let live: { build: any; info: any } | null = null;
const dev = async () => { const e = (await emulators()).find((x) => x.state === "device"); if (!e) throw new UserError("The emulator is not running. Start the session again."); return new Device(e.serial); };
api.post("/builds/:id/live", async (x, r) => { const b = getBuild(x.params.id), apk = b.out_dir && path.join(b.out_dir, "app-release.apk"); if (!apk || !exists(apk)) throw new UserError("This build has no APK."); await withDevice(async () => { const d = await ensureEmulator(() => {}), info = await apkInfo(apk); await d.prepare(); await d.install(apk, b.package_name, () => {}); await act(d, { action: "launch" }, b.package_name, 0, 0, info.activity); live = { build: b, info }; }); r.json({ ok: true, width: settings().screenWidth, height: settings().screenHeight }); });
api.get("/live/frame", async (_q, r) => { r.type("png").send(await (await dev()).png()); });
api.post("/live/act", async (x, r) => {
  if (!live) throw new UserError("Start a capture session first."); const s = settings(), b = x.body, d = await dev(); const n = (v: any, m: number) => { if (typeof v !== "number" || !(v >= 0 && v <= 1)) throw new UserError("Bad position."); return v * m; };
  if (b.action === "point") await d.tap(n(b.x, s.screenWidth), n(b.y, s.screenHeight)); else await act(d, checkScenario({ steps: [b] }).steps[0], live.build.package_name, s.screenWidth, s.screenHeight, live.info.activity); r.json({ ok: true });
});
function syncShots(b: any) {
  const n = shotList(b), rep = b.report && JSON.parse(b.report); if (!rep) return; const min = 4;
  rep.screenshots = { ...rep.screenshots, count: n.length, files: n, status: n.length >= min ? "complete" : "incomplete" }; const i = rep.validation.find((v: any) => v.name === "Screenshots"); const it = { name: "Screenshots", ok: n.length >= min, detail: `${n.length} captured`, level: "warning" }; i ? Object.assign(i, it) : rep.validation.push(it);
  if (b.status === "partial" && n.length >= min) b.status = rep.status = "success"; else if (b.status === "success" && rep.screenshots.requested && n.length < min) b.status = rep.status = "partial";
  q.run("UPDATE builds SET report=?, status=? WHERE id=?", JSON.stringify(rep), b.status, b.id); writeReport(b.out_dir, rep); writeReport(safeJoin(dirs.builds, String(b.id)), rep); emit("queue", {});
}
api.post("/live/capture", async (_q, r) => {
  if (!live) throw new UserError("Start a capture session first."); const b = getBuild(live.build.id), d = await dev(), f = await d.front(); if (f && f !== b.package_name) throw new UserError("The app isn't in front. Press Relaunch, then capture.");
  const png = await d.png(), a = await analyse(png), dir = path.join(b.out_dir, "screenshots"), { difference } = await import("./images.ts"); if (a.spread <= 4) throw new UserError("The screen is blank. Wait for it to load.");
  for (const n of shotList(b)) if (difference(await analyse(fs.readFileSync(path.join(dir, n))), a) < 0.03) throw new UserError(`This looks the same as ${n}. Open a different screen.`);
  fs.mkdirSync(dir, { recursive: true }); const last = Number(shotList(b).pop()?.match(/\d+/)?.[0] || 0), name = `screenshot-${String(last + 1).padStart(2, "0")}.png`; fs.writeFileSync(path.join(dir, name), png); syncShots(b); r.json(buildView(getBuild(b.id)));
});

// --- keystores, settings, system -----------------------------------------
api.get("/keystores", (_q, r) => { r.json(q.all("SELECT * FROM keystores ORDER BY created_at DESC").map(K.publicKs)); });
api.post("/keystores", async (x, r) => { r.json(K.publicKs(await K.generate(x.body))); });
api.post("/keystores/import", async (x, r) => { r.json(K.publicKs(await K.importKs(x.body))); });
api.post("/keystores/restore", async (x, r) => { r.json(K.publicKs(await K.restore(String(x.body.backup || ""), String(x.body.passphrase || "")))); });
api.post("/keystores/:id/backup", (x, r) => { const k = K.getKs(x.params.id); r.setHeader("Content-Disposition", `attachment; filename="${k.name.replace(/[^\w.-]/g, "-")}.afbackup"`); r.type("application/octet-stream").send(K.backup(k.id, x.body.passphrase)); });
// A plain attachment link, not a script-made file, so browsers and download managers treat it like any other download.
// It only counts as backed up once the whole file was sent.
api.get("/keystores/:id/jks", (x, r) => { const k = K.getKs(x.params.id); if (!exists(k.file)) throw new UserError("The keystore file is missing from the data folder.", 404); r.download(k.file, K.jksName(k), { dotfiles: "allow" }, (e) => { if (e) return void console.error("Keystore download failed:", e.message); q.run("UPDATE keystores SET backed_up_at=? WHERE id=?", now(), k.id); emit("queue", {}); }); });
// Works without the browser. Same disk, so it is deliberately not recorded as a backup.
api.post("/keystores/:id/save", (x, r) => { const k = K.getKs(x.params.id), d = safeJoin(settings().outputDir, "_keystores", k.id), f = path.join(d, K.jksName(k)); fs.mkdirSync(d, { recursive: true }); fs.copyFileSync(k.file, f); fs.writeFileSync(path.join(d, "keystore-info.txt"), K.infoText(k, K.jksName(k)), { mode: 0o600 }); try { openFolder(d); } catch { /* the path is shown anyway */ } r.json({ path: f }); });
api.post("/keystores/:id/info", (x, r) => { const k = K.getKs(x.params.id); r.type("text/plain").send(K.infoText(k, K.jksName(k))); });
api.post("/keystores/:id/reveal", (x, r) => { const s = K.secretsOf(K.getKs(x.params.id)); r.json({ storePassword: s.store, keyPassword: s.key }); });
api.delete("/keystores/:id", (x, r) => { K.removeKs(x.params.id); r.json({ ok: true }); });
api.get("/settings", (_q, r) => { r.json({ ...settings(), githubToken: !!githubToken(), dataDir: DATA }); });
api.put("/settings", (x, r) => { if ("githubToken" in x.body) { const t = x.body.githubToken; if (t && !/^[\w-]{20,255}$/.test(t)) throw new UserError("That doesn't look like a GitHub token."); setGithubToken(t || null); } saveSettings(x.body); r.json({ ...settings(), githubToken: !!githubToken(), dataDir: DATA }); });
api.get("/system", async (_q, r) => { r.json({ checks: await diagnostics(), avds: await avds().catch(() => []) }); });
api.post("/system/avd", async (_q, r) => { r.json({ name: await createAvd() }); });
api.get("/overview", (_q, r) => {
  const n = (s: string) => q.get(s)!.n, done = q.all("SELECT out_dir FROM builds WHERE out_dir IS NOT NULL"); let apk = 0, aab = 0, shots = 0; for (const b of done) { apk += +exists(path.join(b.out_dir, "app-release.apk")); aab += +exists(path.join(b.out_dir, "app-release.aab")); shots += shotList(b).length; }
  r.json({ apps: n("SELECT count(*) n FROM apps"), success: n("SELECT count(*) n FROM builds WHERE status IN ('success','partial')"), failed: n("SELECT count(*) n FROM builds WHERE status='failed'"), waiting: n("SELECT count(*) n FROM builds WHERE status='queued'"), running: n("SELECT count(*) n FROM builds WHERE status='running'"), apk, aab, shots });
});
api.use((_q, _r, next) => next(new UserError("Not found.", 404)));

app.get(/.*/, (req, res, next) => {
  if (/^\/assets\//.test(req.path)) return express.static(WEB)(req, res, next);
  res.setHeader("Set-Cookie", `${COOKIE}=${SESSION}; HttpOnly; SameSite=Strict; Path=/`); res.setHeader("Cache-Control", "no-store"); res.sendFile(path.join(WEB, "index.html"), { dotfiles: "allow" });
});
app.use((e: any, _q: any, r: any, _n: any) => { if (r.headersSent) return r.end(); if (!(e instanceof UserError) && !e.expose) console.error(e); const s = e.status && e.status >= 400 && e.status < 600 && e.status !== 499 ? e.status : 500; r.status(s).json({ error: e.message || "Something went wrong.", code: e.code }); });

const server = http.createServer(app), wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, sock, head) => { const o = req.headers.origin; if (req.url !== "/ws" || !okHost(req.headers.host) || !o || !okHost(o.replace(/^http:\/\//, "")) || !authed(req.headers.cookie)) return void sock.destroy(); wss.handleUpgrade(req, sock, head, () => {}); });
bus.on("event", (e) => { const m = JSON.stringify(e); for (const c of wss.clients) if (c.readyState === 1) c.send(m); });
server.on("error", (e: any) => { console.error(e.code === "EADDRINUSE" ? `Port ${PORT} is already in use. AppForge may be running already: open http://localhost:${PORT}, or set another PORT.` : e); process.exit(1); });
server.listen(PORT, HOST, () => { recover(); const u = `http://localhost:${PORT}`; console.log(`AppForge Studio is running at ${u}\nData folder: ${DATA}\nPress Ctrl+C to stop.`); if (process.argv.includes("--open") && isWin) spawn("explorer.exe", [u], { detached: true, stdio: "ignore" }).on("error", () => {}).unref(); });
for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => shutdown().finally(() => process.exit(0)));
