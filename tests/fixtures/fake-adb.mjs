#!/usr/bin/env node
// TEST DOUBLE for adb plus a phone: an app with a bottom bar and four screens. Exercises the real scenario engine only.
import fs from "node:fs"; import zlib from "node:zlib";
const F = process.env.HOME + "/.af-fake-adb.json", s = fs.existsSync(F) ? JSON.parse(fs.readFileSync(F)) : { pkgs: {}, screen: -1 }, save = () => fs.writeFileSync(F, JSON.stringify(s));
let a = process.argv.slice(2); if (a[0] === "version") { console.log("Android Debug Bridge version 1.0.41 (test double)"); process.exit(); }
if (a[0] === "devices") { console.log("List of devices attached\nemulator-5554\tdevice"); process.exit(); }
if (a[0] === "-s") a = a.slice(2); const W = 1080, H = 1920, tabs = ["Home", "Dashboard", "Statistics", "Settings"];
if (a[0] === "install") { const f = a.at(-1), o = (await import("node:child_process")); const b = o.execFileSync("aapt2", ["dump", "badging", f]).toString(), p = b.match(/name='([^']+)'/)[1], c = o.execFileSync("apksigner", ["verify", "--print-certs", f]).toString().match(/SHA-256 digest: (\w+)/)[1];
  if (s.pkgs[p] && s.pkgs[p] !== c) { console.error("adb: failed to install: Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]"); process.exit(1); } s.log = [...(s.log || []), (s.pkgs[p] ? "update " : "fresh ") + p]; s.pkgs[p] = c; save(); console.log("Success"); process.exit(); }
if (a[0] === "uninstall") { delete s.pkgs[a[1]]; save(); console.log("Success"); process.exit(); }
if (a[0] === "exec-out") { const n = s.screen, raw = Buffer.alloc((W * 3 + 1) * H, 0); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = y * (W * 3 + 1) + 1 + x * 3, v = n < 0 ? 0 : y > 1750 ? (Math.floor(x / 270) === n ? 40 : 200) : (Math.floor(y / (90 + n * 60)) + (n > 1 ? Math.floor(x / (200 + n * 40)) : 0)) % 2 ? 235 : 90 + n * 30; raw[i] = raw[i + 1] = v; raw[i + 2] = Math.min(255, v + 15); }
  const crc = (b) => { const o = Buffer.alloc(4); o.writeUInt32BE(zlib.crc32(b)); return o; }, ch = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const x = Buffer.concat([Buffer.from(t), d]); return Buffer.concat([l, x, crc(x)]); }, h = Buffer.alloc(13); h.writeUInt32BE(W); h.writeUInt32BE(H, 4); h[8] = 8; h[9] = 2;
  process.stdout.write(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), ch("IHDR", h), ch("IDAT", zlib.deflateSync(raw, { level: 1 })), ch("IEND", Buffer.alloc(0))])); }
else { const c = a[1] || ""; let m;
  if (c.includes("boot_completed")) console.log("1"); else if ((m = c.match(/am start -W -n '([^/]+)/) || c.match(/monkey -p (\S+)/))) { s.front = m[1]; s.screen = 0; } else if (/force-stop/.test(c)) { s.front = "com.android.launcher"; s.screen = -1; }
  else if (/dumpsys window/.test(c)) console.log(`  mCurrentFocus=Window{abc u0 ${s.front}/x.Main}`); else if ((m = c.match(/input tap (\d+) (\d+)/))) { if (+m[2] > 1750) s.screen = Math.floor(+m[1] / 270); }
  else if (/keyevent 4$/.test(c)) { if (s.screen > 0) s.screen = 0; } else if (/^cat/.test(c)) console.log("<hierarchy>" + tabs.map((t, i) => `<node text="" resource-id="${t.toLowerCase()}_tab" class="android.view.View" package="${s.front}" content-desc="${t}" clickable="true" bounds="[${i * 270},1750][${i * 270 + 270},1920]"/>`).join("") + `<node text="Delete all" class="android.widget.Button" package="${s.front}" content-desc="" resource-id="" clickable="true" bounds="[100,300][900,420]"/></hierarchy>`); save(); }
