import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Activity, Boxes, FolderDown, Image, KeyRound, LayoutGrid, Layers, Moon, Settings as Cog, ShieldCheck, Sun } from "lucide-react";
import "./style.css";
import { Provider, useStore } from "./lib";
import { Apps, Batch, History, Import, Overview } from "./pages";
import { AppPage } from "./app";
import { Gallery, Keystores, Settings, System } from "./tools";
const NAV: [string, string, any][] = [["", "Overview", LayoutGrid], ["apps", "Applications", Boxes], ["import", "Import Repository", FolderDown], ["batch", "Batch Build", Layers], ["keystores", "Keystore Manager", KeyRound], ["gallery", "Screenshot Gallery", Image], ["history", "Build History", Activity], ["settings", "Settings", Cog], ["system", "System Check", ShieldCheck]];
const saved = () => { try { return localStorage.getItem("theme"); } catch { return null; } };
function Shell() {
  const [h, setH] = useState(location.hash.slice(1)), [dark, setDark] = useState((saved() ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")) === "dark"), { builds, loaded } = useStore();
  useEffect(() => { const f = () => { setH(location.hash.slice(1)); scrollTo(0, 0); }; addEventListener("hashchange", f); return () => removeEventListener("hashchange", f); }, []);
  useEffect(() => { document.documentElement.classList.toggle("dark", dark); }, [dark]);
  const [page, id] = h.replace(/^\//, "").split("/"), busy = builds.filter((b) => ["running", "queued"].includes(b.status)).length;
  const P: any = { "": <Overview />, apps: id ? <AppPage key={id} id={id} /> : <Apps />, import: <Import />, batch: <Batch />, keystores: <Keystores />, gallery: <Gallery id={id} />, history: <History id={id} />, settings: <Settings />, system: <System /> };
  return <div className="min-h-screen lg:grid lg:grid-cols-[15rem_minmax(0,1fr)]">
    <aside className="border-b border-line bg-surface lg:sticky lg:top-0 lg:flex lg:h-screen lg:flex-col lg:border-b-0 lg:border-r">
      <div className="flex items-center justify-between px-5 py-4 lg:py-6"><a href="#/" className="text-lg font-semibold tracking-tight">AppForge Studio</a><button className="rounded-md p-2 hover:bg-sunken" aria-label={dark ? "Use light theme" : "Use dark theme"} onClick={() => { setDark(!dark); try { localStorage.setItem("theme", dark ? "light" : "dark"); } catch { /* fine */ } }}>{dark ? <Sun size={17} /> : <Moon size={17} />}</button></div>
      <nav className="flex gap-1 overflow-x-auto px-3 pb-3 lg:flex-col">{NAV.map(([k, l, I]) => <a key={k} href={"#/" + k} aria-current={page === k ? "page" : undefined} className={`flex shrink-0 items-center gap-3 rounded-md px-3 py-2 ${page === k ? "bg-soft font-medium text-accent" : "text-muted hover:bg-sunken hover:text-ink"}`}><I size={17} />{l}{k === "history" && busy > 0 && <span className="ml-auto rounded bg-accent px-1.5 text-xs font-medium text-on-accent">{busy}</span>}</a>)}</nav>
    </aside><main className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-8 sm:py-8">{loaded ? P[page] ?? <Overview /> : <p className="text-muted">Loading…</p>}</main></div>;
}
createRoot(document.getElementById("root")!).render(<Provider><Shell /></Provider>);
