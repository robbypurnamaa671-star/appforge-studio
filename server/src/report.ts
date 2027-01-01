import fs from "node:fs";
import path from "node:path";
const h = (s: any) => String(s ?? "—").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
export function writeReport(dir: string, r: any) {
  fs.writeFileSync(path.join(dir, "build-report.json"), JSON.stringify(r, null, 2));
  const row = (k: string, v: any) => `<tr><th>${h(k)}</th><td>${h(v)}</td></tr>`;
  fs.writeFileSync(path.join(dir, "build-report.html"), `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${h(r.appName)} build ${r.buildId}</title>
<style>:root{color-scheme:light dark}body{font:15px/1.5 system-ui,sans-serif;max-width:52rem;margin:2.5rem auto;padding:0 1.25rem}h1{font-size:1.5rem;margin:0}h2{font-size:1.05rem;margin:2rem 0 .5rem}table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:.45rem .75rem .45rem 0;border-bottom:1px solid #8884;vertical-align:top;overflow-wrap:anywhere}th{width:13rem;font-weight:500}pre{white-space:pre-wrap;background:#8882;padding:1rem;border-radius:6px}.ok{color:#18794e}.bad{color:#cd2b31}@media(prefers-color-scheme:dark){.ok{color:#4cc38a}.bad{color:#ff6369}}</style>
<h1>${h(r.appName)}</h1><p>Build ${r.buildId}: <b class="${r.status === "failed" ? "bad" : "ok"}">${h(r.status)}</b></p>
<table>${row("Package", r.packageName)}${row("Version", `${r.versionName} (${r.versionCode})`)}${row("Framework", r.framework)}${row("Repository", r.repositoryUrl)}${row("Branch and commit", `${r.branch} ${r.commit}`)}${row("Built", r.buildDate)}${row("Duration", r.durationSeconds + " s")}${row("APK", r.apk)}${row("AAB", r.aab)}${row("Keystore", r.keystore ? `${r.keystore.name}, alias ${r.keystore.alias}` : null)}${row("Certificate SHA-256", r.keystore?.sha256)}${row("Screenshots", `${r.screenshots.count} (${r.screenshots.status})`)}</table>
${r.errors.length ? `<h2>Errors</h2><pre>${h(r.errors.join("\n"))}</pre>` : ""}${r.warnings.length ? `<h2>Warnings</h2><ul>${r.warnings.map((w: string) => `<li>${h(w)}</li>`).join("")}</ul>` : ""}
${r.validation.length ? `<h2>Checks</h2><table>${r.validation.map((v: any) => `<tr><th>${h(v.name)}</th><td><span class="${v.ok ? "ok" : "bad"}">${v.ok ? "Passed" : "Not passed"}</span> ${h(v.detail)}</td></tr>`).join("")}</table>` : ""}<p><small>${h(r.note)}</small></p></html>`);
}
