// Checks the finished files themselves, not the build tool's exit code.
import fs from "node:fs";
import path from "node:path";
import { exists, settings } from "./core.ts";
import { run } from "./proc.ts";
import { buildTools, jbin, type Jdk } from "./tools.ts";
import { eachEntry } from "./zip.ts";

export interface Item { name: string; ok: boolean; detail: string; level: "error" | "warning" }

// --- minimal protobuf reader for the bundle manifest (aapt.pb.XmlNode) ---
function* fields(b: Buffer): Generator<[number, number, any]> {
  let i = 0; const v = () => { let r = 0, m = 1, x; do { x = b[i++]; if (x === undefined) throw new Error("truncated"); r += (x & 127) * m; m *= 128; } while (x & 128); return r; };
  while (i < b.length) { const t = v(), n = Math.floor(t / 8), w = t & 7; if (w === 0) yield [n, w, v()]; else if (w === 2) { const l = v(); yield [n, w, b.subarray(i, i + l)]; i += l; } else if (w === 5) { yield [n, w, b.readInt32LE(i)]; i += 4; } else if (w === 1) { yield [n, w, null]; i += 8; } else throw new Error("bad wire type"); }
}
export function bundleManifest(b: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [n, , el] of fields(b)) if (n === 1) for (const [m, w, at] of fields(el)) if (m === 4 && w === 2) {
    let name = "", val = ""; for (const [k, , x] of fields(at)) { if (k === 2) name = x.toString(); if (k === 3) val = x.toString(); if (k === 6 && !val) val = compiledInt(x); }
    out[name] = val;
  }
  return out;
}
/** aapt.pb.Item → Primitive; the first varint inside is the int value. */
function compiledInt(b: Buffer): string { for (const [n, w, x] of fields(b)) { if (n === 7 && w === 2) for (const [, w2, y] of fields(x)) if (w2 === 0) return String(y); } return ""; }

const norm = (s?: string | null) => (s || "").replace(/:/g, "").toLowerCase();
export interface Expect { pkg: string; versionName: string; versionCode: number; appName: string; sha256: string }
export async function apkInfo(apk: string) {
  const o = (await run(buildTools().aapt2, ["dump", "badging", apk])).out, g = (r: RegExp) => o.match(r)?.[1] ?? null;
  return { pkg: g(/package: name='([^']+)'/), versionCode: g(/versionCode='(\d+)'/), versionName: g(/versionName='([^']*)'/), label: g(/application-label:'(.*)'/)?.replace(/\\(["'\\])/g, "$1") ?? null, activity: g(/launchable-activity: name='([^']+)'/), minSdk: g(/(?:sdkVersion|minSdkVersion):'(\d+)'/), targetSdk: g(/targetSdkVersion:'(\d+)'/), debuggable: /application-debuggable/.test(o) };
}
export async function apkSigner(jdk: Jdk, apk: string) {
  const r = await run(jbin(jdk, "java"), ["-jar", buildTools().apksigner, "verify", "--verbose", "--print-certs", apk], { allowFail: true });
  return { ok: r.code === 0 && /^Verifies/m.test(r.out), sha256: r.out.match(/certificate SHA-256 digest: ([0-9a-f]+)/)?.[1] ?? null, schemes: [...r.out.matchAll(/using (v[\d.]+) scheme.*?: true/g)].map((m) => m[1]), text: (r.err || r.out).trim().split("\n")[0] };
}
export async function validateApk(jdk: Jdk, apk: string, e: Expect): Promise<Item[]> {
  const out: Item[] = [], add = (name: string, ok: boolean, detail: string, level: Item["level"] = "error") => out.push({ name, ok, detail, level });
  if (!exists(apk) || fs.statSync(apk).size < 1000) { add("APK exists", false, "File is missing or empty"); return out; }
  add("APK exists", true, (fs.statSync(apk).size / 1e6).toFixed(2) + " MB");
  try { const n = await eachEntry(apk, () => false, () => {}); add("APK structure", n.includes("AndroidManifest.xml") && n.some((x) => /^classes\d*\.dex$/.test(x)), `${n.length} entries read without errors`); } catch (x: any) { add("APK structure", false, x.message); return out; }
  const i = await apkInfo(apk);
  add("APK package name", i.pkg === e.pkg, `${i.pkg}`); add("APK version name", i.versionName === e.versionName, `${i.versionName}`); add("APK version code", i.versionCode === String(e.versionCode), `${i.versionCode}`);
  add("APK app name", i.label === e.appName, `${i.label}`, "warning"); add("APK is a release build", !i.debuggable, i.debuggable ? "Marked debuggable; Google Play rejects this" : `min SDK ${i.minSdk}, target SDK ${i.targetSdk}`);
  const s = await apkSigner(jdk, apk);
  add("APK signature", s.ok, s.ok ? `Verified (${s.schemes.join(", ")})` : s.text); add("APK signing key", norm(s.sha256) === norm(e.sha256), s.sha256 ? "SHA-256 " + s.sha256.slice(0, 16) + "…" : "No certificate");
  return out;
}
export async function validateAab(jdk: Jdk, aab: string, e: Expect): Promise<Item[]> {
  const out: Item[] = [], add = (name: string, ok: boolean, detail: string, level: Item["level"] = "error") => out.push({ name, ok, detail, level });
  if (!exists(aab) || fs.statSync(aab).size < 1000) { add("AAB exists", false, "File is missing or empty"); return out; }
  add("AAB exists", true, (fs.statSync(aab).size / 1e6).toFixed(2) + " MB");
  let mf: Record<string, string> = {};
  try {
    const n = await eachEntry(aab, (x) => x === "base/manifest/AndroidManifest.xml", (_n, b) => { mf = bundleManifest(b); });
    add("AAB structure", n.includes("BundleConfig.pb") && n.includes("base/manifest/AndroidManifest.xml") && n.some((x) => /^base\/dex\/classes\d*\.dex$/.test(x)), `${n.length} entries read without errors`);
  } catch (x: any) { add("AAB structure", false, x.message); return out; }
  add("AAB package name", mf.package === e.pkg, `${mf.package}`); add("AAB version name", mf.versionName === e.versionName, `${mf.versionName}`); add("AAB version code", mf.versionCode === String(e.versionCode), `${mf.versionCode}`);
  const j = await run(jbin(jdk, "jarsigner"), ["-J-Duser.language=en", "-verify", aab], { allowFail: true });
  add("AAB signature", j.code === 0 && /jar verified/.test(j.out), j.out.trim().split("\n")[0] || "Not verified");
  const c = await run(jbin(jdk, "keytool"), ["-J-Duser.language=en", "-printcert", "-jarfile", aab], { allowFail: true }), fps = [...new Set([...c.out.matchAll(/SHA256: ([0-9A-F:]+)/g)].map((m) => norm(m[1])))], signers = (c.out.match(/^Signer #\d+/gm) || []).length;
  add("AAB signing key", fps.includes(norm(e.sha256)) && signers === 1, signers === 1 ? "SHA-256 " + (fps[0] || "").slice(0, 16) + "…" : `${signers} signers`);
  const bt = settings().bundletoolPath;
  if (bt && exists(bt)) { const r = await run(jbin(jdk, "java"), ["-jar", bt, "validate", "--bundle=" + aab], { allowFail: true }); add("bundletool validate", r.code === 0, r.code === 0 ? "Passed" : (r.err || r.out).trim().split("\n")[0]); }
  return out;
}
export const relative = (root: string, f: string) => path.relative(root, f).split(path.sep).join("/");
