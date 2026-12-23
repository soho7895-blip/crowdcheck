// Runs the Worker on Netlify: the SQLite database lives in one Netlify Blob and is
// written back with an ETag check, so two writes at the same time never overwrite each other.
import type { SqlJsStatic } from "sql.js";
import worker, { type Env } from "./worker";
import { SqlJsD1 } from "./sqlite-d1";
import { SCHEMA } from "./schema";

export interface BlobStoreLike {
  getWithMetadata(
    key: string,
    opts: { type: "arrayBuffer"; consistency?: "strong" | "eventual" },
  ): Promise<{ data: ArrayBuffer; etag?: string } | null>;
  get(key: string, opts: { type: "text"; consistency?: "strong" | "eventual" }): Promise<string | null>;
  set(
    key: string,
    value: ArrayBuffer | Uint8Array | string,
    opts?: { onlyIfMatch?: string; onlyIfNew?: boolean },
  ): Promise<{ modified: boolean; etag?: string }>;
}

export type Vars = Partial<Omit<Env, "DB" | "ASSETS">>;

const DB_KEY = "crowdcheck.sqlite";
const SECRET_KEY = "session-secret";
const MAX_TRIES = 5;

function randomSecret(): string {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

// The session secret is made on first use and kept in the blob store, so nobody has to type it.
async function sessionSecret(store: BlobStoreLike, vars: Vars): Promise<string> {
  if (vars.SESSION_SECRET) return vars.SESSION_SECRET;
  const existing = await store.get(SECRET_KEY, { type: "text", consistency: "strong" });
  if (existing) return existing;
  await store.set(SECRET_KEY, randomSecret(), { onlyIfNew: true });
  const saved = await store.get(SECRET_KEY, { type: "text", consistency: "strong" });
  if (!saved) throw new Error("could not create session secret");
  return saved;
}

export function makeHandler(SQL: SqlJsStatic, store: BlobStoreLike, vars: Vars) {
  return async function handle(req: Request): Promise<Response> {
    const secret = await sessionSecret(store, vars);
    for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
      const got = await store.getWithMetadata(DB_KEY, { type: "arrayBuffer", consistency: "strong" });
      const db = got ? new SQL.Database(new Uint8Array(got.data)) : new SQL.Database();
      try {
        if (!got) db.exec(SCHEMA);
        const d1 = new SqlJsD1(db);
        const env = {
          SANDBOX: "false",
          FEATURE_PRICE_PI: "1",
          FEATURE_DAYS: "7",
          PI_API_BASE: "https://api.minepi.com",
          PI_API_KEY: "",
          ...vars,
          SESSION_SECRET: secret,
          DB: d1 as unknown as D1Database,
        } as Env;
        const res = await worker.fetch(req.clone(), env);
        if (!d1.dirty && got) return res;
        const bytes = db.export();
        const w = got
          ? await store.set(DB_KEY, bytes, { onlyIfMatch: got.etag })
          : await store.set(DB_KEY, bytes, { onlyIfNew: true });
        if (w.modified) return res;
        // Someone else wrote first: run the request again on the newer database.
      } finally {
        db.close();
      }
    }
    return new Response(JSON.stringify({ error: "busy", message: "Please try again" }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  };
}
