import { build } from "esbuild";
await build({
  entryPoints: ["web/src/app.ts"],
  bundle: true,
  minify: true,
  sourcemap: true,
  target: "es2020",
  outfile: "public/app.js",
});
console.log("built public/app.js");
