// Launcher icons and splash art. Images are scaled to fit and never stretched.
import fs from "node:fs";
import path from "node:path";
import { Jimp } from "jimp";
import { exists, UserError } from "./core.ts";

export const DENS = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 } as const;
type Img = any;
const hex = (c: string) => parseInt(c.replace("#", "") + "ff", 16) >>> 0;
export const isColor = (c: any) => typeof c === "string" && /^#[0-9a-fA-F]{6}$/.test(c);
export async function openPng(b: Buffer): Promise<Img> {
  if (b.length < 33 || b.readUInt32BE(0) !== 0x89504e47) throw new UserError("Upload a PNG image.");
  const w = b.readUInt32BE(16), h = b.readUInt32BE(20);
  if (w > 8192 || h > 8192 || w * h > 40_000_000) throw new UserError("The image is too large. Use at most 4096 × 4096.");
  try { return await Jimp.read(b); } catch { throw new UserError("The PNG file is damaged."); }
}
export async function checkIcon(b: Buffer) {
  const i = await openPng(b);
  if (i.width !== i.height) throw new UserError(`The icon must be square. This one is ${i.width} × ${i.height}.`);
  if (i.width < 432) throw new UserError(`The icon is too small (${i.width} px). Use at least 432 px, ideally 1024 px.`);
  return { width: i.width, height: i.height };
}
/** Fit inside a box and center on a transparent or coloured canvas. */
export function fit(src: Img, w: number, h: number, scale: number, bg?: string): Img {
  const c = new Jimp({ width: w, height: h, color: bg ? hex(bg) : 0 });
  const k = Math.min((w * scale) / src.width, (h * scale) / src.height);
  const x = src.clone().resize({ w: Math.max(1, Math.round(src.width * k)), h: Math.max(1, Math.round(src.height * k)) });
  return c.composite(x, Math.round((w - x.width) / 2), Math.round((h - x.height) / 2));
}
const save = async (i: Img, f: string) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, await i.getBuffer("image/png")); };
function transparency(i: Img) { let n = 0; const d = i.bitmap.data; for (let p = 3; p < d.length; p += 4) if (d[p] < 128) n++; return n / (d.length / 4); }

/** Writes mipmap/appforge_icon, _round, adaptive layers and, when the art has transparency, a themed (monochrome) layer. */
export async function writeIcons(png: Buffer, res: string, bg: string, padding: number) {
  const src = await openPng(png), files: string[] = [], cut = transparency(src) > 0.08;
  // Adaptive canvas is 108dp and launchers crop to roughly the inner 66-72dp.
  const inner = (72 / 108) * (1 - padding / 100);
  for (const [d, k] of Object.entries(DENS)) {
    const dir = path.join(res, "mipmap-" + d), n = Math.round(48 * k), a = Math.round(108 * k);
    const legacy = cut ? fit(src, n, n, 1 - padding / 100, bg) : fit(src, n, n, 1);
    await save(legacy, path.join(dir, "appforge_icon.png"));
    await save(fit(src, n, n, 1 - padding / 100, bg).circle(), path.join(dir, "appforge_icon_round.png"));
    await save(fit(src, a, a, inner), path.join(dir, "appforge_icon_foreground.png"));
    files.push(`mipmap-${d}`);
    if (cut) {
      const m = fit(src, a, a, inner), b = m.bitmap.data;
      for (let p = 0; p < b.length; p += 4) b[p] = b[p + 1] = b[p + 2] = 255;
      await save(m, path.join(dir, "appforge_icon_mono.png"));
    }
  }
  const xml = `<?xml version="1.0" encoding="utf-8"?>\n<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n    <background android:drawable="@color/appforge_icon_background"/>\n    <foreground android:drawable="@mipmap/appforge_icon_foreground"/>\n${cut ? '    <monochrome android:drawable="@mipmap/appforge_icon_mono"/>\n' : ""}</adaptive-icon>\n`;
  const v26 = path.join(res, "mipmap-anydpi-v26"); fs.mkdirSync(v26, { recursive: true });
  for (const n of ["appforge_icon", "appforge_icon_round"]) fs.writeFileSync(path.join(v26, n + ".xml"), xml);
  fs.mkdirSync(path.join(res, "values"), { recursive: true });
  fs.writeFileSync(path.join(res, "values", "appforge_colors.xml"), `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="appforge_icon_background">${bg}</color>\n</resources>\n`);
  return { densities: files.length, monochrome: cut };
}
/** Replace every density of a legacy full-screen splash drawable, keeping each file's own size. */
export async function replaceSplashBitmaps(png: Buffer, res: string, name: string, bg: string, scale: number) {
  const src = await openPng(png); let n = 0;
  for (const d of fs.readdirSync(res).filter((x) => x.startsWith("drawable"))) {
    for (const ext of [".png", ".jpg", ".webp", ".9.png"]) {
      const f = path.join(res, d, name + ext); if (!exists(f)) continue;
      let w = d.includes("land") ? 1280 : 720, h = d.includes("land") ? 720 : 1280;
      if (ext === ".png") { const b = fs.readFileSync(f); w = b.readUInt32BE(16); h = b.readUInt32BE(20); }
      fs.rmSync(f); await save(fit(src, w, h, scale / 100, bg), path.join(res, d, name + ".png")); n++;
    }
  }
  return n;
}
/** 288dp canvas; Android 12+ shows the inner 192dp circle. */
export async function writeSplashIcon(png: Buffer, res: string, scale: number) {
  const src = await openPng(png);
  for (const [d, k] of Object.entries(DENS)) { const n = Math.round(288 * k); await save(fit(src, n, n, (2 / 3) * 0.8 * Math.min(1.2, scale / 60)), path.join(res, "drawable-" + d, "appforge_splash_icon.png")); }
}

// --- screenshot analysis -------------------------------------------------
export interface Shot { w: number; h: number; sig: Uint8Array; spread: number }
export async function analyse(b: Buffer): Promise<Shot> {
  const i: Img = await Jimp.read(b), w = i.width, h = i.height, s = i.resize({ w: 36, h: 64 }).bitmap.data, sig = new Uint8Array(36 * 64);
  let sum = 0; for (let p = 0; p < sig.length; p++) sum += sig[p] = (s[p * 4] * 299 + s[p * 4 + 1] * 587 + s[p * 4 + 2] * 114) / 1000;
  const m = sum / sig.length; let v = 0; for (const x of sig) v += (x - m) ** 2;
  return { w, h, sig, spread: Math.sqrt(v / sig.length) };
}
/** Share of the picture that differs, 0..1. */
export function difference(a: Shot, b: Shot) { let n = 0; for (let i = 0; i < a.sig.length; i++) if (Math.abs(a.sig[i] - b.sig[i]) > 12) n++; return n / a.sig.length; }
