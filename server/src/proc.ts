// The only place that starts processes. Always argument arrays, never a shell string.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import readline from "node:readline";
import { isWin, UserError } from "./core.ts";
import { redact } from "./secrets.ts";

export interface RunOpts {
  cwd?: string; env?: Record<string, string | undefined>; log?: (l: string) => void; timeoutMs?: number;
  signal?: AbortSignal; input?: string; ok?: number[]; quiet?: boolean; allowFail?: boolean; label?: string;
}
export interface RunResult { code: number; out: string; err: string }

/** Repository code gets a small, known environment: no tokens, no passwords from the parent shell. */
const KEEP = /^(path|pathext|systemroot|systemdrive|windir|comspec|temp|tmp|tmpdir|home|homedrive|homepath|userprofile|appdata|localappdata|programdata|programfiles.*|commonprogram.*|number_of_processors|processor_.*|os|username|user|lang|lc_.*|https?_proxy|no_proxy|npm_config_cafile|node_extra_ca_certs|ssl_cert_file|gradle_user_home|java_tool_options|git_config_global|git_ssl.*|display|xdg_.*|pub_cache|pub_hosted_url|android_user_home|android_avd_home|xauthority)$/i;
export function baseEnv(extra: Record<string, string | undefined> = {}) {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && KEEP.test(k)) e[k] = v;
  for (const [k, v] of Object.entries(extra)) {
    if (k === "PATH+") { const p = Object.keys(e).find((x) => x.toLowerCase() === "path") || "PATH"; e[p] = v + (isWin ? ";" : ":") + (e[p] || ""); }
    else if (v !== undefined) e[k] = v;
  }
  return e;
}
export function killTree(c: ChildProcess) {
  if (!c.pid || c.exitCode !== null) return;
  if (isWin) spawnSync("taskkill", ["/PID", String(c.pid), "/T", "/F"], { windowsHide: true });
  else { try { process.kill(-c.pid, "SIGKILL"); } catch { c.kill("SIGKILL"); } }
}
/** .bat/.cmd files need cmd.exe. Refuse anything cmd.exe could interpret instead of trying to escape it. */
export function viaCmd(cmd: string, args: string[], win = isWin): [string, string[], boolean] {
  if (!win || !/\.(bat|cmd)$/i.test(cmd)) return [cmd, args, false];
  for (const a of [cmd, ...args]) if (/["%^&|<>!\r\n\0]/.test(a)) throw new UserError(`Unsafe character in command argument: ${a}`);
  return [process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${[cmd, ...args].map((a) => `"${a}"`).join(" ")}"`], true];
}
export function run(cmd: string, args: string[], o: RunOpts = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) return reject(new UserError("Cancelled.", 499, "cancelled"));
    const [c, a, verbatim] = viaCmd(cmd, args);
    if (o.log && !o.quiet) o.log("$ " + (o.label || redact([cmd, ...args].join(" "))));
    const p = spawn(c, a, { cwd: o.cwd, env: baseEnv(o.env), windowsHide: true, detached: !isWin, windowsVerbatimArguments: verbatim });
    let out = "", err = "", why = "";
    const cap = 4_000_000;
    const line = (s: NodeJS.ReadableStream, add: (l: string) => void) => readline.createInterface({ input: s, crlfDelay: Infinity }).on("line", (l) => { add(l + "\n"); if (o.log && !o.quiet) o.log(redact(l)); });
    line(p.stdout!, (l) => { if (out.length < cap) out += l; });
    line(p.stderr!, (l) => { if (err.length < cap) err += l; });
    const stop = (r: string) => { why = r; killTree(p); };
    const abort = () => stop("cancelled");
    o.signal?.addEventListener("abort", abort, { once: true });
    const t = setTimeout(() => stop("timeout"), o.timeoutMs ?? 120_000);
    p.stdin!.on("error", () => {});
    p.stdin!.end(o.input ?? "");
    const done = () => { clearTimeout(t); o.signal?.removeEventListener("abort", abort); };
    p.on("error", (e: any) => { done(); reject(new UserError(e.code === "ENOENT" ? `Program not found: ${cmd}` : `Could not start ${cmd}: ${e.message}`)); });
    // On Windows a surviving helper (adb server, Kotlin daemon) can hold the pipes open after the tool itself has ended.
    let ended = false; p.on("exit", (code) => setTimeout(() => { if (!ended) { p.stdout!.destroy(); p.stderr!.destroy(); end(code); } }, 4000)); p.on("close", (code) => end(code));
    const end = (code: number | null) => {
      if (ended) return; ended = true; done();
      if (why === "cancelled") return reject(new UserError("Cancelled.", 499, "cancelled"));
      if (why === "timeout") return reject(new UserError(`${o.label || cmd} took longer than ${Math.round((o.timeoutMs ?? 120000) / 1000)} s and was stopped.`, 500, "timeout"));
      const r = { code: code ?? -1, out, err };
      if (!o.allowFail && !(o.ok || [0]).includes(r.code)) {
        const tail = redact((err.trim() || out.trim()).split("\n").slice(-12).join("\n"));
        const e: any = new UserError(`${o.label || cmd.split(/[\\/]/).pop()} failed (exit ${r.code}).\n${tail}`, 500, "exit"); e.output = redact(out + "\n" + err);
        return reject(e);
      }
      resolve(r);
    };
  });
}
/** Raw binary stdout, for adb exec-out screencap. */
export function runBinary(cmd: string, args: string[], timeoutMs = 30_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env: baseEnv(), windowsHide: true }), b: Buffer[] = [];
    const t = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.stdout.on("data", (d) => b.push(d));
    p.on("error", (e) => { clearTimeout(t); reject(e); });
    p.on("close", (c) => { clearTimeout(t); c === 0 ? resolve(Buffer.concat(b)) : reject(new UserError(`${args.slice(-2).join(" ")} failed.`)); });
  });
}
