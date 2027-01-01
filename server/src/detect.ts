// Works out what kind of project a repository holds, from its files only. Nothing is executed here.
import fs from "node:fs";
import path from "node:path";
import { exists, read } from "./core.ts";

export type Framework = "capacitor" | "flutter" | "react-native" | "native-kotlin" | "native-java" | "unsupported";
export interface Detection {
  framework: Framework; label: string; subdir: string; androidDir: string | null; module: string | null;
  applicationId: string | null; namespace: string | null; versionName: string | null; versionCode: number | null; minSdk: number | null; targetSdk: number | null;
  appName: string | null; flavors: string[]; packageManager: string | null; gradle: string | null; javaMin: number; usesFirebase: boolean;
  installScripts: string[]; reason?: string; warnings: string[]; tree: string[]; candidates: { subdir: string; label: string }[];
}
const SKIP = new Set(["node_modules", ".git", "build", "dist", "Pods", ".gradle", "ios", "test", "tests", "examples", "example"]);
const json = (p: string) => { try { return JSON.parse(read(p)); } catch { return null; } };
export const firstExisting = (d: string, ...n: string[]) => n.map((x) => path.join(d, x)).find(exists) || null;
export const gradleFile = (d: string) => firstExisting(d, "build.gradle.kts", "build.gradle");
export const settingsFile = (d: string) => firstExisting(d, "settings.gradle.kts", "settings.gradle");
export const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'])\/\/.*$/gm, "$1");

export function tree(root: string, depth = 2) {
  const out: string[] = [];
  const walk = (d: string, n: number) => {
    let e: fs.Dirent[] = []; try { e = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    e.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const x of e) {
      if (x.name === ".git" || out.length > 80) continue;
      out.push("  ".repeat(depth - n) + x.name + (x.isDirectory() ? "/" : ""));
      if (x.isDirectory() && n > 1 && !SKIP.has(x.name)) walk(path.join(d, x.name), n - 1);
    }
  };
  walk(root, depth); return out;
}
export function gradleModules(androidDir: string): string[] {
  const s = stripComments(read(settingsFile(androidDir) || ""));
  const names = [...s.matchAll(/include\s*\(?([^)\n]*(?:,\s*\n[^)\n]*)*)/g)].flatMap((m) => [...m[1].matchAll(/["'](:?[\w:.-]+)["']/g)].map((x) => x[1].replace(/^:/, "")));
  const mods = [...new Set(["app", ...names])].filter((m) => gradleFile(path.join(androidDir, ...m.split(":"))));
  const cat = read(path.join(androidDir, "gradle", "libs.versions.toml"));
  const alias = cat.match(/^\s*([\w-]+)\s*=\s*\{?.*com\.android\.application/m)?.[1]?.replace(/[-_]/g, ".");
  const isApp = (m: string) => {
    const t = stripComments(read(gradleFile(path.join(androidDir, ...m.split(":")))!));
    if (/com\.android\.application["')\s]*\)?\s*(?:version\s+\S+\s+)?apply\s+false/.test(t)) return false;
    return /com\.android\.application/.test(t) || (!!alias && t.includes(`plugins.${alias}`)) || /androidApplication|android\.application/.test(t);
  };
  return mods.filter(isApp);
}
const lit = (t: string, k: string) => t.match(new RegExp(`\\b${k}\\b\\s*(?:=|\\()?\\s*["']([^"'$]+)["']`))?.[1] ?? null;
const num = (t: string, k: string) => { const m = t.match(new RegExp(`\\b${k}\\b\\s*(?:=|\\()?\\s*(\\d+)`)); return m ? +m[1] : null; };
/** Body of `name { ... }` with balanced braces. */
export function block(t: string, name: string): string | null {
  const m = new RegExp(`\\b${name}\\s*\\{`).exec(t); if (!m) return null;
  let i = m.index + m[0].length, n = 1; const s = i;
  for (; i < t.length && n; i++) n += t[i] === "{" ? 1 : t[i] === "}" ? -1 : 0;
  return t.slice(s, i - 1);
}
export const manifestPath = (androidDir: string, mod: string) => path.join(androidDir, ...mod.split(":"), "src", "main", "AndroidManifest.xml");
export const readXml = (p: string) => read(p).replace(/<!--[\s\S]*?-->/g, "");
export const wrapperVersion = (d: string) => read(path.join(d, "gradle/wrapper/gradle-wrapper.properties")).match(/gradle-(\d+\.\d+(?:\.\d+)?)/)?.[1] ?? null;

function describe(dir: string): { framework: Framework; label: string; androidDir: string | null; reason?: string } | null {
  const pkg = json(path.join(dir, "package.json")), deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  const and = path.join(dir, "android"), hasAnd = !!settingsFile(and);
  const cap = firstExisting(dir, "capacitor.config.ts", "capacitor.config.json", "capacitor.config.js");
  if (exists(path.join(dir, "pubspec.yaml")) && /flutter:/.test(read(path.join(dir, "pubspec.yaml"))))
    return hasAnd ? { framework: "flutter", label: "Flutter", androidDir: and } : { framework: "unsupported", label: "Flutter", androidDir: null, reason: "This Flutter project has no android/ folder. Run \"flutter create --platforms=android .\" in the repository and commit the result." };
  if (cap || deps["@capacitor/core"]) {
    const base = deps["@ionic/react"] || deps["@ionic/angular"] || deps["@ionic/vue"] ? "Ionic + Capacitor" : deps.next ? "Next.js + Capacitor" : deps.vite ? "Vite + Capacitor" : deps.react ? "React + Capacitor" : "Capacitor";
    if (!pkg) return { framework: "unsupported", label: base, androidDir: null, reason: "A Capacitor config was found but there is no package.json next to it." };
    if (!cap) return { framework: "unsupported", label: base, androidDir: null, reason: "Capacitor is a dependency but there is no capacitor.config file. Run \"npx cap init\" and commit it." };
    if (deps.next) {
      const nc = firstExisting(dir, "next.config.js", "next.config.mjs", "next.config.ts");
      const v = +(String(deps.next).match(/\d+/)?.[0] || 0);
      if (!/output\s*:\s*["'`]export["'`]/.test(stripComments(read(nc || ""))) && !(v < 14 && /next export/.test(JSON.stringify(pkg.scripts || {}))))
        return { framework: "unsupported", label: base, androidDir: null, reason: "Next.js needs a static export for Capacitor. Add output: \"export\" to next.config and make sure the app doesn't depend on server routes." };
    }
    if (!hasAnd && !deps["@capacitor/android"]) return { framework: "unsupported", label: base, androidDir: null, reason: "There is no android/ folder and @capacitor/android is not installed. Run \"npm i @capacitor/android\" and commit it." };
    return { framework: "capacitor", label: base, androidDir: hasAnd ? and : null };
  }
  if (deps["react-native"]) {
    if (hasAnd) return { framework: "react-native", label: "React Native", androidDir: and };
    return { framework: "unsupported", label: deps.expo ? "Expo (managed)" : "React Native", androidDir: null, reason: deps.expo ? "Managed Expo projects have no android/ folder. Run \"npx expo prebuild -p android\" and commit the result." : "This React Native project has no android/ folder." };
  }
  if (settingsFile(dir) && gradleModules(dir).length) return { framework: "native-kotlin", label: "Native Android", androidDir: dir };
  if (pkg && (deps.react || deps.vue || deps.next || deps.svelte || deps["@angular/core"])) return { framework: "unsupported", label: deps.next ? "Next.js website" : "Web app", androidDir: null, reason: "This is a web app with no Android wrapper. Add Capacitor (npm i @capacitor/core @capacitor/cli @capacitor/android, then npx cap init) and commit it." };
  return null;
}
export function resolveString(androidDir: string, mod: string, v: string | null): string | null {
  if (!v) return null;
  const m = v.match(/^@string\/(\w+)$/); if (!m) return v;
  const d = path.join(androidDir, ...mod.split(":"), "src/main/res/values");
  for (const f of exists(d) ? fs.readdirSync(d) : []) { const x = read(path.join(d, f)).match(new RegExp(`<string\\s+[^>]*name="${m[1]}"[^>]*>([\\s\\S]*?)</string>`)); if (x) return x[1].replace(/\\'/g, "'").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/^"|"$/g, ""); }
  return null;
}
export function detect(root: string, subdir?: string): Detection {
  const found: { subdir: string; d: NonNullable<ReturnType<typeof describe>> }[] = [];
  const walk = (dir: string, depth: number) => {
    const d = describe(dir);
    if (d) found.push({ subdir: path.relative(root, dir).split(path.sep).join("/"), d });
    if (depth === 0 || (d && d.framework !== "unsupported")) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory() && !SKIP.has(e.name) && !e.name.startsWith(".")) walk(path.join(dir, e.name), depth - 1);
  };
  walk(root, 3);
  const rank: Framework[] = ["capacitor", "flutter", "react-native", "native-kotlin", "native-java", "unsupported"];
  found.sort((a, b) => Number(a.d.framework === "unsupported") - Number(b.d.framework === "unsupported") || a.subdir.split("/").length - b.subdir.split("/").length || rank.indexOf(a.d.framework) - rank.indexOf(b.d.framework));
  const pick = (subdir !== undefined && found.find((f) => f.subdir === subdir)) || found[0];
  const base: Detection = {
    framework: "unsupported", label: "Unknown", subdir: "", androidDir: null, module: null, applicationId: null, namespace: null, versionName: null, versionCode: null, minSdk: null, targetSdk: null,
    appName: null, flavors: [], packageManager: null, gradle: null, javaMin: 11, usesFirebase: false, installScripts: [], warnings: [], tree: tree(root),
    candidates: found.filter((f) => f.d.framework !== "unsupported").map((f) => ({ subdir: f.subdir, label: f.d.label })),
  };
  if (!pick) return { ...base, reason: "No Capacitor, Flutter, React Native or native Android project was found in this repository." };
  const dir = path.join(root, pick.subdir), out: Detection = { ...base, ...pick.d, subdir: pick.subdir, androidDir: pick.d.androidDir && path.relative(root, pick.d.androidDir).split(path.sep).join("/") };
  if (out.framework === "unsupported") return out;
  const pkg = json(path.join(dir, "package.json"));
  if (pkg && out.framework !== "native-kotlin") {
    out.packageManager = exists(path.join(dir, "pnpm-lock.yaml")) ? "pnpm" : exists(path.join(dir, "yarn.lock")) ? "yarn" : "npm";
    out.installScripts = ["preinstall", "install", "postinstall", "prepare"].filter((k) => pkg.scripts?.[k]).map((k) => `${k}: ${pkg.scripts[k]}`);
  }
  const cap = out.framework === "capacitor" ? read(firstExisting(dir, "capacitor.config.ts", "capacitor.config.json", "capacitor.config.js")!) : "";
  if (cap) {
    out.applicationId = cap.match(/["']?appId["']?\s*:\s*["'`]([^"'`]+)/)?.[1] ?? null; out.appName = cap.match(/["']?appName["']?\s*:\s*["'`]([^"'`]+)/)?.[1] ?? null;
    if (!pick.d.androidDir) { out.warnings.push("No android/ folder in the repository. It is created with \"cap add android\" in each build's working copy."); out.versionName = "1.0"; out.versionCode = 1; out.module = "app"; out.javaMin = 17; return out; }
  }
  const and = pick.d.androidDir!, mods = gradleModules(and);
  if (!mods.length) return { ...out, framework: "unsupported", reason: "An Android folder exists, but none of its Gradle modules applies the com.android.application plugin." };
  out.module = mods.includes("app") ? "app" : mods[0];
  if (mods.length > 1) out.warnings.push(`Several app modules found (${mods.join(", ")}). Using "${out.module}".`);
  const t = stripComments(read(gradleFile(path.join(and, ...out.module.split(":")))!)), dc = block(t, "defaultConfig") || t, mf = readXml(manifestPath(and, out.module));
  out.namespace = lit(t, "namespace") || mf.match(/<manifest[^>]*\bpackage="([^"]+)"/)?.[1] || null;
  out.applicationId = lit(dc, "applicationId") || out.applicationId || out.namespace;
  out.versionName = lit(dc, "versionName"); out.versionCode = num(dc, "versionCode");
  out.minSdk = num(dc, "minSdk(?:Version)?"); out.targetSdk = num(dc, "targetSdk(?:Version)?");
  const vars = stripComments(read(path.join(and, "variables.gradle")) + read(gradleFile(and) || ""));
  out.minSdk ??= num(vars, "minSdkVersion"); out.targetSdk ??= num(vars, "targetSdkVersion");
  if (out.framework === "flutter") { const v = read(path.join(dir, "pubspec.yaml")).match(/^version:\s*([^\s+#]+)(?:\+(\d+))?/m); if (v) { out.versionName ??= v[1]; out.versionCode ??= v[2] ? +v[2] : 1; } }
  out.appName = resolveString(and, out.module, mf.match(/<application[^>]*?\bandroid:label="([^"]+)"/)?.[1] ?? null) || out.appName;
  const fl = block(t, "productFlavors");
  if (fl) { let depth = 0; const names: string[] = []; for (const m of fl.matchAll(/(?:(?:create|register)\s*\(\s*["'](\w+)["']\s*\)|\b(\w+))?\s*(\{)|\}/g)) { if (m[3]) { if (depth === 0 && (m[1] || m[2])) names.push(m[1] || m[2]); depth++; } else depth--; } out.flavors = names; }
  if (out.flavors.length) out.warnings.push(`Product flavors found: ${out.flavors.join(", ")}. Check the build variant under Advanced.`);
  out.gradle = wrapperVersion(and);
  if (!out.gradle) out.warnings.push("No Gradle wrapper version found. The build will stop unless gradle/wrapper is committed.");
  else if (!exists(path.join(and, "gradle/wrapper/gradle-wrapper.jar")) && out.framework !== "flutter") out.warnings.push("gradle-wrapper.jar is missing from the repository (often caused by *.jar in .gitignore). Commit it before building.");
  const agp = (read(gradleFile(and) || "") + read(settingsFile(and) || "") + read(path.join(and, "gradle/libs.versions.toml"))).match(/(?:com\.android\.tools\.build:gradle:|com\.android\.application["')\s]+version\s*\(?["']|(?:agp|androidGradlePlugin|android-gradle-plugin|gradle)\s*=\s*["'])(\d+)\./i);
  const compat = Math.max(0, ...[...(t + read(path.join(and, "capacitor.settings.gradle"))).matchAll(/(?:JavaVersion\.VERSION_|jvmToolchain\(|JvmTarget\.JVM_)(\d+)/g)].map((m) => +m[1]));
  const capV = +(String(pkg?.dependencies?.["@capacitor/core"] ?? pkg?.dependencies?.["@capacitor/android"] ?? "").match(/\d+/)?.[0] || 0);
  out.javaMin = Math.max((agp && +agp[1] >= 8) || +(out.gradle?.split(".")[0] || 0) >= 8 ? 17 : 11, compat, out.framework === "capacitor" && capV >= 7 ? 21 : 0);
  out.usesFirebase = exists(path.join(and, ...out.module.split(":"), "google-services.json"));
  if (out.usesFirebase) out.warnings.push("Uses Firebase (google-services.json). A new package name must be registered in Firebase, and its google-services.json uploaded here.");
  if (/com\.google\.android\.geo\.API_KEY/.test(mf)) out.warnings.push("Uses a Google Maps key. If the key is restricted by package name, allow the new one in Google Cloud.");
  if (out.framework === "native-kotlin") {
    const src = path.join(and, ...out.module.split(":"), "src/main"); let kt = false, jv = false;
    const w = (d: string) => { if (exists(d)) for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? w(path.join(d, e.name)) : (kt ||= e.name.endsWith(".kt"), jv ||= e.name.endsWith(".java")); };
    w(path.join(src, "java")); w(path.join(src, "kotlin")); if (jv && !kt) out.framework = "native-java"; out.label = `Native Android ${jv && !kt ? "Java" : "Kotlin"}`;
  }
  return out;
}
