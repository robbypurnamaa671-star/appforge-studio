import fs from "node:fs";
import yauzl from "yauzl";
import yazl from "yazl";
import { UserError } from "./core.ts";

/** Visit every entry. Fully inflating them also proves the archive is intact (CRC is checked). */
export function eachEntry(file: string, want: (n: string) => boolean, fn: (n: string, b: Buffer) => void | Promise<void>): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const bad = (e: any) => reject(new UserError(`${file.split(/[\\/]/).pop()} is not a valid archive: ${e.message}`));
    yauzl.open(file, { lazyEntries: true, validateEntrySizes: true }, (e, z) => {
      if (e || !z) return bad(e);
      const names: string[] = [];
      z.on("error", bad); z.on("end", () => resolve(names));
      z.on("entry", (en) => {
        names.push(en.fileName);
        if (en.fileName.endsWith("/")) return z.readEntry();
        const keep = want(en.fileName);
        z.openReadStream(en, (er, s) => {
          if (er || !s) return bad(er);
          const b: Buffer[] = []; s.on("data", (d: Buffer) => keep && b.push(d)); s.on("error", bad);
          s.on("end", () => Promise.resolve(keep ? fn(en.fileName, Buffer.concat(b)) : undefined).then(() => z.readEntry(), reject));
        });
      });
      z.readEntry();
    });
  });
}
/** Copy a bundle without any existing signature, so it ends up with exactly one signer. */
export async function stripSignatures(from: string, to: string) {
  const out = new yazl.ZipFile(), done = new Promise<void>((res, rej) => out.outputStream.pipe(fs.createWriteStream(to)).on("close", () => res()).on("error", rej));
  await eachEntry(from, (n) => !/^META-INF\/(MANIFEST\.MF|[^/]+\.(SF|RSA|DSA|EC))$/i.test(n), (n, b) => { out.addBuffer(b, n, { mtime: new Date(2010, 0, 1) }); });
  out.end(); await done;
}
export function zipFiles(files: { path: string; as: string }[]) { const z = new yazl.ZipFile(); for (const f of files) z.addFile(f.path, f.as); z.end(); return z.outputStream; }
