// One application, start to finish, in its own disposable workspace.
import fs from "node:fs";
import path from "node:path";
import { dirs, emit, exists, now, outDirFor, packageError, q, read, rmrf, safeJoin, settings, UserError } from "./core.ts";
import { capacitorIdentity, customize, variantOf, walkFiles, type AppConfig, type Ctx } from "./customize.ts";
import { detect, firstExisting, wrapperVersion, type Detection } from "./detect.ts";
import { workingCopy } from "./git.ts";
import { generateFor, getKs, infoText, secretsOf } from "./keystore.ts";
import { run, type RunOpts } from "./proc.ts";
import { redact } from "./secrets.ts";
import { captureScenario } from "./shots.ts";
import { buildTools, corepackCli, flutterPath, jbin, npmCli, pickJdk, sdk, type Jdk } from "./tools.ts";
import { validateAab, validateApk, type Item } from "./validate.ts";
import { stripSignatures } from "./zip.ts";
import { writeReport } from "./report.ts";

export const STAGES = ["prepare", "dependencies", "web", "customize", "gradle", "sign", "verify", "publish", "screenshots"] as const;
export type Stage = (typeof STAGES)[number];
export interface BuildOptions { apk: boolean; aab: boolean; screenshots: boolean; autoKeystore: boolean }
export const loadApp = (id: string) => { const a = q.get("SELECT * FROM apps WHERE id=?", id); if (!a) throw new UserError("Application not found.", 404); return { ...a, config: JSON.parse(a.config) as AppConfig, detection: a.detection ? (JSON.parse(a.detection) as Detection) : null }; };
export const assetFile = (id: string, kind: string) => safeJoin(dirs.assets, id, kind);

export function preflight(app: ReturnType<typeof loadApp>, o: BuildOptions) {
  const c = app.config, d = app.detection, e: string[] = [];
  if (app.status !== "ready" || !d) e.push("The repository is not imported yet."); else if (d.framework === "unsupported") e.push(d.reason || "Unsupported project.");
  if (!app.trusted) e.push("Allow this repository to run its build code first (Repository tab).");
  const p = packageError(c.packageName); if (p) e.push(p);
  if (!c.appName.trim()) e.push("Enter an app name.");
  if (!app.keystore_id && !o.autoKeystore) e.push("Choose or generate a signing keystore.");
  if (!app.keystore_id && (c.published || app.signed_sha256)) e.push("This app already has a signing identity. Attach its original keystore; a new key will not be generated.");
  if (!o.apk && !o.aab) e.push("Choose at least one of APK and AAB.");
  if (o.screenshots && !o.apk) e.push("Screenshots need the APK.");
  return e;
}
const HINTS: [RegExp, string][] = [
  [/Unsupported class file major version|incompatible with.*Java|requires? (?:at least )?(?:JVM runtime version|Java) \d+/i, "The JDK version doesn't fit this project. Install the version named below; AppForge picks the matching one by itself."],
  [/licen[cs]es? have not been accepted|You have not accepted the license/i, "Android SDK licences are not accepted. Run: sdkmanager --licenses"],
  [/failed to find target with hash string '([^']+)'|Failed to find Platform SDK/i, "An SDK platform this project needs is missing. Install it with sdkmanager \"platforms;android-XX\"."],
  [/No matching client found for package name/i, "google-services.json does not include the new package name."],
  [/Could not (?:GET|resolve|HEAD)|UnknownHostException|Connect(?:ion)? timed out/i, "A dependency could not be downloaded. Check the internet connection or a proxy/firewall, then retry."],
  [/OutOfMemoryError|insufficient memory|GC overhead/i, "The build ran out of memory. Lower the number of simultaneous builds in Settings."],
  [/There is not enough space on the disk|No space left/i, "The disk is full."],
  [/Filename too long|path (?:is )?too long|260 characters/i, "A file path is too long for Windows. Set a shorter workspace folder in Settings, such as C:\\AFW, and enable long paths in Windows."],
  [/AAPT: error/i, "A resource file has an error. See the AAPT line in the log."],
  [/Execution failed for task '.*(?:compile|kapt|ksp).*'/i, "The app's own source code did not compile."],
  [/ERESOLVE/i, "npm found conflicting dependency versions in package.json."],
];
const hint = (t: string) => HINTS.find(([r]) => r.test(t))?.[1];

export class Job {
  log: fs.WriteStream; dir: string; ws: string; warnings: string[] = []; items: Item[] = []; stages: Record<string, any>; jdk!: Jdk; started = Date.now(); app; opts: BuildOptions; stage: Stage = "prepare";
  constructor(public row: any, public signal: AbortSignal) {
    this.app = loadApp(row.app_id); this.opts = JSON.parse(row.options);
    this.dir = safeJoin(dirs.builds, String(row.id)); fs.mkdirSync(this.dir, { recursive: true });
    this.ws = safeJoin(settings().workspaceDir, "b" + row.id); this.log = fs.createWriteStream(path.join(this.dir, "build-log.txt"));
    this.stages = Object.fromEntries(STAGES.map((s) => [s, { state: "waiting" }]));
  }
  line = (l: string) => { const s = redact(l); this.log.write(s + "\n"); emit("log", { buildId: this.row.id, line: s }); };
  warn = (s: string) => { this.warnings.push(s); this.line("WARNING: " + s); };
  opt(x: RunOpts = {}): RunOpts {
    const env = { "PATH+": [path.dirname(process.execPath), this.jdk && path.join(this.jdk.home, "bin")].filter(Boolean).join(process.platform === "win32" ? ";" : ":"), JAVA_HOME: this.jdk?.home, ANDROID_HOME: sdk(), ANDROID_SDK_ROOT: sdk(), ...x.env };
    return { log: this.line, signal: this.signal, timeoutMs: settings().buildTimeoutMin * 60_000, ...x, env };
  }
  async step<T>(s: Stage, skip: boolean, f: () => Promise<T>): Promise<T | undefined> {
    this.stage = s; const t = Date.now();
    const set = (state: string) => { this.stages[s] = { state, ms: state === "running" ? 0 : Date.now() - t }; q.run("UPDATE builds SET stage=?, stages=? WHERE id=?", s, JSON.stringify(this.stages), this.row.id); emit("build", { buildId: this.row.id, appId: this.app.id, stage: s, stages: this.stages, status: "running" }); };
    if (skip) { set("skipped"); return; }
    if (this.signal.aborted) throw new UserError("Cancelled.", 499, "cancelled");
    this.line(`\n=== ${s.toUpperCase()} ===`); set("running");
    try { const r = await f(); set("done"); return r; } catch (e) { set("failed"); throw e; }
  }
  async execute() {
    const { app, opts } = this, cfg = app.config; let det = app.detection!; const s = settings();
    const problems = preflight(app, opts); if (problems.length) throw new UserError(problems.join("\n"));
    let project = "", android = "", apkRaw = "", aabRaw = ""; const outDir = outDirFor(cfg.packageName); let ks: any, final: { apk?: string; aab?: string } = {};
    const isWeb = det.framework === "capacitor", isJs = isWeb || det.framework === "react-native";

    await this.step("prepare", false, async () => {
      buildTools(); rmrf(this.ws); fs.mkdirSync(path.dirname(this.ws), { recursive: true });
      await workingCopy(app.repo_dir, app.commit_hash, this.ws, { log: this.line, signal: this.signal });
      project = safeJoin(this.ws, det.subdir); android = det.androidDir !== null ? safeJoin(this.ws, det.androidDir) : path.join(project, "android");
      this.jdk = pickJdk(det.androidDir !== null ? wrapperVersion(android) : null, det.javaMin);
      this.line(`JDK ${this.jdk.version}: ${this.jdk.home}`); this.line(`Commit ${app.commit_hash} on ${app.branch}`);
      if (!app.keystore_id) { const k = await generateFor(cfg.packageName, cfg.appName); q.run("UPDATE apps SET keystore_id=? WHERE id=?", k.id, app.id); app.keystore_id = k.id; this.warn(`A new signing key "${k.name}" was generated. Back it up in Keystore Manager: updates are impossible without it.`); }
      ks = getKs(app.keystore_id);
      if (app.signed_sha256 && app.signed_sha256 !== ks.sha256) this.warn("This build uses a different signing key than earlier builds. Installed copies can't be updated with it.");
    });

    await this.step("dependencies", det.framework.startsWith("native"), async () => {
      if (det.framework === "flutter") { await run(flutterPath(), ["pub", "get"], this.opt({ cwd: project })); return; }
      const ig = cfg.allowInstallScripts ? [] : ["--ignore-scripts"];
      if (ig.length) this.line("Package install scripts are off for this app.");
      const npm = (a: string[]) => run(process.execPath, [npmCli(), ...a], this.opt({ cwd: project, label: "npm " + a.join(" ") }));
      const cp = corepackCli();
      if (det.packageManager !== "npm" && cp) {
        const pm = det.packageManager!, berry = exists(path.join(project, ".yarnrc.yml"));
        await run(process.execPath, [cp, pm, "install", ...(pm === "yarn" && berry ? (ig.length ? ["--mode=skip-build"] : []) : ["--frozen-lockfile", ...ig])], this.opt({ cwd: project, label: `${pm} install`, env: { COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" } }));
      } else {
        if (det.packageManager !== "npm") this.warn(`This project uses ${det.packageManager}, but Corepack isn't available, so npm was used. Versions may differ from its lock file.`);
        const base = ["--no-audit", "--no-fund", "--prefer-offline", "--include=dev", ...ig];
        const locked = det.packageManager === "npm" && exists(path.join(project, "package-lock.json"));
        try { await npm([locked ? "ci" : "install", ...base]); } catch (e: any) {
          if (e.code === "cancelled" || e.code === "timeout" || !/EUSAGE|in sync|ERESOLVE/.test(e.output || "")) throw e;
          const legacy = /ERESOLVE/.test(e.output); this.warn(legacy ? "npm reported conflicting peer dependencies; installed with --legacy-peer-deps." : "package-lock.json does not match package.json; used npm install instead of npm ci.");
          await npm(["install", ...base, ...(legacy ? ["--legacy-peer-deps"] : [])]);
        }
      }
    });

    await this.step("web", !isWeb, async () => {
      const pkg = JSON.parse(read(path.join(project, "package.json"))), name = cfg.buildScript || "build";
      if (pkg.scripts?.[name]) {
        const env = Object.fromEntries(cfg.webEnv.split("\n").filter((l: string) => l.trim()).map((l: string) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]));
        await run(process.execPath, [npmCli(), "run", name], this.opt({ cwd: project, env, label: "npm run " + name }));
      } else this.warn(`package.json has no "${name}" script; using the web files in the repository.`);
      const c = read(firstExisting(project, "capacitor.config.ts", "capacitor.config.json", "capacitor.config.js")!), wd = c.match(/["']?webDir["']?\s*:\s*["'`]([^"'`]+)/)?.[1] || "www";
      if (!exists(path.join(safeJoin(this.ws, det.subdir, wd), "index.html"))) throw new UserError(`The web build finished but ${wd}/index.html is missing. Check webDir in the Capacitor config and the build script name.`);
      if (/["']?url["']?\s*:\s*["'`]https?:\/\//.test(c)) this.warn("The Capacitor config has server.url set, so the app loads a live website instead of its bundled files.");
    });

    await this.step("customize", false, async () => {
      if (isWeb) {
        capacitorIdentity(project, cfg, this.warn);
        let cli = ""; for (let d = project; ; d = path.dirname(d)) { const p = path.join(d, "node_modules/@capacitor/cli/bin/capacitor"); if (exists(p)) { cli = p; break; } if (d === this.ws || d === path.dirname(d)) break; }
        if (!cli) throw new UserError("@capacitor/cli is not installed in this project. Add it to devDependencies and commit.");
        const cap = (a: string[]) => run(process.execPath, [cli, ...a], this.opt({ cwd: project, label: "npx cap " + a.join(" "), env: { CI: "1" } }));
        if (det.androidDir === null) {
          await cap(["add", "android"]); const n = detect(this.ws, det.subdir); if (n.androidDir === null) throw new UserError("Capacitor could not create the Android project.");
          // The template already carries the new identity; keep that as the "old" one.
          det = { ...n, applicationId: n.applicationId }; this.jdk = pickJdk(wrapperVersion(android), det.javaMin);
        } else await cap(["sync", "android"]);
      }
      const rd = (k: string) => { const f = assetFile(app.id, k); return exists(f) ? fs.readFileSync(f) : undefined; };
      const ctx: Ctx = { root: this.ws, project, android, module: det.module!, det, cfg, assets: { icon: cfg.icon ? rd("icon.png") : undefined, splash: cfg.splash ? rd("splash.png") : undefined, googleServices: cfg.googleServices ? rd("google-services.json")?.toString() : undefined }, log: this.line, warn: this.warn };
      await customize(ctx);
      fs.appendFileSync(path.join(android, "local.properties"), `\nsdk.dir=${sdk().replace(/\\/g, "\\\\").replace(/:/g, "\\:")}\n`);
    });

    await this.step("gradle", false, async () => {
      const v = variantOf({ cfg, det });
      try {
        if (det.framework === "flutter") {
          for (const [on, t] of [[opts.apk, "apk"], [opts.aab, "appbundle"]] as const) if (on) await run(flutterPath(), ["build", t, "--release", ...(v.flavor ? ["--flavor", v.flavor] : []), `--build-name=${cfg.versionName}`, `--build-number=${cfg.versionCode}`], this.opt({ cwd: project, label: `flutter build ${t}` }));
        } else {
          const jar = path.join(android, "gradle/wrapper/gradle-wrapper.jar"); if (!exists(jar)) throw new UserError("gradle/wrapper/gradle-wrapper.jar is missing. Commit the Gradle wrapper to the repository.");
          const m = ":" + det.module, tasks = [...(opts.apk ? [`${m}:assemble${v.task}`] : []), ...(opts.aab ? [`${m}:bundle${v.task}`] : [])];
          // Same entry point gradlew.bat uses, without going through cmd.exe.
          await run(jbin(this.jdk, "java"), ["-Dorg.gradle.appname=gradlew", "-classpath", jar, "org.gradle.wrapper.GradleWrapperMain", ...tasks, "--no-daemon", "--console=plain", `-Dorg.gradle.java.home=${this.jdk.home}`], this.opt({ cwd: android, label: "gradlew " + tasks.join(" ") }));
        }
      } catch (e: any) { if (e.code === "exit") { const h = hint(e.output || ""); const why = (e.output || "").match(/\* What went wrong:\n([\s\S]*?)\n\* Try/)?.[1]?.trim(); throw new UserError([h, why || e.message].filter(Boolean).join("\n")); } throw e; }
      const outs = [project, android].flatMap((r) => walkFiles(r, (f) => /[\\/]outputs[\\/]/.test(f) && /\.(apk|aab)$/.test(f), /^(node_modules|\.git|\.gradle|src)$/)), uniq = [...new Set(outs)];
      const isV = (f: string) => { const s = f.toLowerCase().split(/[\\/]/); return !s.some((x) => /androidtest|^debug$/.test(x)) && (s.includes(v.name.toLowerCase()) || (s.includes(v.buildType.toLowerCase()) && (!v.flavor || s.includes(v.flavor.toLowerCase())))); };
      const one = (ext: string) => { const c = uniq.filter((f) => f.endsWith(ext) && isV(f)); const u = c.length > 1 ? c.filter((f) => /universal/i.test(f)) : c; if (u.length === 1) return u[0]; if (!c.length) throw new UserError(`Gradle finished, but no ${v.name} ${ext} file was produced. Check the build variant under Advanced.`); throw new UserError(`Gradle produced ${c.length} ${ext} files and none is universal: ${c.map((f) => path.basename(f)).join(", ")}. Pick one build variant under Advanced.`); };
      if (opts.apk) apkRaw = one(".apk"); if (opts.aab) aabRaw = one(".aab");
      this.line(`Built: ${[apkRaw, aabRaw].filter(Boolean).map((f) => path.relative(this.ws, f)).join(", ")}`);
    });

    const staged = path.join(this.dir, "out"); fs.mkdirSync(staged, { recursive: true });
    await this.step("sign", false, async () => {
      const sec = secretsOf(ks), env = { AF_SP: sec.store, AF_KP: sec.key };
      if (opts.apk) {
        final.apk = path.join(staged, "app-release.apk");
        await run(jbin(this.jdk, "java"), ["-jar", buildTools().apksigner, "sign", "--ks", ks.file, "--ks-key-alias", ks.alias, "--ks-pass", "env:AF_SP", "--key-pass", "env:AF_KP", "--out", final.apk, apkRaw], { env, signal: this.signal, log: this.line, label: "apksigner sign app-release.apk" });
        rmrf(final.apk + ".idsig");
      }
      if (opts.aab) {
        final.aab = path.join(staged, "app-release.aab"); await stripSignatures(aabRaw, final.aab);
        await run(jbin(this.jdk, "jarsigner"), ["-sigalg", "SHA256withRSA", "-digestalg", "SHA-256", "-keystore", ks.file, "-storepass:env", "AF_SP", "-keypass:env", "AF_KP", final.aab, ks.alias], { env, signal: this.signal, log: this.line, quiet: true, label: "jarsigner app-release.aab" });
      }
      this.line(`Signed with "${ks.name}" (${ks.sha256.slice(0, 23)}…)`);
    });

    await this.step("verify", false, async () => {
      const e = { pkg: cfg.packageName, versionName: cfg.versionName, versionCode: cfg.versionCode, appName: cfg.appName, sha256: ks.sha256 };
      if (final.apk) this.items.push(...(await validateApk(this.jdk, final.apk, e))); if (final.aab) this.items.push(...(await validateAab(this.jdk, final.aab, e)));
      for (const i of this.items) this.line(`${i.ok ? "PASS" : i.level === "error" ? "FAIL" : "WARN"}  ${i.name}: ${i.detail}`);
      const bad = this.items.filter((i) => !i.ok && i.level === "error"); if (bad.length) throw new UserError("Validation failed: " + bad.map((b) => `${b.name} (${b.detail})`).join("; "));
      for (const i of this.items) if (!i.ok) this.warnings.push(`${i.name}: ${i.detail}`);
    });

    await this.step("publish", false, async () => {
      if (s.copyKeystore) fs.copyFileSync(ks.file, path.join(staged, "app-release.jks"));
      if (s.copyKeystore && s.writeKeystoreInfo) fs.writeFileSync(path.join(staged, "keystore-info.txt"), infoText(ks, "app-release.jks"), { mode: 0o600 });
      publish(this.row.id, staged, outDir); q.run("UPDATE apps SET signed_sha256=? WHERE id=?", ks.sha256, app.id);
      if (final.apk) final.apk = path.join(outDir, "app-release.apk"); if (final.aab) final.aab = path.join(outDir, "app-release.aab");
    });

    let shots: any = { requested: opts.screenshots, count: 0, status: "not requested", failures: [] };
    try {
      await this.step("screenshots", !opts.screenshots, async () => {
        const r = await captureScenario({ apk: final.apk!, pkg: cfg.packageName, out: path.join(outDir, "screenshots"), scenario: cfg.scenario, log: this.line, signal: this.signal });
        shots = { requested: true, count: r.files.length, status: r.files.length >= r.minimum ? "complete" : "incomplete", failures: r.failures, files: r.files, install: r.install };
        for (const f of r.failures) this.warn("Screenshots: " + f);
        if (r.files.length < r.minimum) throw new UserError(`${r.files.length} of ${r.minimum} different screens were captured. Use Screenshot Gallery → Capture by hand to add the rest.`);
      });
    } catch (e: any) { if (this.signal.aborted) shots.failures.push("Cancelled"); else if (shots.status === "not requested") shots = { ...shots, status: "failed" }; shots.failures.push(e.message); this.warn(e.message); }
    if (opts.screenshots) this.items.push({ name: "Screenshots", ok: shots.status === "complete", detail: `${shots.count} captured`, level: "warning" });
    return this.finish(opts.screenshots && shots.status !== "complete" ? "partial" : "success", null, { ks, shots, final, det, outDir });
  }
  async finish(status: string, error: string | null, x: any = {}) {
    const { app } = this, c = app.config, report = {
      buildId: this.row.id, status, appName: c.appName, packageName: c.packageName, versionName: c.versionName, versionCode: c.versionCode, framework: x.det?.label || app.detection?.label, repositoryUrl: app.repo_url, branch: app.branch, commit: app.commit_hash,
      buildDate: new Date(this.started).toISOString(), durationSeconds: Math.round((Date.now() - this.started) / 1000), apk: x.final?.apk || null, aab: x.final?.aab || null,
      keystore: x.ks ? { name: x.ks.name, alias: x.ks.alias, sha256: x.ks.sha256 } : null, signingVerified: this.items.some((i) => / signature$/.test(i.name)) && this.items.filter((i) => / sign(ature|ing key)$/.test(i.name)).every((i) => i.ok),
      screenshots: x.shots || { count: 0, status: "not reached" }, stages: this.stages, validation: this.items, warnings: this.warnings, errors: error ? [error] : [],
      note: "A verified build is not the same as approval for Google Play. Store listing, policies, data safety and target SDK rules still apply.",
    };
    this.line(`\n=== ${status.toUpperCase()} in ${report.durationSeconds} s ===`); if (error) this.line(redact(error));
    await new Promise<void>((r) => this.log.end(() => r()));
    writeReport(this.dir, report);
    if (x.outDir) for (const f of ["build-report.json", "build-report.html", "build-log.txt"]) fs.copyFileSync(path.join(this.dir, f), path.join(x.outDir, f));
    q.run("UPDATE builds SET status=?, error=?, report=?, out_dir=?, finished_at=?, stages=? WHERE id=?", status, error && redact(error), JSON.stringify(report), x.outDir || null, now(), JSON.stringify(this.stages), this.row.id);
    rmrf(path.join(this.dir, "out")); if (status !== "failed" || !settings().keepFailedWorkspace) try { rmrf(this.ws); } catch { /* a file is still locked; swept at next start */ }
    return status;
  }
}
const OURS = ["app-release.apk", "app-release.aab", "app-release.jks", "keystore-info.txt", "screenshots", "build-report.json", "build-report.html", "build-log.txt"];
/** Swap in new files. The previous build moves to _history and is put back if anything goes wrong. */
export function publish(id: number, staged: string, outDir: string) {
  fs.mkdirSync(outDir, { recursive: true });
  const inc = path.join(outDir, `.incoming-${id}`); rmrf(inc); fs.cpSync(staged, inc, { recursive: true });
  const have = OURS.filter((f) => exists(path.join(outDir, f))), prev = q.get("SELECT id FROM builds WHERE out_dir=? ORDER BY id DESC", outDir)?.id;
  let hist = path.join(outDir, "_history", prev ? `build-${prev}` : `before-${id}`); if (exists(hist)) hist += "-" + Date.now();
  const moved: [string, string][] = [], mv = (a: string, b: string) => { for (let i = 0; ; i++) try { fs.renameSync(a, b); moved.push([a, b]); return; } catch (e: any) { if (i > 8 || !/EBUSY|EPERM|EACCES/.test(e.code)) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250); } };
  try {
    if (have.length) { fs.mkdirSync(hist, { recursive: true }); for (const f of have) mv(path.join(outDir, f), path.join(hist, f)); }
    for (const f of fs.readdirSync(inc)) mv(path.join(inc, f), path.join(outDir, f));
  } catch (e: any) { for (const [a, b] of moved.reverse()) try { fs.renameSync(b, a); } catch { /* keep going */ } rmrf(inc); throw new UserError(`The output folder is in use (${e.message}). Close any program that has its files open and retry. The previous build is untouched.`); }
  rmrf(inc); if (have.length) q.run("UPDATE builds SET out_dir=? WHERE out_dir=?", hist, outDir);
}
export async function outcomeGuard(row: any, signal: AbortSignal): Promise<string> {
  let j: Job | undefined;
  try { j = new Job(row, signal); return await j.execute(); }
  catch (e: any) {
    const status = signal.aborted ? "cancelled" : "failed", msg = signal.aborted ? "Cancelled." : e.message || String(e);
    if (!(e instanceof UserError)) console.error(e);
    try { if (j) return await j.finish(status, msg); } catch (x) { console.error(x); }
    q.run("UPDATE builds SET status=?, error=?, finished_at=? WHERE id=?", status, msg, now(), row.id); return status;
  }
}
