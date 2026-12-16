import { PiApiError, PiClient, type PiPayment } from "./pi";
import { signSession, verifySession, type Session } from "./session";

export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  SANDBOX: string;
  FEATURE_PRICE_PI: string;
  FEATURE_DAYS: string;
  PI_API_BASE: string;
  PI_API_KEY: string;
  SESSION_SECRET: string;
  VALIDATION_KEY?: string;
}

const CATEGORIES = [
  "social",
  "marketplace",
  "games",
  "finance",
  "education",
  "tools",
  "lifestyle",
  "other",
] as const;
const KINDS = ["bug", "idea", "praise"] as const;
const STATUSES = ["open", "confirmed", "fixed", "wontfix"] as const;
const MAX_APPS_PER_USER = 3;
const MAX_REPORTS_PER_DAY = 20;
const HELPFUL_POINTS = 3;
const SESSION_DAYS = 14;

class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

const nowSec = () => Math.floor(Date.now() / 1000);

function str(v: unknown, field: string, min: number, max: number): string {
  if (typeof v !== "string") throw new HttpError(400, "invalid_field", `${field} is required`);
  const s = v.trim();
  if (s.length < min || s.length > max)
    throw new HttpError(400, "invalid_field", `${field} must be ${min}-${max} characters`);
  return s;
}

function oneOf<T extends string>(v: unknown, list: readonly T[], field: string): T {
  if (typeof v !== "string" || !(list as readonly string[]).includes(v))
    throw new HttpError(400, "invalid_field", `${field} must be one of ${list.join(", ")}`);
  return v as T;
}

function httpsUrl(v: unknown): string {
  const s = str(v, "url", 10, 300);
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new HttpError(400, "invalid_field", "url must be a valid https URL");
  }
  if (u.protocol !== "https:") throw new HttpError(400, "invalid_field", "url must start with https://");
  return u.toString();
}

async function body(req: Request): Promise<Record<string, unknown>> {
  try {
    const b = await req.json();
    if (b && typeof b === "object") return b as Record<string, unknown>;
  } catch {
    /* fallthrough */
  }
  throw new HttpError(400, "invalid_json");
}

async function optionalSession(req: Request, env: Env): Promise<Session | null> {
  const h = req.headers.get("Authorization") ?? "";
  if (!h.startsWith("Bearer ")) return null;
  return verifySession(h.slice(7), env.SESSION_SECRET);
}

async function requireSession(req: Request, env: Env): Promise<Session> {
  const s = await optionalSession(req, env);
  if (!s) throw new HttpError(401, "sign_in_required");
  return s;
}

function pi(env: Env) {
  return new PiClient(env.PI_API_BASE, env.PI_API_KEY);
}

// ---------- apps ----------

const APP_COLUMNS = `a.id, a.name, a.url, a.tagline, a.description, a.category, a.test_focus,
  a.featured_until, a.created_at, a.owner_uid, u.username AS owner_username,
  (SELECT COUNT(*) FROM reports r WHERE r.app_id = a.id) AS report_count,
  (SELECT COUNT(*) FROM reports r WHERE r.app_id = a.id AND r.status = 'fixed') AS fixed_count,
  (SELECT ROUND(AVG(r.rating), 1) FROM reports r WHERE r.app_id = a.id AND r.rating IS NOT NULL) AS avg_rating,
  (SELECT MAX(r.created_at) FROM reports r WHERE r.app_id = a.id) AS last_report_at`;

async function listApps(env: Env, url: URL) {
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 60);
  const category = url.searchParams.get("category") ?? "";
  const where = ["a.hidden = 0"];
  const params: unknown[] = [];
  if (q) {
    where.push("(a.name LIKE ? OR a.tagline LIKE ?)");
    params.push(`%${q}%`, `%${q}%`);
  }
  if ((CATEGORIES as readonly string[]).includes(category)) {
    where.push("a.category = ?");
    params.push(category);
  }
  const now = nowSec();
  const rows = await env.DB.prepare(
    `SELECT ${APP_COLUMNS} FROM apps a JOIN users u ON u.uid = a.owner_uid
     WHERE ${where.join(" AND ")}
     ORDER BY (a.featured_until > ?) DESC, COALESCE(last_report_at, a.created_at) DESC
     LIMIT 100`,
  )
    .bind(...params, now)
    .all();
  return { apps: rows.results.map((a) => ({ ...a, featured: Number(a.featured_until) > now })) };
}

async function getApp(env: Env, id: number, session: Session | null) {
  const app = await env.DB.prepare(
    `SELECT ${APP_COLUMNS} FROM apps a JOIN users u ON u.uid = a.owner_uid WHERE a.id = ? AND a.hidden = 0`,
  )
    .bind(id)
    .first();
  if (!app) throw new HttpError(404, "not_found");
  const reports = await env.DB.prepare(
    `SELECT r.id, r.kind, r.title, r.body, r.rating, r.device, r.status, r.helpful, r.dev_reply, r.upvotes,
            r.created_at, u.username AS author, u.helpful_points AS author_points,
            ${session ? "EXISTS(SELECT 1 FROM votes v WHERE v.report_id = r.id AND v.uid = ?)" : "0"} AS voted
     FROM reports r JOIN users u ON u.uid = r.author_uid
     WHERE r.app_id = ?
     ORDER BY CASE r.status WHEN 'open' THEN 0 WHEN 'confirmed' THEN 1 ELSE 2 END, r.upvotes DESC, r.created_at DESC
     LIMIT 300`,
  )
    .bind(...(session ? [session.uid, id] : [id]))
    .all();
  const now = nowSec();
  return {
    app: { ...app, featured: Number(app.featured_until) > now, is_owner: session?.uid === app.owner_uid },
    reports: reports.results.map((r) => ({ ...r, voted: Boolean(r.voted), helpful: Boolean(r.helpful) })),
  };
}

async function createApp(env: Env, s: Session, b: Record<string, unknown>) {
  const name = str(b.name, "name", 2, 40);
  const url = httpsUrl(b.url);
  const tagline = str(b.tagline, "tagline", 5, 80);
  const description = str(b.description, "description", 20, 1000);
  const category = oneOf(b.category, CATEGORIES, "category");
  const testFocus = typeof b.test_focus === "string" ? b.test_focus.trim().slice(0, 300) : "";
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM apps WHERE owner_uid = ? AND hidden = 0")
    .bind(s.uid)
    .first<{ n: number }>();
  if ((count?.n ?? 0) >= MAX_APPS_PER_USER) throw new HttpError(429, "too_many_apps", "You can list up to 3 apps");
  const res = await env.DB.prepare(
    `INSERT INTO apps (owner_uid, name, url, tagline, description, category, test_focus, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  )
    .bind(s.uid, name, url, tagline, description, category, testFocus, nowSec())
    .first<{ id: number }>();
  return { id: res!.id };
}

async function ownedApp(env: Env, id: number, s: Session) {
  const app = await env.DB.prepare("SELECT id, owner_uid FROM apps WHERE id = ? AND hidden = 0")
    .bind(id)
    .first<{ id: number; owner_uid: string }>();
  if (!app) throw new HttpError(404, "not_found");
  if (app.owner_uid !== s.uid) throw new HttpError(403, "not_owner");
  return app;
}

async function updateApp(env: Env, s: Session, id: number, b: Record<string, unknown>) {
  await ownedApp(env, id, s);
  await env.DB.prepare(
    `UPDATE apps SET name = ?, url = ?, tagline = ?, description = ?, category = ?, test_focus = ? WHERE id = ?`,
  )
    .bind(
      str(b.name, "name", 2, 40),
      httpsUrl(b.url),
      str(b.tagline, "tagline", 5, 80),
      str(b.description, "description", 20, 1000),
      oneOf(b.category, CATEGORIES, "category"),
      typeof b.test_focus === "string" ? b.test_focus.trim().slice(0, 300) : "",
      id,
    )
    .run();
  return { ok: true };
}

// ---------- reports ----------

async function createReport(env: Env, s: Session, appId: number, b: Record<string, unknown>) {
  const app = await env.DB.prepare("SELECT owner_uid FROM apps WHERE id = ? AND hidden = 0")
    .bind(appId)
    .first<{ owner_uid: string }>();
  if (!app) throw new HttpError(404, "not_found");
  if (app.owner_uid === s.uid) throw new HttpError(403, "own_app", "You can't review your own app");
  const kind = oneOf(b.kind, KINDS, "kind");
  const title = str(b.title, "title", 4, 100);
  const text = str(b.body, "body", 10, 2000);
  let rating: number | null = null;
  if (b.rating !== undefined && b.rating !== null && b.rating !== "") {
    rating = Number(b.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5)
      throw new HttpError(400, "invalid_field", "rating must be 1-5");
  }
  const device = typeof b.device === "string" ? b.device.trim().slice(0, 80) : "";
  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM reports WHERE author_uid = ? AND created_at > ?")
    .bind(s.uid, nowSec() - 86400)
    .first<{ n: number }>();
  if ((recent?.n ?? 0) >= MAX_REPORTS_PER_DAY)
    throw new HttpError(429, "slow_down", "Daily limit reached, please come back tomorrow");
  const r = await env.DB.prepare(
    `INSERT INTO reports (app_id, author_uid, kind, title, body, rating, device, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  )
    .bind(appId, s.uid, kind, title, text, rating, device, nowSec())
    .first<{ id: number }>();
  return { id: r!.id };
}

async function toggleVote(env: Env, s: Session, reportId: number) {
  const exists = await env.DB.prepare("SELECT 1 AS x FROM reports WHERE id = ?").bind(reportId).first();
  if (!exists) throw new HttpError(404, "not_found");
  const del = await env.DB.prepare("DELETE FROM votes WHERE report_id = ? AND uid = ?").bind(reportId, s.uid).run();
  let voted: boolean;
  if (del.meta.changes > 0) {
    voted = false;
  } else {
    await env.DB.prepare("INSERT INTO votes (report_id, uid) VALUES (?, ?)").bind(reportId, s.uid).run();
    voted = true;
  }
  const row = await env.DB.prepare(
    "UPDATE reports SET upvotes = (SELECT COUNT(*) FROM votes WHERE report_id = ?) WHERE id = ? RETURNING upvotes",
  )
    .bind(reportId, reportId)
    .first<{ upvotes: number }>();
  return { voted, upvotes: row?.upvotes ?? 0 };
}

async function respond(env: Env, s: Session, reportId: number, b: Record<string, unknown>) {
  const rep = await env.DB.prepare(
    `SELECT r.id, r.author_uid, r.helpful, a.owner_uid FROM reports r JOIN apps a ON a.id = r.app_id WHERE r.id = ?`,
  )
    .bind(reportId)
    .first<{ id: number; author_uid: string; helpful: number; owner_uid: string }>();
  if (!rep) throw new HttpError(404, "not_found");
  if (rep.owner_uid !== s.uid) throw new HttpError(403, "not_owner");
  const status = oneOf(b.status, STATUSES, "status");
  const reply = typeof b.reply === "string" ? b.reply.trim().slice(0, 1000) : "";
  const helpful = b.helpful === true ? 1 : 0;
  const stmts = [
    env.DB.prepare("UPDATE reports SET status = ?, dev_reply = ?, helpful = ? WHERE id = ?").bind(
      status,
      reply,
      helpful,
      reportId,
    ),
  ];
  const delta = (helpful - (rep.helpful ? 1 : 0)) * HELPFUL_POINTS;
  if (delta !== 0)
    stmts.push(
      env.DB.prepare("UPDATE users SET helpful_points = MAX(0, helpful_points + ?) WHERE uid = ?").bind(
        delta,
        rep.author_uid,
      ),
    );
  await env.DB.batch(stmts);
  return { ok: true };
}

// ---------- users ----------

async function signIn(env: Env, b: Record<string, unknown>) {
  const accessToken = str(b.accessToken, "accessToken", 4, 4000);
  let me;
  try {
    me = await pi(env).me(accessToken);
  } catch (e) {
    if (e instanceof PiApiError && e.status === 401) throw new HttpError(401, "invalid_token");
    throw e;
  }
  if (!me?.uid || !me?.username) throw new HttpError(401, "invalid_token");
  await env.DB.prepare(
    `INSERT INTO users (uid, username, created_at) VALUES (?, ?, ?)
     ON CONFLICT(uid) DO UPDATE SET username = excluded.username`,
  )
    .bind(me.uid, me.username, nowSec())
    .run();
  const token = await signSession(
    { uid: me.uid, username: me.username, exp: nowSec() + SESSION_DAYS * 86400 },
    env.SESSION_SECRET,
  );
  return { token, user: await profile(env, me.uid) };
}

async function profile(env: Env, uid: string) {
  const user = await env.DB.prepare("SELECT uid, username, helpful_points, created_at FROM users WHERE uid = ?")
    .bind(uid)
    .first();
  if (!user) throw new HttpError(401, "sign_in_required");
  const apps = await env.DB.prepare(
    `SELECT a.id, a.name, a.featured_until,
       (SELECT COUNT(*) FROM reports r WHERE r.app_id = a.id AND r.status = 'open') AS open_count
     FROM apps a WHERE a.owner_uid = ? AND a.hidden = 0 ORDER BY a.created_at DESC`,
  )
    .bind(uid)
    .all();
  const reports = await env.DB.prepare(
    `SELECT r.id, r.app_id, a.name AS app_name, r.kind, r.title, r.status, r.helpful, r.created_at
     FROM reports r JOIN apps a ON a.id = r.app_id WHERE r.author_uid = ? ORDER BY r.created_at DESC LIMIT 50`,
  )
    .bind(uid)
    .all();
  return { ...user, apps: apps.results, reports: reports.results };
}

async function leaderboard(env: Env) {
  const rows = await env.DB.prepare(
    `SELECT u.username, u.helpful_points,
       (SELECT COUNT(*) FROM reports r WHERE r.author_uid = u.uid) AS report_count,
       (SELECT COUNT(*) FROM reports r WHERE r.author_uid = u.uid AND r.status = 'fixed') AS fixed_count
     FROM users u WHERE u.helpful_points > 0 OR EXISTS(SELECT 1 FROM reports r WHERE r.author_uid = u.uid)
     ORDER BY u.helpful_points DESC, fixed_count DESC, report_count DESC LIMIT 25`,
  ).all();
  const totals = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM apps WHERE hidden = 0) AS apps,
            (SELECT COUNT(*) FROM reports) AS reports,
            (SELECT COUNT(*) FROM reports WHERE status = 'fixed') AS fixed`,
  ).first();
  return { testers: rows.results, totals };
}

// ---------- payments (user-to-app: feature an app) ----------

function price(env: Env) {
  return Number(env.FEATURE_PRICE_PI || "1");
}

async function validateFeaturePayment(env: Env, p: PiPayment, uid: string) {
  if (p.user_uid !== uid) throw new HttpError(403, "payment_user_mismatch");
  if (p.metadata?.purpose !== "feature") throw new HttpError(400, "unknown_purpose");
  const appId = Number(p.metadata?.appId);
  if (!Number.isInteger(appId)) throw new HttpError(400, "invalid_app");
  if (Math.abs(Number(p.amount) - price(env)) > 1e-7) throw new HttpError(400, "wrong_amount");
  await ownedApp(env, appId, { uid, username: "", exp: 0 });
  return appId;
}

async function approvePayment(env: Env, s: Session, b: Record<string, unknown>) {
  const paymentId = str(b.paymentId, "paymentId", 4, 200);
  const client = pi(env);
  const p = await client.getPayment(paymentId);
  const appId = await validateFeaturePayment(env, p, s.uid);
  if (p.status.cancelled || p.status.user_cancelled) throw new HttpError(409, "payment_cancelled");
  await env.DB.prepare(
    `INSERT INTO payments (payment_id, uid, purpose, app_id, amount, status, created_at)
     VALUES (?, ?, 'feature', ?, ?, 'approved', ?) ON CONFLICT(payment_id) DO NOTHING`,
  )
    .bind(paymentId, s.uid, appId, Number(p.amount), nowSec())
    .run();
  if (!p.status.developer_approved) await client.approve(paymentId);
  return { ok: true };
}

/** Completes a payment with Pi and grants the feature once. Safe to call repeatedly. */
async function finishPayment(env: Env, p: PiPayment, txid: string) {
  const row = await env.DB.prepare("SELECT status, app_id FROM payments WHERE payment_id = ?")
    .bind(p.identifier)
    .first<{ status: string; app_id: number }>();
  if (!row) throw new HttpError(404, "unknown_payment");
  if (row.status === "completed") return { ok: true, already: true };
  if (row.status === "cancelled") throw new HttpError(409, "payment_cancelled");
  if (p.transaction && p.transaction.txid !== txid) throw new HttpError(400, "txid_mismatch");
  const done = p.status.developer_completed ? p : await pi(env).complete(p.identifier, txid);
  if (!done.status.developer_completed && !done.status.transaction_verified)
    throw new HttpError(502, "not_verified");
  const days = Number(env.FEATURE_DAYS || "7");
  const now = nowSec();
  // Only the first caller flips approved -> completed, so the feature time is granted once.
  const flip = await env.DB.prepare(
    `UPDATE payments SET status = 'completed', txid = ?, completed_at = ? WHERE payment_id = ? AND status = 'approved'`,
  )
    .bind(txid, now, p.identifier)
    .run();
  if (flip.meta.changes > 0) {
    await env.DB.prepare(
      "UPDATE apps SET featured_until = MAX(featured_until, ?) + ? WHERE id = ?",
    )
      .bind(now, days * 86400, row.app_id)
      .run();
  }
  return { ok: true };
}

async function completePayment(env: Env, s: Session, b: Record<string, unknown>) {
  const paymentId = str(b.paymentId, "paymentId", 4, 200);
  const txid = str(b.txid, "txid", 4, 200);
  const p = await pi(env).getPayment(paymentId);
  if (p.user_uid !== s.uid) throw new HttpError(403, "payment_user_mismatch");
  return finishPayment(env, p, txid);
}

async function incompletePayment(env: Env, b: Record<string, unknown>) {
  const given = b.payment as { identifier?: unknown } | undefined;
  const paymentId = str(given?.identifier, "payment.identifier", 4, 200);
  // Never trust the client's copy: read the payment from Pi.
  const client = pi(env);
  const p = await client.getPayment(paymentId);
  const row = await env.DB.prepare("SELECT status FROM payments WHERE payment_id = ?")
    .bind(paymentId)
    .first<{ status: string }>();
  if (p.transaction?.txid) {
    if (!row) {
      // Approved by an earlier deployment or lost write: rebuild the record from Pi's data.
      const appId = await validateFeaturePayment(env, p, p.user_uid);
      await env.DB.prepare(
        `INSERT INTO payments (payment_id, uid, purpose, app_id, amount, status, created_at)
         VALUES (?, ?, 'feature', ?, ?, 'approved', ?) ON CONFLICT(payment_id) DO NOTHING`,
      )
        .bind(paymentId, p.user_uid, appId, Number(p.amount), nowSec())
        .run();
    }
    return finishPayment(env, p, p.transaction.txid);
  }
  // No blockchain transaction yet: release it so the user can start over.
  if (!p.status.cancelled) await client.cancel(paymentId);
  await env.DB.prepare("UPDATE payments SET status = 'cancelled' WHERE payment_id = ? AND status = 'approved'")
    .bind(paymentId)
    .run();
  return { ok: true, cancelled: true };
}

async function cancelledPayment(env: Env, s: Session, b: Record<string, unknown>) {
  const paymentId = str(b.paymentId, "paymentId", 4, 200);
  await env.DB.prepare(
    "UPDATE payments SET status = 'cancelled' WHERE payment_id = ? AND uid = ? AND status = 'approved'",
  )
    .bind(paymentId, s.uid)
    .run();
  return { ok: true };
}

// ---------- router ----------

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const m = req.method;
  let match: RegExpMatchArray | null;

  if (path === "/validation-key.txt") {
    if (!env.VALIDATION_KEY) return new Response("Not found", { status: 404 });
    return new Response(env.VALIDATION_KEY, { headers: { "Content-Type": "text/plain" } });
  }
  if (path === "/api/config" && m === "GET")
    return json({
      sandbox: env.SANDBOX === "true",
      featurePrice: price(env),
      featureDays: Number(env.FEATURE_DAYS || "7"),
      categories: CATEGORIES,
    });
  if (path === "/api/auth/signin" && m === "POST") return json(await signIn(env, await body(req)));
  if (path === "/api/me" && m === "GET") return json(await profile(env, (await requireSession(req, env)).uid));
  if (path === "/api/apps" && m === "GET") return json(await listApps(env, url));
  if (path === "/api/apps" && m === "POST")
    return json(await createApp(env, await requireSession(req, env), await body(req)), 201);
  if ((match = path.match(/^\/api\/apps\/(\d+)$/))) {
    const id = Number(match[1]);
    if (m === "GET") return json(await getApp(env, id, await optionalSession(req, env)));
    if (m === "PUT") return json(await updateApp(env, await requireSession(req, env), id, await body(req)));
  }
  if ((match = path.match(/^\/api\/apps\/(\d+)\/reports$/)) && m === "POST")
    return json(await createReport(env, await requireSession(req, env), Number(match[1]), await body(req)), 201);
  if ((match = path.match(/^\/api\/reports\/(\d+)\/vote$/)) && m === "POST")
    return json(await toggleVote(env, await requireSession(req, env), Number(match[1])));
  if ((match = path.match(/^\/api\/reports\/(\d+)\/respond$/)) && m === "POST")
    return json(await respond(env, await requireSession(req, env), Number(match[1]), await body(req)));
  if (path === "/api/leaderboard" && m === "GET") return json(await leaderboard(env));
  if (path === "/api/payments/approve" && m === "POST")
    return json(await approvePayment(env, await requireSession(req, env), await body(req)));
  if (path === "/api/payments/complete" && m === "POST")
    return json(await completePayment(env, await requireSession(req, env), await body(req)));
  if (path === "/api/payments/incomplete" && m === "POST") return json(await incompletePayment(env, await body(req)));
  if (path === "/api/payments/cancelled" && m === "POST")
    return json(await cancelledPayment(env, await requireSession(req, env), await body(req)));

  if (path.startsWith("/api/")) return json({ error: "not_found" }, 404);
  if (env.ASSETS) return env.ASSETS.fetch(req);
  return new Response("Not found", { status: 404 });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await route(req, env);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.code, message: e.message }, e.status);
      if (e instanceof PiApiError) {
        console.error(e.message);
        return json({ error: "pi_api_error", message: "Pi servers did not accept the request" }, 502);
      }
      console.error(e);
      return json({ error: "internal_error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
