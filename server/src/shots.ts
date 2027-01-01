// Emulator control and screenshot scenarios. Every image is a framebuffer capture of the running app.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isWin, settings, UserError } from "./core.ts";
import { analyse, difference, type Shot } from "./images.ts";
import { baseEnv, run, runBinary } from "./proc.ts";
import { adbPath, avds, emulatorPath, jdks, sdk, systemImages } from "./tools.ts";
import { apkInfo } from "./validate.ts";

const sleep = (ms: number, s?: AbortSignal) => new Promise<void>((r, j) => { const t = setTimeout(r, ms); s?.addEventListener("abort", () => { clearTimeout(t); j(new UserError("Cancelled.", 499, "cancelled")); }, { once: true }); });
let lock: Promise<any> = Promise.resolve();
/** One emulator, so one capture at a time, whatever the build concurrency is. */
export function withDevice<T>(f: () => Promise<T>): Promise<T> { const p = lock.then(f, f); lock = p.catch(() => {}); return p; }

/** Started without pipes: the adb server outlives this call and would otherwise keep them open. */
const adbServer = () => new Promise<void>((r) => { const c = spawn(adbPath(), ["start-server"], { stdio: "ignore", windowsHide: true, env: baseEnv() }), t = setTimeout(r, 15_000); c.on("exit", () => { clearTimeout(t); r(); }); c.on("error", () => { clearTimeout(t); r(); }); });
export async function emulators() { await adbServer(); return (await run(adbPath(), ["devices"], { timeoutMs: 30_000 })).out.split("\n").map((l) => l.trim().split(/\s+/)).filter((x) => /^emulator-\d+$/.test(x[0] || "")).map(([serial, state]) => ({ serial, state })); }
export class Device {
  constructor(public serial: string, public signal?: AbortSignal) {}
  adb(a: string[], o: any = {}) { return run(adbPath(), ["-s", this.serial, ...a], { timeoutMs: 60_000, signal: this.signal, ...o }); }
  async sh(cmd: string, o: any = {}) { return (await this.adb(["shell", cmd], { allowFail: true, ...o })).out; }
  png() { return runBinary(adbPath(), ["-s", this.serial, "exec-out", "screencap", "-p"]); }
  async prepare() {
    const s = settings();
    await this.sh(`wm size ${s.screenWidth}x${s.screenHeight}`); await this.sh(`wm density ${s.screenDensity}`);
    for (const k of ["window_animation_scale", "transition_animation_scale", "animator_duration_scale"]) await this.sh(`settings put global ${k} 0`);
    await this.sh("settings put system accelerometer_rotation 0; settings put system user_rotation 0; settings put secure immersive_mode_confirmations confirmed; svc power stayon true; input keyevent 224; wm dismiss-keyguard");
    // Demo mode: fixed clock, full signal and battery, no notification icons.
    await this.sh("settings put global sysui_demo_allowed 1; for a in 'enter' 'clock -e hhmm 1200' 'battery -e level 100 -e plugged false' 'network -e wifi show -e level 4 -e mobile show -e datatype none -e level 4' 'notifications -e visible false'; do am broadcast -a com.android.systemui.demo -e command $a; done");
  }
  /** Package that currently has focus. */
  async front() { const o = await this.sh("dumpsys window"); return o.match(/mCurrentFocus=Window\{\S+ \S+ ([^\s/}]+)/)?.[1] ?? o.match(/mFocusedApp=.*? ([\w.]+)\//)?.[1] ?? null; }
  async crash(pkg: string) { const o = await this.sh("logcat -b crash -d -v brief"); if (!o.includes(pkg)) return null; return o.match(/(?:FATAL EXCEPTION[\s\S]*?Process: [^\n]*\n[^:]*:\s*)([^\n]+)/)?.[1] ?? "The app crashed."; }
  async nodes(): Promise<Node[]> { await this.sh("rm -f /sdcard/af.xml; uiautomator dump /sdcard/af.xml"); return parseNodes(await this.sh("cat /sdcard/af.xml")); }
  tap(x: number, y: number) { return this.sh(`input tap ${Math.round(x)} ${Math.round(y)}`); }
  async launch(pkg: string, activity?: string | null) { return activity ? this.sh(`am start -W -n '${pkg}/${activity.replace(/[^\w.$]/g, "")}'`) : this.sh(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`); }
  async install(apk: string, pkg: string, log: (s: string) => void) {
    let r = await this.adb(["install", "-r", "-d", "-g", apk], { allowFail: true, timeoutMs: 300_000 }); const t = r.out + r.err;
    if (/Success/.test(t)) return "installed or updated in place";
    if (/UPDATE_INCOMPATIBLE|signatures do not match/i.test(t)) { log("The emulator has this package signed with another key. Removing that copy."); await this.adb(["uninstall", pkg], { allowFail: true }); r = await this.adb(["install", "-g", apk], { allowFail: true, timeoutMs: 300_000 }); if (/Success/.test(r.out + r.err)) return "reinstalled (different signing key was present)"; }
    const code = (r.out + r.err).match(/INSTALL_\w+/)?.[0]; throw new UserError(code === "INSTALL_FAILED_NO_MATCHING_ABIS" ? "The app contains native code for phones only (ARM) and can't run on this emulator. Add x86_64 to its ABI filters, or capture on another device." : `Install failed: ${code || t.trim().split("\n").pop()}`);
  }
}
export interface Node { id: string; text: string; desc: string; cls: string; pkg: string; clickable: boolean; box: [number, number, number, number] }
const un = (s: string) => s.replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(+n)).replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&apos;/g, "'").replace(/&amp;/g, "&");
export function parseNodes(xml: string): Node[] {
  return [...xml.matchAll(/<node\b[^>]*>/g)].map((m) => { const a = (k: string) => un(m[0].match(new RegExp(`\\s${k}="([^"]*)"`))?.[1] ?? ""); const b = a("bounds").match(/-?\d+/g)?.map(Number) || [0, 0, 0, 0]; return { id: a("resource-id"), text: a("text"), desc: a("content-desc"), cls: a("class"), pkg: a("package"), clickable: a("clickable") === "true", box: b as any }; }).filter((n) => n.box[2] > n.box[0] && n.box[3] > n.box[1]);
}
/** id=, text=, desc=, class= or a bare word that is tried as id, then exact text/description, then partial. xy=50%,90% taps a position. */
export function resolveSelector(nodes: Node[], sel: string, w: number, h: number): [number, number] | null {
  const xy = sel.match(/^xy=\s*([\d.]+)(%?)\s*,\s*([\d.]+)(%?)$/); if (xy) return [xy[2] ? (+xy[1] / 100) * w : +xy[1], xy[4] ? (+xy[3] / 100) * h : +xy[3]];
  const k = sel.match(/^(id|text|desc|class)=(.*)$/s), v = (k ? k[2] : sel).trim(), l = v.toLowerCase(), low = (s: string) => s.trim().toLowerCase(), idOf = (n: Node) => n.id.split("/").pop()!.toLowerCase();
  const by: Record<string, ((n: Node) => boolean)[]> = { id: [(n) => n.id === v || idOf(n) === l], text: [(n) => low(n.text) === l, (n) => low(n.text).includes(l)], desc: [(n) => low(n.desc) === l, (n) => low(n.desc).includes(l)], class: [(n) => n.cls.endsWith(v)] };
  const words = l.replace(/[_-]+/g, " ").replace(/\b(button|btn|tab|menu|nav|item)\b/g, "").trim();
  const tests = k ? by[k[1]] : [by.id[0], by.text[0], by.desc[0], ...(words ? [(n: Node) => low(n.text) === words || low(n.desc) === words, (n: Node) => low(n.text).includes(words) || low(n.desc).includes(words)] : [])];
  for (const t of tests) { const c = nodes.filter(t).filter((n) => n.box[0] < w && n.box[1] < h && n.box[3] > 0); const n = c.find((x) => x.clickable) || c.sort((a, b) => area(a) - area(b))[0]; if (n) return mid(n); }
  return null;
}
const area = (n: Node) => (n.box[2] - n.box[0]) * (n.box[3] - n.box[1]), mid = (n: Node): [number, number] => [(n.box[0] + n.box[2]) / 2, (n.box[1] + n.box[3]) / 2];
const AVOID = /\b(log ?out|sign ?out|delete|remove|reset|clear|buy|purchase|pay|subscribe|upgrade|rate|share|exit|quit|close|call|email|privacy|terms|https?:|facebook|google|apple|hapus|keluar|beli|bayar|bagikan)\b/i;
/** Likely navigation targets: bottom bar first, then top tabs and menus, then large items. */
export function navTargets(nodes: Node[], w: number, h: number, pkg: string) {
  const seen = new Set<string>();
  return nodes.filter((n) => n.clickable && n.pkg === pkg && area(n) < w * h * 0.35 && area(n) > 900 && !AVOID.test(n.text + " " + n.desc + " " + n.id) && !/EditText|Switch|CheckBox|SeekBar/.test(n.cls)).map((n) => {
    const inside = nodes.filter((x) => x !== n && x.box[0] >= n.box[0] && x.box[1] >= n.box[1] && x.box[2] <= n.box[2] && x.box[3] <= n.box[3]).map((x) => x.text || x.desc).filter(Boolean);
    const label = (n.text || n.desc || inside[0] || n.id.split("/").pop() || "").trim().slice(0, 40), y = mid(n)[1] / h;
    return { at: mid(n), label, score: (y > 0.88 ? 100 : y < 0.16 ? 40 : 20) + (label ? 15 : 0) + (/setting|stat|report|dashboard|profile|history|calendar|home|list|menu|about|pengaturan|laporan|beranda/i.test(label) ? 25 : 0) };
  }).filter((t) => !AVOID.test(t.label) && !seen.has(t.at.map((v) => Math.round(v / 40)).join()) && seen.add(t.at.map((v) => Math.round(v / 40)).join())).sort((a, b) => b.score - a.score);
}

let starting: Promise<string> | null = null;
export async function ensureEmulator(log: (s: string) => void, signal?: AbortSignal): Promise<Device> {
  const s = settings(); let up = (await emulators()).find((e) => e.state === "device");
  if (!up) {
    starting ??= (async () => {
      const list = await avds(), avd = s.avd || list[0]; if (!avd) throw new UserError("No emulator device exists yet. Create one on the System Check page.");
      if (!list.includes(avd)) throw new UserError(`Emulator device "${avd}" doesn't exist. Choose another in Settings.`);
      log(`Starting emulator ${avd}`);
      let note = ""; const c = spawn(emulatorPath(), ["-avd", avd, "-no-boot-anim", "-no-audio", "-no-snapshot-save", "-gpu", "auto", ...(s.headlessEmulator ? ["-no-window"] : [])], { env: baseEnv({ ANDROID_HOME: sdk(), ANDROID_SDK_ROOT: sdk() }), windowsHide: true, detached: !isWin, stdio: ["ignore", "pipe", "pipe"] });
      let dead = false; const eat = (d: Buffer) => { note = (note + d).slice(-3000); }; c.stdout.on("data", eat); c.stderr.on("data", eat); c.on("exit", () => (dead = true)); c.on("error", (e) => { dead = true; note = e.message; }); c.unref();
      const end = Date.now() + s.bootTimeoutSec * 1000;
      while (Date.now() < end) { await sleep(2000); if (dead) throw new UserError("The emulator stopped during start-up. " + (/hypervisor|HAXM|WHPX|acceleration|KVM/i.test(note) ? "Turn on \"Windows Hypervisor Platform\" in Windows Features and virtualization in the BIOS." : note.trim().split("\n").slice(-3).join(" "))); const e = (await emulators())[0]; if (e?.state === "device" && (await new Device(e.serial).sh("getprop sys.boot_completed")).trim() === "1") return e.serial; }
      throw new UserError(`The emulator did not finish starting within ${s.bootTimeoutSec} seconds.`);
    })().finally(() => (starting = null));
    up = { serial: await starting, state: "device" }; await sleep(4000, signal);
  }
  const d = new Device(up.serial, signal), end = Date.now() + s.bootTimeoutSec * 1000;
  while ((await d.sh("getprop sys.boot_completed")).trim() !== "1") { if (Date.now() > end) throw new UserError("The emulator is running but Android has not finished starting."); await sleep(2000, signal); }
  return d;
}
export async function createAvd() {
  const imgs = systemImages(); if (!imgs.length) throw new UserError("Install a system image first: sdkmanager \"system-images;android-35;google_apis;x86_64\"");
  const img = imgs.find((i) => /android-35;google_apis;x86_64/.test(i)) || imgs.find((i) => /google_apis;x86_64/.test(i)) || imgs[0], base = path.join(sdk(), "cmdline-tools"), v = fs.existsSync(base) ? fs.readdirSync(base).sort().reverse().map((x) => path.join(base, x, "bin", isWin ? "avdmanager.bat" : "avdmanager")).find((p) => fs.existsSync(p)) : null;
  if (!v) throw new UserError("Install the SDK command-line tools first.");
  if ((await avds()).includes("AppForge")) throw new UserError("A device named AppForge already exists.");
  await run(v, ["create", "avd", "-n", "AppForge", "-k", img, "-d", "pixel"], { input: "no\n", env: { JAVA_HOME: jdks().find((j) => j.version >= 17)?.home, ANDROID_HOME: sdk() } }); return "AppForge";
}

export interface Step { name?: string; action: string; selector?: string; text?: string; direction?: string; url?: string; waitSeconds?: number; capture?: boolean }
export function checkScenario(s: any) {
  if (!s || typeof s !== "object") throw new UserError("The scenario must be a JSON object."); const steps = s.steps ?? s.screenshots ?? []; if (!Array.isArray(steps) || steps.length > 40) throw new UserError("\"steps\" must be a list of at most 40 steps.");
  const out = steps.map((x: any, i: number) => {
    const bad = (m: string) => { throw new UserError(`Scenario step ${i + 1}: ${m}`); };
    if (!["launch", "navigate", "tap", "back", "swipe", "type", "wait", "deeplink"].includes(x?.action)) bad("action must be launch, navigate, tap, back, swipe, type, wait or deeplink.");
    if (["navigate", "tap"].includes(x.action) && !(typeof x.selector === "string" && x.selector.trim())) bad("needs a selector.");
    if (x.action === "type" && !/^[\w .,@:+-]{1,200}$/.test(x.text || "")) bad("text may contain letters, digits, spaces and . , @ : + - _");
    if (x.action === "deeplink" && !/^[a-z][a-z0-9+.-]*:\/\/[\w./?=&%#~:+-]*$/i.test(x.url || "")) bad("needs a valid url.");
    if (x.action === "swipe" && !["up", "down", "left", "right"].includes(x.direction ?? "up")) bad("direction must be up, down, left or right.");
    if (x.waitSeconds !== undefined && !(typeof x.waitSeconds === "number" && x.waitSeconds >= 0 && x.waitSeconds <= 120)) bad("waitSeconds must be 0 to 120.");
    return { name: String(x.name || "").slice(0, 60), action: x.action, selector: x.selector, text: x.text, direction: x.direction, url: x.url, waitSeconds: x.waitSeconds, capture: x.capture };
  });
  const n = (v: any, d: number) => { const k = v ?? d; if (!Number.isInteger(k) || k < 4 || k > 12) throw new UserError("minimum and maximum must be 4 to 12."); return k; };
  const minimum = n(s.minimum, 4); return { auto: s.auto !== false, minimum, maximum: Math.max(minimum, n(s.maximum, Math.max(6, minimum))), steps: out as Step[] };
}
export async function act(d: Device, s: Step, pkg: string, w: number, h: number, activity?: string | null) {
  switch (s.action) {
    case "launch": await d.sh(`am force-stop ${pkg}`); await d.launch(pkg, activity); break;
    case "navigate": case "tap": { let at = resolveSelector(s.selector!.startsWith("xy=") ? [] : await d.nodes(), s.selector!, w, h); if (!at) { await sleep(1500); at = resolveSelector(await d.nodes(), s.selector!, w, h); } if (!at) throw new UserError(`nothing on screen matches "${s.selector}"`); await d.tap(...at); break; }
    case "back": await d.sh("input keyevent 4"); break;
    case "swipe": { const [x, y] = [w / 2, h / 2], k = ({ up: [x, h * 0.75, x, h * 0.25], down: [x, h * 0.25, x, h * 0.75], left: [w * 0.85, y, w * 0.15, y], right: [w * 0.15, y, w * 0.85, y] } as any)[s.direction || "up"]; await d.sh(`input swipe ${k.map(Math.round).join(" ")} 350`); break; }
    case "type": await d.sh(`input text '${s.text!.replace(/ /g, "%s")}'`); break;
    case "deeplink": await d.sh(`am start -W -a android.intent.action.VIEW -d '${s.url}' ${pkg}`); break;
  }
}
export async function captureScenario(o: { apk: string; pkg: string; out: string; scenario: any; log: (s: string) => void; signal?: AbortSignal }) {
  const sc = checkScenario(o.scenario || {}), files: string[] = [], failures: string[] = [], kept: Shot[] = [], s = settings(), w = s.screenWidth, h = s.screenHeight, info = await apkInfo(o.apk);
  return withDevice(async () => {
    const d = await ensureEmulator(o.log, o.signal); await d.prepare(); o.log("Installing on " + d.serial);
    const install = await d.install(o.apk, o.pkg, o.log); await d.sh("logcat -b crash -c"); fs.mkdirSync(o.out, { recursive: true });
    const alive = async () => { const c = await d.crash(o.pkg); if (c) throw new UserError(`The app crashed: ${c}`, 500, "crash"); };
    /** Wait until two frames in a row match and the screen isn't blank. */
    const settle = async (min = 1): Promise<[Buffer, Shot]> => {
      await sleep(min * 1000, o.signal); let prev: Shot | null = null, last: [Buffer, Shot] | null = null;
      for (let i = 0; i < 14; i++) { const b = await d.png(), a = await analyse(b); last = [b, a]; if (prev && difference(prev, a) < 0.01 && a.spread > 4) return last; prev = a; await sleep(700, o.signal); await alive(); }
      return last!;
    };
    const snap = async (name: string, min = 1): Promise<"saved" | "duplicate" | "blank" | "outside"> => {
      const [b, a] = await settle(min); await alive(); const f = await d.front(); if (f && f !== o.pkg) return "outside";
      if (a.w !== w || a.h !== h) throw new UserError(`The emulator returned ${a.w} × ${a.h} instead of ${w} × ${h}.`);
      if (a.spread <= 4) return "blank"; if (kept.some((k) => difference(k, a) < 0.03)) return "duplicate";
      const n = `screenshot-${String(files.length + 1).padStart(2, "0")}.png`; fs.writeFileSync(path.join(o.out, n), b); files.push(n); kept.push(a); o.log(`Captured ${n}: ${name}`); return "saved";
    };
    const why = { duplicate: "looks the same as an earlier screenshot, so it was not saved", blank: "the screen stayed blank or loading", outside: "the app was left (another app or a system dialog is in front)" };
    const steps: Step[] = sc.steps[0]?.action === "launch" ? sc.steps : [{ name: "Home", action: "launch", waitSeconds: 4 }, ...sc.steps];
    try {
      for (const st of steps) {
        const label = st.name || st.selector || st.action;
        try { await act(d, st, o.pkg, w, h, info.activity); if (st.capture === false || st.action === "wait") { await sleep((st.waitSeconds ?? 1) * 1000, o.signal); continue; } const r = await snap(label, st.waitSeconds ?? 1.5); if (r !== "saved") failures.push(`"${label}": ${why[r]}.`); }
        catch (e: any) { if (e.code === "crash" || e.code === "cancelled") throw e; failures.push(`"${label}": ${e.message}.`); }
      }
      if (sc.auto && files.length < sc.minimum) await explore();
    } catch (e: any) { if (e.code === "cancelled") throw e; failures.push(e.message); }
    return { files, failures, minimum: sc.minimum, install };

    async function explore() {
      o.log("Looking for more screens"); const tried = new Set<string>(), home = async () => { await act(d, { action: "launch" }, o.pkg, w, h, info.activity); await settle(2.5); };
      await home(); const end = Date.now() + 5 * 60_000; let misses = 0;
      // Breadth first: everything reachable from the start screen, then one level deeper.
      const paths: { at: [number, number]; label: string }[][] = navTargets(await d.nodes(), w, h, o.pkg).slice(0, 12).map((t) => [t]);
      while (paths.length && files.length < sc.minimum && Date.now() < end && misses < 15) {
        const p = paths.shift()!, key = p.map((t) => t.label + t.at.map(Math.round)).join(">"); if (tried.has(key)) continue; tried.add(key);
        if (p.length > 1 || (await d.front()) !== o.pkg) await home();
        for (const t of p.slice(0, -1)) { await d.tap(...t.at); await settle(1); }
        const t = p[p.length - 1]; await d.tap(...t.at); const r = await snap(p.map((x) => x.label || "unnamed").join(" › "), 1.2);
        if (r === "saved") { misses = 0; if (p.length < 2) paths.push(...navTargets(await d.nodes(), w, h, o.pkg).slice(0, 5).map((n) => [...p, n])); } else misses++;
        if (r === "outside") await home(); else if (p.length === 1 && t.at[1] < h * 0.88) { await d.sh("input keyevent 4"); await sleep(500, o.signal); if ((await d.front()) !== o.pkg) await home(); }
      }
      if (files.length < sc.minimum) failures.push(`Automatic navigation found ${files.length} different screen(s). Screens behind a login or drawn as one canvas can't be found this way.`);
    }
  });
}
