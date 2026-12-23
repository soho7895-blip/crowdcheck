import initSqlJs from "sql.js/dist/sql-wasm-inline.js";
import { vi } from "vitest";
import { makeHandler, type BlobStoreLike } from "../src/netlify-core";
import { runApiSuite } from "./api-suite";
import { fakePi } from "./helpers";

// An in-memory stand-in for Netlify Blobs with ETags, like the real store.
class MemoryStore implements BlobStoreLike {
  private items = new Map<string, { data: ArrayBuffer | string; etag: string }>();
  private n = 0;
  async getWithMetadata(key: string) {
    const it = this.items.get(key);
    if (!it) return null;
    return { data: it.data as ArrayBuffer, etag: it.etag };
  }
  async get(key: string) {
    const it = this.items.get(key);
    return it ? (it.data as string) : null;
  }
  async set(key: string, value: ArrayBuffer | Uint8Array | string, opts: { onlyIfMatch?: string; onlyIfNew?: boolean } = {}) {
    const cur = this.items.get(key);
    if (opts.onlyIfNew && cur) return { modified: false };
    if (opts.onlyIfMatch !== undefined && cur?.etag !== opts.onlyIfMatch) return { modified: false };
    const data = typeof value === "string" ? value : (value instanceof Uint8Array ? value.slice().buffer : value);
    const etag = `e${++this.n}`;
    this.items.set(key, { data, etag });
    return { modified: true, etag };
  }
}

runApiSuite("Netlify", async () => {
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    return new URL(req.url).hostname === "pi.test" ? fakePi(req) : realFetch(req);
  });
  const SQL = await initSqlJs();
  const handle = makeHandler(SQL, new MemoryStore(), {
    SANDBOX: "true",
    FEATURE_PRICE_PI: "1",
    FEATURE_DAYS: "7",
    PI_API_BASE: "https://pi.test",
    PI_API_KEY: "test-key",
    VALIDATION_KEY: "abc123",
  });
  return {
    dispatchFetch: (url, init) => handle(new Request(url, init)),
    dispose: async () => vi.unstubAllGlobals(),
  };
});

import { describe, expect, it } from "vitest";
describe("Netlify blob storage", () => {
  it("keeps both writes when two requests save at the same time", async () => {
    const SQL = await initSqlJs();
    const store = new MemoryStore();
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => fakePi(new Request(input, init)));
    const handle = makeHandler(SQL, store, { PI_API_BASE: "https://pi.test", PI_API_KEY: "test-key" });
    const signin = (t: string) =>
      handle(new Request("https://app.test/api/auth/signin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accessToken: t }),
      }));
    await signin("tok-carol"); // creates the database
    const [a, b] = await Promise.all([signin("tok-alice"), signin("tok-bob")]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const board = await (await handle(new Request("https://app.test/api/leaderboard"))).json();
    expect(board.totals.testers ?? board.testers.length).toBeGreaterThanOrEqual(0);
    const db = new SQL.Database(new Uint8Array((await store.getWithMetadata("crowdcheck.sqlite"))!.data));
    expect(db.exec("SELECT COUNT(*) FROM users")[0].values[0][0]).toBe(3);
    vi.unstubAllGlobals();
  });
});
