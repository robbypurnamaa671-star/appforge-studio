import path from "node:path";
import { dirs, exists, isWin, rmrf, safeJoin, settings, uid, UserError } from "./core.ts";
import { run, type RunOpts } from "./proc.ts";
import { githubToken } from "./secrets.ts";
import { gitPath } from "./tools.ts";

export function parseRepoUrl(raw: string) {
  const s = raw.trim();
  const m = s.match(/^(?:https:\/\/(?:www\.)?github\.com\/|git@github\.com:)([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?(?:\/tree\/([A-Za-z0-9._\/-]{1,200}))?\/?$/);
  if (!m || /^\.+$/.test(m[2])) throw new UserError(`Not a GitHub repository URL: ${s.slice(0, 120)}`);
  if (m[3] && (m[3].startsWith("-") || m[3].includes(".."))) throw new UserError("Invalid branch name.");
  return { owner: m[1], repo: m[2], branch: m[3] as string | undefined, url: `https://github.com/${m[1]}/${m[2]}` };
}
/** The token travels in the child's environment, so it never shows up in arguments, .git/config or logs. */
export function git(args: string[], o: RunOpts = {}) {
  const t = githubToken();
  const cfg: [string, string][] = [["core.longpaths", "true"], ["core.hooksPath", isWin ? "NUL" : "/dev/null"], ["protocol.ext.allow", "never"]];
  if (t) cfg.push(["http.https://github.com/.extraHeader", "Authorization: Basic " + Buffer.from("x-access-token:" + t).toString("base64")]);
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_CONFIG_COUNT: String(cfg.length) };
  cfg.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
  return run(gitPath(), args, { timeoutMs: 15 * 60_000, ...o, env: { ...env, ...o.env } });
}
export async function clone(url: string, branch?: string) {
  const dir = safeJoin(dirs.repos, url.split("/").slice(-2).join("_").replace(/[^\w.-]/g, "_") + "-" + uid());
  try {
    await git(["clone", "--recurse-submodules", ...(branch ? ["--branch", branch] : []), "--", url + ".git", dir]);
  } catch (e: any) {
    rmrf(dir);
    if (/not found|Authentication failed|could not read Username/i.test(e.message)) throw new UserError(`GitHub refused access to ${url}. Check the URL, or add a GitHub token in Settings if the repository is private.`);
    throw e;
  }
  return dir;
}
export async function head(dir: string) {
  const o = (await git(["log", "-1", "--format=%H%n%cI%n%s"], { cwd: dir })).out.split("\n");
  const b = (await git(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir })).out.trim();
  return { hash: o[0], date: o[1], msg: (o[2] || "").slice(0, 200), branch: b };
}
export async function remoteHead(dir: string, branch: string) {
  const o = (await git(["ls-remote", "origin", "refs/heads/" + branch], { cwd: dir, timeoutMs: 60_000 })).out.trim();
  return o.split(/\s/)[0] || null;
}
export async function pull(dir: string, branch: string) {
  await git(["fetch", "--prune", "origin", branch], { cwd: dir });
  await git(["reset", "--hard", "FETCH_HEAD"], { cwd: dir });
  if (exists(path.join(dir, ".gitmodules"))) await git(["submodule", "update", "--init", "--recursive"], { cwd: dir });
}
/** A fresh local clone per build. The imported repository itself is never modified. */
export async function workingCopy(dir: string, hash: string, to: string, o: RunOpts) {
  await git(["clone", "--quiet", "--no-checkout", "--", dir, to], o);
  const origin = (await git(["config", "--get", "remote.origin.url"], { cwd: dir })).out.trim();
  await git(["remote", "set-url", "origin", origin], { cwd: to });
  await git(["checkout", "--quiet", "--detach", hash], { ...o, cwd: to });
  if (exists(path.join(to, ".gitmodules"))) await git(["submodule", "update", "--init", "--recursive"], { ...o, cwd: to });
}
export async function listGithubRepos(page: number) {
  const t = githubToken(); if (!t) throw new UserError("Add a GitHub token in Settings to list your repositories.");
  const r = await fetch(`https://api.github.com/user/repos?per_page=100&sort=pushed&page=${page}`, { headers: { authorization: "Bearer " + t, accept: "application/vnd.github+json", "user-agent": "AppForge-Studio" } });
  if (r.status === 401) throw new UserError("GitHub rejected the saved token. Create a new one and save it in Settings.");
  if (!r.ok) throw new UserError(`GitHub answered with status ${r.status}.`);
  return ((await r.json()) as any[]).map((x) => ({ name: x.full_name, url: x.html_url, private: x.private, pushed: x.pushed_at, language: x.language }));
}
