// Finds the JDK, Android SDK, emulator and Git, and reports what is missing.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { exists, isWin, read, settings, UserError } from "./core.ts";
import { run } from "./proc.ts";

const exe = (n: string) => (isWin ? n + ".exe" : n);
const ls = (d: string) => { try { return fs.readdirSync(d); } catch { return []; } };
const verCmp = (a: string, b: string) => { const x = a.split(/[.-]/).map(Number), y = b.split(/[.-]/).map(Number); for (let i = 0; i < 4; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };
export function onPath(name: string): string | null {
  for (const d of (process.env.PATH || process.env.Path || "").split(path.delimiter)) if (d && exists(path.join(d, name))) return path.join(d, name);
  return null;
}
export interface Jdk { home: string; version: number }
export function jdks(): Jdk[] {
  const c = new Set<string>();
  const add = (p?: string | null) => p && c.add(path.resolve(p));
  add(settings().javaHome); add(process.env.JAVA_HOME);
  if (isWin) {
    for (const pf of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], path.join(process.env.LOCALAPPDATA || "", "Programs")]) {
      if (!pf) continue;
      for (const v of ["Java", "Eclipse Adoptium", "Microsoft", "Amazon Corretto", "Zulu", "BellSoft", "Semeru"]) for (const d of ls(path.join(pf, v))) add(path.join(pf, v, d));
      add(path.join(pf, "Android", "Android Studio", "jbr"));
    }
  } else for (const d of ls("/usr/lib/jvm")) add(path.join("/usr/lib/jvm", d));
  for (const d of ls(path.join(os.homedir(), ".jdks"))) add(path.join(os.homedir(), ".jdks", d));
  const j = onPath(exe("javac")); if (j) try { add(path.dirname(path.dirname(fs.realpathSync(j)))); } catch { /* ignore */ }
  const seen = new Set<string>(), out: Jdk[] = [];
  for (const h of c) {
    if (!exists(path.join(h, "bin", exe("javac")))) continue;
    const real = fs.realpathSync(h); if (seen.has(real)) continue; seen.add(real);
    const m = read(path.join(h, "release")).match(/JAVA_VERSION="(?:1\.)?(\d+)/);
    if (m) out.push({ home: h, version: +m[1] });
  }
  return out;
}
/** Newest JDK a Gradle version can run on. https://docs.gradle.org/current/userguide/compatibility.html */
export function maxJavaFor(gradle: string) {
  const t: [string, number][] = [["9.4", 26], ["9.1", 25], ["8.14", 24], ["8.10", 23], ["8.8", 22], ["8.5", 21], ["8.3", 20], ["7.6", 19], ["7.5", 18], ["7.3", 17], ["7.0", 16], ["6.7", 15], ["6.3", 14], ["6.0", 13], ["5.4", 12], ["5.0", 11]];
  return t.find(([g]) => verCmp(gradle, g) >= 0)?.[1] ?? 10;
}
export function pickJdk(gradle: string | null, minimum = 11): Jdk {
  const all = jdks(), max = gradle ? maxJavaFor(gradle) : 21, want = settings().javaHome;
  const pinned = want && all.find((j) => path.resolve(want) === path.resolve(j.home));
  if (pinned && pinned.version <= max && pinned.version >= minimum) return pinned;
  const good = all.filter((j) => j.version <= max && j.version >= minimum).sort((a, b) => (b.version === 21 ? 1 : 0) - (a.version === 21 ? 1 : 0) || b.version - a.version);
  if (good[0]) return good[0];
  throw new UserError(all.length
    ? `This project needs JDK ${minimum}${max > minimum ? ` to ${max}` : ""} (Gradle ${gradle}). Installed: ${all.map((j) => j.version).join(", ")}. Install a matching JDK next to the current one.`
    : "No Java JDK found. Install JDK 21, or set Java home in Settings.");
}
export function anyJdk(): Jdk { const a = jdks().sort((x, y) => y.version - x.version); if (!a[0]) throw new UserError("No Java JDK found. Install JDK 21, or set Java home in Settings."); return a.find((j) => j.version === 21) || a[0]; }
export const jbin = (j: Jdk, n: string) => path.join(j.home, "bin", exe(n));

export function sdk(): string {
  for (const p of [settings().sdkPath, process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, isWin ? path.join(process.env.LOCALAPPDATA || "", "Android", "Sdk") : path.join(os.homedir(), "Android/Sdk"), isWin ? "C:\\Android\\Sdk" : "/usr/lib/android-sdk", isWin ? "C:\\Android" : ""])
    if (p && (exists(path.join(p, "platform-tools")) || exists(path.join(p, "build-tools")) || exists(path.join(p, "cmdline-tools")))) return path.resolve(p);
  throw new UserError("Android SDK not found. Install the command-line tools, or set the SDK path in Settings.");
}
export function buildTools() {
  const d = path.join(sdk(), "build-tools");
  const v = ls(d).filter((x) => /^\d/.test(x) && exists(path.join(d, x, "lib", "apksigner.jar"))).sort(verCmp).pop();
  if (!v) throw new UserError("Android Build Tools not found. Run: sdkmanager \"build-tools;35.0.0\"");
  const b = path.join(d, v);
  return { version: v, apksigner: path.join(b, "lib", "apksigner.jar"), aapt2: path.join(b, exe("aapt2")), zipalign: path.join(b, exe("zipalign")) };
}
export const adbPath = () => { const p = path.join(sdk(), "platform-tools", exe("adb")); if (!exists(p)) throw new UserError("ADB not found. Run: sdkmanager \"platform-tools\""); return p; };
export const emulatorPath = () => {
  const s = settings().emulatorPath;
  for (const p of [s, s && path.join(s, exe("emulator")), path.join(sdk(), "emulator", exe("emulator"))]) if (p && exists(p) && fs.statSync(p).isFile()) return p;
  throw new UserError("Android Emulator not found. Run: sdkmanager \"emulator\"");
};
export const gitPath = () => {
  const s = settings().gitPath;
  for (const p of [s, s && path.join(s, "bin", exe("git")), onPath(exe("git")), isWin && path.join(process.env.ProgramFiles || "", "Git", "cmd", "git.exe"), isWin && path.join(process.env.LOCALAPPDATA || "", "Programs", "Git", "cmd", "git.exe")]) if (p && exists(p) && fs.statSync(p).isFile()) return p;
  throw new UserError("Git not found. Install Git for Windows, or set its path in Settings.");
};
export const flutterPath = () => {
  const s = settings().flutterPath, n = isWin ? "flutter.bat" : "flutter";
  for (const p of [s, s && path.join(s, "bin", n), onPath(n), isWin ? "C:\\flutter\\bin\\flutter.bat" : "", isWin ? "C:\\src\\flutter\\bin\\flutter.bat" : ""]) if (p && exists(p) && fs.statSync(p).isFile()) return p;
  throw new UserError("Flutter SDK not found. Install Flutter, or set its path in Settings.");
};
/** npm is run through node directly, so no .cmd shim is involved on Windows. */
export function npmCli() {
  const d = path.dirname(process.execPath);
  for (const p of [path.join(d, "node_modules/npm/bin/npm-cli.js"), path.join(d, "../lib/node_modules/npm/bin/npm-cli.js"), isWin && process.env.APPDATA ? path.join(process.env.APPDATA, "npm/node_modules/npm/bin/npm-cli.js") : ""]) if (p && exists(p)) return p;
  const n = onPath("npm"); if (n && !isWin) { const r = fs.realpathSync(n); if (r.endsWith(".js")) return r; }
  throw new UserError("npm not found next to Node.js. Reinstall Node.js from nodejs.org.");
}
export function corepackCli() {
  const d = path.dirname(process.execPath);
  for (const p of [path.join(d, "node_modules/corepack/dist/corepack.js"), path.join(d, "../lib/node_modules/corepack/dist/corepack.js")]) if (exists(p)) return p;
  return null;
}
export function systemImages() {
  const r: string[] = []; let base = ""; try { base = path.join(sdk(), "system-images"); } catch { return r; }
  for (const a of ls(base)) for (const t of ls(path.join(base, a))) for (const abi of ls(path.join(base, a, t))) if (exists(path.join(base, a, t, abi, "system.img"))) r.push(`system-images;${a};${t};${abi}`);
  return r;
}
export async function avds() { return (await run(emulatorPath(), ["-list-avds"], { timeoutMs: 20000 })).out.split("\n").map((s) => s.trim()).filter((s) => /^[\w.-]+$/.test(s)); }

export interface Check { id: string; name: string; ok: boolean; required: boolean; detail: string; fix?: string }
export async function diagnostics(): Promise<Check[]> {
  const s = settings(), out: Check[] = [];
  const add = async (id: string, name: string, required: boolean, f: () => Promise<string> | string, fix: string) => {
    try { out.push({ id, name, required, ok: true, detail: await f() }); } catch (e: any) { out.push({ id, name, required, ok: false, detail: e.message.split("\n")[0], fix }); }
  };
  const first = (r: { out: string; err: string }) => (r.out || r.err).trim().split("\n")[0];
  await add("node", "Node.js", true, () => process.version, "winget install OpenJS.NodeJS.LTS");
  await add("npm", "npm", true, async () => first(await run(process.execPath, [npmCli(), "--version"])), "Reinstall Node.js from nodejs.org");
  await add("git", "Git", true, async () => first(await run(gitPath(), ["--version"])), "winget install Git.Git");
  await add("java", "Java JDK", true, () => { const j = jdks(); if (!j.length) throw new Error("No JDK found (a JRE is not enough)."); return j.map((x) => `JDK ${x.version} (${x.home})`).join("; "); }, "winget install EclipseAdoptium.Temurin.21.JDK");
  await add("sdk", "Android SDK", true, () => sdk(), "Download \"Command line tools only\" from https://developer.android.com/studio#command-line-tools-only and extract to C:\\Android\\Sdk\\cmdline-tools\\latest");
  await add("cmdline", "SDK command-line tools", false, () => { const p = path.join(sdk(), "cmdline-tools"); const v = ls(p).find((x) => exists(path.join(p, x, "bin"))); if (!v) throw new Error("Not installed. Only needed to install more SDK packages."); return v; }, "Extract to C:\\Android\\Sdk\\cmdline-tools\\latest");
  await add("ptools", "Platform Tools (ADB)", true, async () => first(await run(adbPath(), ["version"])), "sdkmanager \"platform-tools\"");
  await add("btools", "Build Tools", true, () => buildTools().version, "sdkmanager \"build-tools;35.0.0\"");
  await add("platform", "SDK platforms", true, () => { const p = ls(path.join(sdk(), "platforms")).filter((x) => /^android-/.test(x)); if (!p.length) throw new Error("No SDK platform installed."); return p.join(", "); }, "sdkmanager \"platforms;android-35\"");
  await add("licenses", "SDK licences", true, () => { if (!ls(path.join(sdk(), "licenses")).length) throw new Error("Licences not accepted, so Gradle can't download missing packages."); return "Accepted"; }, "sdkmanager --licenses");
  await add("gradle", "Gradle Wrapper support", true, () => { const j = anyJdk(); return `Runs each project's own wrapper with JDK ${j.version}`; }, "Install a JDK first. No separate Gradle install is needed.");
  await add("emulator", "Android Emulator", false, async () => first(await run(emulatorPath(), ["-version"], { timeoutMs: 20000 })), "sdkmanager \"emulator\"");
  await add("image", "Emulator system image", false, () => { const i = systemImages(); if (!i.length) throw new Error("No system image installed."); return i.join(", "); }, "sdkmanager \"system-images;android-35;google_apis;x86_64\"");
  await add("avd", "Emulator device", false, async () => { const a = await avds(); if (!a.length) throw new Error("No virtual device yet."); return a.join(", "); }, "Use \"Create emulator device\" below");
  await add("flutter", "Flutter SDK", false, () => flutterPath(), "Only for Flutter apps: https://docs.flutter.dev/get-started/install/windows");
  await add("bundletool", "bundletool", false, () => { if (!s.bundletoolPath || !exists(s.bundletoolPath)) throw new Error("Optional. AAB files are still checked with the built-in reader and jarsigner."); return s.bundletoolPath; }, "Download the .jar from https://github.com/google/bundletool/releases and set its path below");
  await add("disk", "Free disk space", true, () => {
    fs.mkdirSync(s.workspaceDir, { recursive: true });
    const f = fs.statfsSync(s.workspaceDir), gb = (Number(f.bavail) * Number(f.bsize)) / 1e9;
    if (gb < 10) throw new Error(`${gb.toFixed(1)} GB free. At least 10 GB is recommended.`); return `${gb.toFixed(0)} GB free`;
  }, "Free up space, or move the workspace in Settings");
  return out;
}
