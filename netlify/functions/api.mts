import { createRequire } from "node:module";
import { getStore } from "@netlify/blobs";
import initSqlJs from "sql.js/dist/sql-wasm-inline.js";
import { makeHandler, type Vars } from "../../src/netlify-core";

// sql.js loads Node's fs with require(); an ESM bundle has no require, so provide one first.
const g = globalThis as { require?: NodeRequire };
g.require ??= createRequire(import.meta.url);
const sqlReady = initSqlJs();

function vars(): Vars {
  const env = (name: string) => process.env[name] || undefined;
  return {
    PI_API_KEY: env("PI_API_KEY") ?? env("PI_NETWORK_API_KEY") ?? "",
    SESSION_SECRET: env("SESSION_SECRET"),
    SANDBOX: env("SANDBOX") ?? "false",
    FEATURE_PRICE_PI: env("FEATURE_PRICE_PI") ?? "1",
    FEATURE_DAYS: env("FEATURE_DAYS") ?? "7",
    PI_API_BASE: env("PI_API_BASE") ?? "https://api.minepi.com",
  };
}

export default async (req: Request): Promise<Response> => {
  const SQL = await sqlReady;
  const store = getStore({ name: "crowdcheck", consistency: "strong" });
  return makeHandler(SQL, store as never, vars())(req);
};

export const config = { path: "/api/*" };
