const esbuild = require("esbuild");
const fs = require("node:fs");
const path = require("node:path");
const outdir = path.resolve(__dirname, "../src/robonix_client/static");
fs.rmSync(path.join(outdir, "chunks"), { recursive: true, force: true });
esbuild.buildSync({
  entryPoints: { "vitals.bundle": "src/vitals.js", "perception3d.bundle": "src/perception3d.js", "novnc.bundle": "src/novnc.js" },
  outdir, chunkNames: "chunks/[name]-[hash]", bundle: true, splitting: true,
  minify: true, format: "esm", target: "es2020",
});
esbuild.buildSync({
  entryPoints: { "app.bundle": "src/client/main.js" },
  outdir, bundle: true, minify: true, format: "iife", target: "es2020",
});
esbuild.buildSync({
  entryPoints: { "styles": "src/styles/main.css" },
  outdir, bundle: true, minify: true, external: ["./fonts/*"],
});
