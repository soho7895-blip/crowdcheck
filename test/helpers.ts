import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";

// A fake Pi Platform API: tokens "tok-alice" / "tok-bob" map to users, payments live in memory.
export const users: Record<string, { uid: string; username: string }> = {
  "tok-alice": { uid: "uid-alice", username: "alice" },
  "tok-bob": { uid: "uid-bob", username: "bob" },
  "tok-carol": { uid: "uid-carol", username: "carol" },
};
type Pay = {
  identifier: string;
  user_uid: string;
  amount: number;
  memo: string;
  metadata: Record<string, unknown>;
  status: Record<string, boolean>;
  transaction: null | { txid: string; verified: boolean; _link: string };
};
export const payments: Record<string, Pay> = {};
export const calls: string[] = [];

export function newPayment(id: string, uid: string, amount: number, metadata: Record<string, unknown>) {
  payments[id] = {
    identifier: id,
    user_uid: uid,
    amount,
    memo: "Feature",
    metadata,
    status: {
      developer_approved: false,
      transaction_verified: false,
      developer_completed: false,
      cancelled: false,
      user_cancelled: false,
    },
    transaction: null,
  };
}

export async function fakePi(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const auth = req.headers.get("Authorization") ?? "";
  calls.push(`${req.method} ${url.pathname}`);
  if (url.hostname !== "pi.test") return new Response("blocked", { status: 599 });
  if (url.pathname === "/v2/me") {
    const u = users[auth.replace("Bearer ", "")];
    return u ? Response.json(u) : new Response("no", { status: 401 });
  }
  if (auth !== "Key test-key") return new Response("bad key", { status: 401 });
  const m = url.pathname.match(/^\/v2\/payments\/([^/]+)(?:\/(approve|complete|cancel))?$/);
  if (!m) return new Response("nf", { status: 404 });
  const p = payments[m[1]];
  if (!p) return new Response("nf", { status: 404 });
  if (m[2] === "approve") p.status.developer_approved = true;
  if (m[2] === "complete") {
    const { txid } = (await req.json()) as { txid: string };
    if (!p.transaction || p.transaction.txid !== txid) return new Response("bad tx", { status: 400 });
    p.status.developer_completed = true;
  }
  if (m[2] === "cancel") p.status.cancelled = true;
  return Response.json(p);
}

export async function startWorker(): Promise<Miniflare> {
  const out = await build({
    entryPoints: ["src/worker.ts"],
    bundle: true,
    format: "esm",
    write: false,
    target: "es2022",
  });
  const mf = new Miniflare({
    modules: true,
    script: out.outputFiles[0].text,
    compatibilityDate: "2026-08-01",
    d1Databases: ["DB"],
    bindings: {
      SANDBOX: "true",
      FEATURE_PRICE_PI: "1",
      FEATURE_DAYS: "7",
      PI_API_BASE: "https://pi.test",
      PI_API_KEY: "test-key",
      SESSION_SECRET: "s3cret-for-tests",
      VALIDATION_KEY: "abc123",
    },
    outboundService: fakePi,
  });
  const db = await mf.getD1Database("DB");
  const sql = readFileSync("migrations/0001_init.sql", "utf8")
    .replace(/--.*$/gm, "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const s of sql) await db.prepare(s).run();
  return mf;
}

export function resetPayments() {
  for (const k of Object.keys(payments)) delete payments[k];
  calls.length = 0;
}
