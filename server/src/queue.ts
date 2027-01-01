import { emit, now, q, rmrf, settings, uid, UserError } from "./core.ts";
import fs from "node:fs";
import path from "node:path";
import { Job, loadApp, outcomeGuard, preflight, type BuildOptions } from "./build.ts";

const active = new Map<number, { ctl: AbortController; appId: string }>();
export const isActive = (appId: string) => [...active.values()].some((a) => a.appId === appId) || !!q.get("SELECT 1 FROM builds WHERE app_id=? AND status='queued'", appId);
export function enqueue(appIds: string[], o: BuildOptions, failFast = false) {
  if (!appIds.length) throw new UserError("Choose at least one application."); if (appIds.length > 100) throw new UserError("At most 100 applications per batch.");
  const batch = uid(), skipped: any[] = [], ids: number[] = []; q.run("INSERT INTO batches VALUES(?,?,?)", batch, failFast ? 1 : 0, now());
  for (const id of [...new Set(appIds)]) {
    const a = loadApp(id), e = preflight(a, o); if (isActive(id)) e.unshift("Already building or waiting.");
    if (e.length) { skipped.push({ id, name: a.config.appName, reasons: e }); continue; }
    ids.push(Number(q.run("INSERT INTO builds(app_id,batch_id,app_name,package_name,options,status,created_at) VALUES(?,?,?,?,?,'queued',?)", id, batch, a.config.appName, a.config.packageName, JSON.stringify(o), now()).lastInsertRowid));
  }
  emit("queue", {}); setImmediate(pump); return { batch, builds: ids, skipped };
}
export function pump() {
  while (active.size < settings().concurrency) {
    const r = q.get("SELECT * FROM builds WHERE status='queued' ORDER BY id LIMIT 1"); if (!r) return;
    const ctl = new AbortController(); active.set(r.id, { ctl, appId: r.app_id }); q.run("UPDATE builds SET status='running', started_at=? WHERE id=?", now(), r.id); emit("build", { buildId: r.id, appId: r.app_id, status: "running" });
    outcomeGuard(r, ctl.signal).then((st) => {
      active.delete(r.id); emit("build", { buildId: r.id, appId: r.app_id, status: st });
      if (st === "failed" && q.get("SELECT fail_fast FROM batches WHERE id=?", r.batch_id)?.fail_fast) q.run("UPDATE builds SET status='cancelled', error='Stopped because another app in this batch failed.', finished_at=? WHERE batch_id=? AND status='queued'", now(), r.batch_id);
      emit("queue", {}); pump();
    });
  }
}
export function cancel(id: number) {
  const a = active.get(id); if (a) a.ctl.abort(); else q.run("UPDATE builds SET status='cancelled', finished_at=? WHERE id=? AND status='queued'", now(), id); emit("queue", {});
}
export async function shutdown() { for (const a of active.values()) a.ctl.abort(); for (let i = 0; i < 30 && active.size; i++) await new Promise((r) => setTimeout(r, 100)); }
/** Called once at start: builds cut off by a crash or restart are marked, waiting ones continue. */
export function recover() {
  q.run("UPDATE builds SET status='failed', error='AppForge was closed while this build was running. Retry it.', finished_at=? WHERE status='running'", now());
  q.run("UPDATE apps SET status='failed', error='Import was interrupted. Re-clone the repository.' WHERE status='importing'");
  const w = settings().workspaceDir; if (fs.existsSync(w)) for (const d of fs.readdirSync(w)) if (/^b\d+$/.test(d)) try { rmrf(path.join(w, d)); } catch { /* locked */ }
  setImmediate(pump);
}
