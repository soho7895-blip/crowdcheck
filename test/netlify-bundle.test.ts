import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

// Netlify bundles the function as ESM. sql.js calls require() at start-up, which fails in an
// ESM bundle unless the function provides one. This builds the function the same way and starts
// it in a plain Node process (the test runner itself defines require, which would hide the bug).
it("the Netlify function bundle starts SQLite without errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cc-fn-"));
  await build({
    entryPoints: ["netlify/functions/api.mts"],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: join(dir, "api.mjs"),
    logLevel: "silent",
  });
  writeFileSync(
    join(dir, "probe.mjs"),
    `process.on("unhandledRejection", (e) => { console.log("FAIL " + e); process.exit(1); });
const m = await import("./api.mjs");
await new Promise((r) => setTimeout(r, 1000));
console.log(typeof m.default === "function" && m.config.path === "/api/*" ? "OK" : "FAIL shape");`,
  );
  const out = execFileSync(process.execPath, [join(dir, "probe.mjs")], { encoding: "utf8" }).trim();
  expect(out).toBe("OK");
}, 30_000);
