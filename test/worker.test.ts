import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// A fake Pi Platform API: tokens "tok-alice" / "tok-bob" map to users, payments live in memory.
const users: Record<string, { uid: string; username: string }> = {
  "tok-alice": { uid: "uid-alice", username: "alice" },
  "tok-bob": { uid: "uid-bob", username: "bob" },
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
let payments: Record<string, Pay> = {};
const calls: string[] = [];

function newPayment(id: string, uid: string, amount: number, metadata: Record<string, unknown>) {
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

async function fakePi(req: Request): Promise<Response> {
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

let mf: Miniflare;

beforeAll(async () => {
  const out = await build({
    entryPoints: ["src/worker.ts"],
    bundle: true,
    format: "esm",
    write: false,
    target: "es2022",
  });
  mf = new Miniflare({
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
});

afterAll(async () => {
  await mf?.dispose();
});

beforeEach(() => {
  payments = {};
  calls.length = 0;
});

async function api(path: string, opts: { method?: string; token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await mf.dispatchFetch(`https://app.test${path}`, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  return { status: res.status, data: (await res.json()) as any };
}

async function signIn(accessToken: string) {
  const r = await api("/api/auth/signin", { body: { accessToken } });
  expect(r.status).toBe(200);
  return r.data.token as string;
}

const sampleApp = {
  name: "Market Square",
  url: "https://market.example.com",
  tagline: "Buy and sell locally with Pi",
  description: "A neighborhood marketplace where Pioneers list items and pay in Pi.",
  category: "marketplace",
  test_focus: "Checkout on small Android phones",
};

describe("Crowdcheck API", () => {
  let alice: string;
  let bob: string;
  let appId: number;
  let reportId: number;

  it("serves config and the domain validation key", async () => {
    const c = await api("/api/config");
    expect(c.data).toMatchObject({ sandbox: true, featurePrice: 1, featureDays: 7 });
    const res = await mf.dispatchFetch("https://app.test/validation-key.txt");
    expect(await res.text()).toBe("abc123");
  });

  it("signs in only with a token Pi vouches for", async () => {
    const bad = await api("/api/auth/signin", { body: { accessToken: "tok-mallory" } });
    expect(bad.status).toBe(401);
    alice = await signIn("tok-alice");
    bob = await signIn("tok-bob");
    const me = await api("/api/me", { token: alice });
    expect(me.data.username).toBe("alice");
    const forged = await api("/api/me", { token: alice.slice(0, -2) + "xx" });
    expect(forged.status).toBe(401);
  });

  it("lets anyone browse but requires sign-in to list", async () => {
    expect((await api("/api/apps", { body: sampleApp })).status).toBe(401);
    const bad = await api("/api/apps", { token: alice, body: { ...sampleApp, url: "http://insecure.example" } });
    expect(bad.status).toBe(400);
    const r = await api("/api/apps", { token: alice, body: sampleApp });
    expect(r.status).toBe(201);
    appId = r.data.id;
    const list = await api("/api/apps");
    expect(list.data.apps).toHaveLength(1);
    expect(list.data.apps[0]).toMatchObject({ name: "Market Square", owner_username: "alice", report_count: 0 });
  });

  it("stops owners reviewing their own app", async () => {
    const r = await api(`/api/apps/${appId}/reports`, {
      token: alice,
      body: { kind: "praise", title: "Great app", body: "I love my own app a lot", rating: 5 },
    });
    expect(r.status).toBe(403);
  });

  it("records reports, votes and developer replies with helpful points", async () => {
    const r = await api(`/api/apps/${appId}/reports`, {
      token: bob,
      body: {
        kind: "bug",
        title: "Checkout button hidden",
        body: "On a 5 inch screen the pay button is under the keyboard.",
        rating: 3,
        device: "Android 13",
      },
    });
    expect(r.status).toBe(201);
    reportId = r.data.id;
    const bad = await api(`/api/apps/${appId}/reports`, {
      token: bob,
      body: { kind: "rant", title: "x", body: "y" },
    });
    expect(bad.status).toBe(400);

    const v1 = await api(`/api/reports/${reportId}/vote`, { token: alice, body: {} });
    expect(v1.data).toEqual({ voted: true, upvotes: 1 });
    const v2 = await api(`/api/reports/${reportId}/vote`, { token: alice, body: {} });
    expect(v2.data).toEqual({ voted: false, upvotes: 0 });

    const notOwner = await api(`/api/reports/${reportId}/respond`, {
      token: bob,
      body: { status: "fixed", reply: "", helpful: true },
    });
    expect(notOwner.status).toBe(403);
    const ok = await api(`/api/reports/${reportId}/respond`, {
      token: alice,
      body: { status: "fixed", reply: "Fixed in 1.2, thanks!", helpful: true },
    });
    expect(ok.status).toBe(200);
    // marking helpful twice must not double the points
    await api(`/api/reports/${reportId}/respond`, {
      token: alice,
      body: { status: "fixed", reply: "Fixed in 1.2, thanks!", helpful: true },
    });
    const board = await api("/api/leaderboard");
    expect(board.data.testers[0]).toMatchObject({ username: "bob", helpful_points: 3, fixed_count: 1 });
    expect(board.data.totals).toMatchObject({ apps: 1, reports: 1, fixed: 1 });

    const page = await api(`/api/apps/${appId}`, { token: bob });
    expect(page.data.app).toMatchObject({ avg_rating: 3, fixed_count: 1, is_owner: false });
    expect(page.data.reports[0]).toMatchObject({ status: "fixed", helpful: true, author: "bob" });
  });

  it("approves and completes a feature payment exactly once", async () => {
    newPayment("pay-1", "uid-alice", 1, { purpose: "feature", appId });
    const a = await api("/api/payments/approve", { token: alice, body: { paymentId: "pay-1" } });
    expect(a.status).toBe(200);
    expect(payments["pay-1"].status.developer_approved).toBe(true);
    payments["pay-1"].transaction = { txid: "tx-1", verified: true, _link: "https://pi.test/tx-1" };
    payments["pay-1"].status.transaction_verified = true;
    const c = await api("/api/payments/complete", { token: alice, body: { paymentId: "pay-1", txid: "tx-1" } });
    expect(c.status).toBe(200);
    expect(payments["pay-1"].status.developer_completed).toBe(true);
    const again = await api("/api/payments/complete", { token: alice, body: { paymentId: "pay-1", txid: "tx-1" } });
    expect(again.data.already).toBe(true);
    const page = await api(`/api/apps/${appId}`);
    expect(page.data.app.featured).toBe(true);
    const until = page.data.app.featured_until;
    expect(until - Math.floor(Date.now() / 1000)).toBeGreaterThan(6.9 * 86400);
    expect(until - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(7 * 86400 + 5);
  });

  it("refuses payments with the wrong amount, user or app", async () => {
    newPayment("pay-cheap", "uid-alice", 0.01, { purpose: "feature", appId });
    expect((await api("/api/payments/approve", { token: alice, body: { paymentId: "pay-cheap" } })).status).toBe(400);
    newPayment("pay-other", "uid-bob", 1, { purpose: "feature", appId });
    expect((await api("/api/payments/approve", { token: alice, body: { paymentId: "pay-other" } })).status).toBe(403);
    // bob pays for alice's app: not his app
    expect((await api("/api/payments/approve", { token: bob, body: { paymentId: "pay-other" } })).status).toBe(403);
    expect(payments["pay-other"].status.developer_approved).toBe(false);
  });

  it("finishes an interrupted payment from Pi's own record", async () => {
    newPayment("pay-2", "uid-alice", 1, { purpose: "feature", appId });
    await api("/api/payments/approve", { token: alice, body: { paymentId: "pay-2" } });
    payments["pay-2"].transaction = { txid: "tx-2", verified: true, _link: "https://pi.test/tx-2" };
    payments["pay-2"].status.transaction_verified = true;
    const before = (await api(`/api/apps/${appId}`)).data.app.featured_until;
    // client sends a tampered copy; server must use Pi's data
    const r = await api("/api/payments/incomplete", {
      body: { payment: { identifier: "pay-2", transaction: { txid: "forged" } } },
    });
    expect(r.status).toBe(200);
    expect(payments["pay-2"].status.developer_completed).toBe(true);
    const after = (await api(`/api/apps/${appId}`)).data.app.featured_until;
    expect(after - before).toBe(7 * 86400);

    newPayment("pay-3", "uid-alice", 1, { purpose: "feature", appId });
    await api("/api/payments/approve", { token: alice, body: { paymentId: "pay-3" } });
    const c = await api("/api/payments/incomplete", { body: { payment: { identifier: "pay-3" } } });
    expect(c.data.cancelled).toBe(true);
    expect(payments["pay-3"].status.cancelled).toBe(true);
  });

  it("caps listings per developer", async () => {
    await api("/api/apps", { token: bob, body: { ...sampleApp, name: "Bob 1" } });
    await api("/api/apps", { token: bob, body: { ...sampleApp, name: "Bob 2" } });
    await api("/api/apps", { token: bob, body: { ...sampleApp, name: "Bob 3" } });
    const r = await api("/api/apps", { token: bob, body: { ...sampleApp, name: "Bob 4" } });
    expect(r.status).toBe(429);
    const filtered = await api("/api/apps?q=Bob%202");
    expect(filtered.data.apps.map((a: any) => a.name)).toEqual(["Bob 2"]);
    // featured app is listed first
    const all = await api("/api/apps");
    expect(all.data.apps[0].name).toBe("Market Square");
  });
});
