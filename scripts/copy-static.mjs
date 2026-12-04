// Everything the web UI needs next to the compiled app.js:
//   index.html + style.css   (tsc only emits the .ts)
//   vs/                      Monaco's prebuilt AMD bundle, served from our own origin
//                            so the editor works with no internet access
import { cp, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";

const OUT = "dist/web";
await mkdir(OUT, { recursive: true });

for (const f of ["index.html", "style.css"]) {
  await cp(`web/${f}`, `${OUT}/${f}`);
}

const monaco = "node_modules/monaco-editor/min/vs";
if (existsSync(monaco)) {
  await cp(monaco, `${OUT}/vs`, { recursive: true });
  console.log(`copied ${monaco} -> ${OUT}/vs`);
} else {
  console.warn(`${monaco} missing — the Files tab falls back to a plain textarea`);
}
