// Crowdcheck frontend: a small hash-routed SPA. Browsing needs no sign-in (PiNet-friendly);
// Pi sign-in is asked for only when someone writes, votes, lists an app or pays.

type Json = any;

interface PiAuthResult {
  accessToken: string;
  user: { uid: string; username: string };
}
interface PiSdk {
  init(opts: { version: string; sandbox?: boolean }): void;
  authenticate(scopes: string[], onIncomplete: (p: Json) => void): Promise<PiAuthResult>;
  createPayment(
    data: { amount: number; memo: string; metadata: Record<string, unknown> },
    cb: {
      onReadyForServerApproval(id: string): void;
      onReadyForServerCompletion(id: string, txid: string): void;
      onCancel(id: string): void;
      onError(err: Error, payment?: Json): void;
    },
  ): void;
}
const piSdk = (): PiSdk | undefined => (window as unknown as { Pi?: PiSdk }).Pi;

const KIND_LABEL: Record<string, string> = { bug: "Bug", idea: "Idea", praise: "Praise" };
const STATUS_LABEL: Record<string, string> = {
  open: "Open",
  confirmed: "Confirmed",
  fixed: "Fixed",
  wontfix: "Won't fix",
};
const CATEGORY_LABEL: Record<string, string> = {
  social: "Social",
  marketplace: "Marketplace",
  games: "Games",
  finance: "Finance",
  education: "Education",
  tools: "Tools",
  lifestyle: "Lifestyle",
  other: "Other",
};

const state: {
  config: { sandbox: boolean; featurePrice: number; featureDays: number; categories: string[] } | null;
  token: string | null;
  me: Json | null;
  piReady: boolean;
} = { config: null, token: localStorage.getItem("cc_token"), me: null, piReady: false };

// ---------- tiny DOM helpers ----------

type Child = Node | string | number | null | undefined | false;
function h(tag: string, attrs: Record<string, unknown> = {}, ...children: (Child | Child[])[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else if (k === "class") el.className = String(v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const main = () => document.getElementById("main")!;

function fill(el: HTMLElement, ...children: (Child | Child[])[]) {
  el.replaceChildren(
    ...children
      .flat()
      .filter((c): c is Node | string | number => c !== null && c !== undefined && c !== false)
      .map((c) => (c instanceof Node ? c : String(c))),
  );
}

function ago(sec: number): string {
  const d = Math.max(0, Date.now() / 1000 - sec);
  if (d < 60) return "just now";
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
  return `${Math.floor(d / 86400)}d ago`;
}

// Crowdcheck never navigates away from itself (Pi Mainnet listing rules
// discourage external redirects). Testers copy the app's link and open it
// in Pi Browser themselves.
function appLinkBox(url: string): HTMLElement {
  const field = h("input", { class: "grow", readonly: true, value: url, "aria-label": "App link" }) as HTMLInputElement;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      field.select();
      document.execCommand("copy");
    }
    toast("Link copied. Open it in Pi Browser to test the app.");
  };
  return h(
    "div",
    { class: "linkbox" },
    h("div", { class: "muted small" }, "To test, open this link in Pi Browser"),
    h("div", { class: "row gap" }, field, h("button", { class: "btn small", type: "button", onclick: copy }, "Copy link")),
  );
}

function toast(msg: string, kind: "ok" | "error" = "ok") {
  const t = h("div", { class: `toast ${kind}`, role: "status" }, msg);
  document.body.append(t);
  setTimeout(() => t.remove(), 4200);
}

// ---------- API ----------

class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

async function api(path: string, opts: { method?: string; body?: unknown } = {}): Promise<Json> {
  const headers: Record<string, string> = {};
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(path, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && data.error === "sign_in_required") setToken(null);
    throw new ApiError(res.status, data.error ?? "error", data.message ?? "Something went wrong");
  }
  return data;
}

function setToken(t: string | null) {
  state.token = t;
  if (t) localStorage.setItem("cc_token", t);
  else {
    localStorage.removeItem("cc_token");
    state.me = null;
  }
  renderHeader();
}

// ---------- Pi SDK ----------

function onIncompletePaymentFound(payment: Json) {
  api("/api/payments/incomplete", { body: { payment } }).catch((e) => console.error("incomplete payment", e));
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

async function signIn(): Promise<boolean> {
  if (!piSdk() || !state.piReady) {
    showPiBrowserHint();
    return false;
  }
  try {
    const auth = await withTimeout(piSdk()!.authenticate(["username", "payments"], onIncompletePaymentFound), 30000);
    const r = await api("/api/auth/signin", { body: { accessToken: auth.accessToken } });
    setToken(r.token);
    state.me = r.user;
    renderHeader();
    toast(`Signed in as @${r.user.username}`);
    return true;
  } catch (e) {
    console.error(e);
    if ((e as Error).message === "timeout") showPiBrowserHint();
    else toast("Sign-in didn't finish. Please try again.", "error");
    return false;
  }
}

async function requireSignIn(): Promise<boolean> {
  if (state.token) return true;
  return signIn();
}

function showPiBrowserHint() {
  const dlg = h(
    "dialog",
    { class: "sheet", "aria-labelledby": "hint-title" },
    h("h2", { id: "hint-title" }, "Open Crowdcheck in Pi Browser"),
    h(
      "p",
      {},
      "You can browse every app and report here. To write a report, vote or list your own app, open Crowdcheck in Pi Browser and sign in with your Pi account.",
    ),
    h("button", { class: "btn primary", onclick: () => dlg.remove() }, "Got it"),
  ) as HTMLDialogElement;
  document.body.append(dlg);
  dlg.showModal();
}

function payToFeature(app: Json): Promise<boolean> {
  const cfg = state.config!;
  return new Promise((resolve) => {
    if (!piSdk()) {
      showPiBrowserHint();
      return resolve(false);
    }
    piSdk()!.createPayment(
      {
        amount: cfg.featurePrice,
        memo: `Feature ${app.name} on Crowdcheck for ${cfg.featureDays} days`,
        metadata: { purpose: "feature", appId: app.id },
      },
      {
        onReadyForServerApproval: (paymentId) => {
          api("/api/payments/approve", { body: { paymentId } }).catch((e) => {
            toast(e.message, "error");
            resolve(false);
          });
        },
        onReadyForServerCompletion: (paymentId, txid) => {
          api("/api/payments/complete", { body: { paymentId, txid } })
            .then(() => resolve(true))
            .catch((e) => {
              toast(e.message, "error");
              resolve(false);
            });
        },
        onCancel: (paymentId) => {
          api("/api/payments/cancelled", { body: { paymentId } }).catch(() => {});
          resolve(false);
        },
        onError: (err, payment) => {
          console.error(err, payment);
          if (payment) onIncompletePaymentFound(payment);
          toast("The payment didn't go through.", "error");
          resolve(false);
        },
      },
    );
  });
}

// ---------- header ----------

function renderHeader() {
  const slot = document.getElementById("account")!;
  slot.replaceChildren(
    state.token
      ? h(
          "a",
          { href: "#/me", class: "chip account" },
          state.me ? `@${state.me.username}` : "My page",
          state.me?.helpful_points ? h("span", { class: "pts" }, `★ ${state.me.helpful_points}`) : null,
        )
      : h("button", { class: "btn small", onclick: () => signIn().then((ok) => { if (ok) route(); }) }, "Sign in with Pi"),
  );
}

// ---------- views ----------

function stars(n: number | null | undefined) {
  if (!n) return null;
  return h("span", { class: "stars", "aria-label": `${n} out of 5` }, "★".repeat(Math.round(n)) + "☆".repeat(5 - Math.round(n)));
}

function appCard(a: Json) {
  return h(
    "a",
    { href: `#/app/${a.id}`, class: `card app-card${a.featured ? " featured" : ""}` },
    h(
      "div",
      { class: "row" },
      h("div", { class: "avatar", "aria-hidden": "true" }, String(a.name).slice(0, 1).toUpperCase()),
      h(
        "div",
        { class: "grow" },
        h("div", { class: "title" }, a.name, a.featured ? h("span", { class: "badge gold" }, "Featured") : null),
        h("div", { class: "muted" }, a.tagline),
      ),
    ),
    h(
      "div",
      { class: "meta" },
      h("span", { class: "chip" }, CATEGORY_LABEL[a.category] ?? a.category),
      h("span", {}, `${a.report_count} reports`),
      a.fixed_count ? h("span", { class: "ok" }, `${a.fixed_count} fixed`) : null,
      a.avg_rating ? h("span", {}, `★ ${a.avg_rating}`) : null,
    ),
  );
}

async function homeView() {
  const params = new URLSearchParams(location.hash.split("?")[1] ?? "");
  const q = params.get("q") ?? "";
  const category = params.get("category") ?? "";
  const [list, board] = await Promise.all([
    api(`/api/apps?${new URLSearchParams({ q, category })}`),
    api("/api/leaderboard"),
  ]);
  const t = board.totals;
  const search = h("input", {
    type: "search",
    placeholder: "Search apps",
    value: q,
    "aria-label": "Search apps",
  }) as HTMLInputElement;
  const go = (cat = category) => {
    const p = new URLSearchParams();
    if (search.value.trim()) p.set("q", search.value.trim());
    if (cat) p.set("category", cat);
    location.hash = `#/${p.toString() ? "?" + p : ""}`;
  };
  search.addEventListener("keydown", (e) => e.key === "Enter" && go());
  const featured = list.apps.filter((a: Json) => a.featured);
  const rest = list.apps.filter((a: Json) => !a.featured);
  fill(main(), 
    h(
      "section",
      { class: "hero" },
      h("h1", {}, "Pioneers test Pi apps.", h("br"), "Developers fix what matters."),
      h(
        "p",
        { class: "muted" },
        "Try an app, report a bug or an idea, and earn helpful points when the developer fixes it.",
      ),
      h(
        "div",
        { class: "stats" },
        h("div", {}, h("b", {}, t.apps), h("span", {}, "apps")),
        h("div", {}, h("b", {}, t.reports), h("span", {}, "reports")),
        h("div", {}, h("b", {}, t.fixed), h("span", {}, "fixed")),
      ),
      h("a", { class: "btn primary", href: "#/new" }, "List your app"),
    ),
    h(
      "div",
      { class: "filters" },
      search,
      h(
        "div",
        { class: "chips", role: "group", "aria-label": "Categories" },
        h("button", { class: `chip${!category ? " on" : ""}`, onclick: () => go("") }, "All"),
        (state.config?.categories ?? []).map((c) =>
          h("button", { class: `chip${category === c ? " on" : ""}`, onclick: () => go(c) }, CATEGORY_LABEL[c] ?? c),
        ),
      ),
    ),
    featured.length ? h("h2", {}, "Featured test rounds") : null,
    featured.map(appCard),
    h("h2", {}, featured.length ? "All apps" : "Apps waiting for testers"),
    rest.length
      ? rest.map(appCard)
      : h("p", { class: "empty" }, q || category ? "No apps match." : "No apps yet. Be the first to list yours."),
  );
}

function reportForm(app: Json, onDone: () => void) {
  let kind = "bug";
  let rating = 0;
  const kinds = h(
    "div",
    { class: "seg", role: "radiogroup", "aria-label": "Report type" },
    ["bug", "idea", "praise"].map((k) =>
      h(
        "button",
        {
          type: "button",
          role: "radio",
          "aria-checked": String(k === kind),
          class: k === kind ? "on" : "",
          onclick: (e: Event) => {
            kind = k;
            kinds.querySelectorAll("button").forEach((b) => {
              const on = b === e.currentTarget;
              b.classList.toggle("on", on);
              b.setAttribute("aria-checked", String(on));
            });
          },
        },
        KIND_LABEL[k],
      ),
    ),
  );
  const starRow = h(
    "div",
    { class: "star-input", role: "radiogroup", "aria-label": "Rating (optional)" },
    [1, 2, 3, 4, 5].map((n) =>
      h(
        "button",
        {
          type: "button",
          role: "radio",
          "aria-label": `${n} star${n > 1 ? "s" : ""}`,
          onclick: () => {
            rating = rating === n ? 0 : n;
            starRow.querySelectorAll("button").forEach((b, i) => (b.textContent = i < rating ? "★" : "☆"));
          },
        },
        "☆",
      ),
    ),
  );
  const title = h("input", { required: true, minlength: 4, maxlength: 100, placeholder: "Short summary" }) as HTMLInputElement;
  const bodyEl = h("textarea", {
    required: true,
    minlength: 10,
    maxlength: 2000,
    rows: 5,
    placeholder: "What did you do, what happened, what did you expect?",
  }) as HTMLTextAreaElement;
  const device = h("input", { maxlength: 80, placeholder: "e.g. Android 14, Pi Browser" }) as HTMLInputElement;
  const submit = h("button", { class: "btn primary", type: "submit" }, "Post report") as HTMLButtonElement;
  const form = h(
    "form",
    {
      class: "card form",
      onsubmit: async (e: Event) => {
        e.preventDefault();
        if (!(await requireSignIn())) return;
        submit.disabled = true;
        try {
          await api(`/api/apps/${app.id}/reports`, {
            body: { kind, title: title.value, body: bodyEl.value, rating: rating || null, device: device.value },
          });
          toast("Thanks! Your report is posted.");
          onDone();
        } catch (err) {
          toast((err as Error).message, "error");
        } finally {
          submit.disabled = false;
        }
      },
    },
    h("h3", {}, "Write a report"),
    kinds,
    h("label", {}, "Title", title),
    h("label", {}, "Details", bodyEl),
    h("div", { class: "two" }, h("label", {}, "Device (optional)", device), h("div", { class: "label" }, "Rating (optional)", starRow)),
    submit,
  );
  return form;
}

function respondForm(r: Json, onDone: () => void) {
  const status = h(
    "select",
    { "aria-label": "Status" },
    Object.entries(STATUS_LABEL).map(([v, l]) => h("option", { value: v, selected: v === r.status }, l)),
  ) as HTMLSelectElement;
  const reply = h("textarea", { rows: 2, maxlength: 1000, placeholder: "Reply to the tester (public)" }) as HTMLTextAreaElement;
  reply.value = r.dev_reply ?? "";
  const helpful = h("input", { type: "checkbox", checked: r.helpful }) as HTMLInputElement;
  return h(
    "form",
    {
      class: "respond",
      onsubmit: async (e: Event) => {
        e.preventDefault();
        try {
          await api(`/api/reports/${r.id}/respond`, {
            body: { status: status.value, reply: reply.value, helpful: helpful.checked },
          });
          toast("Saved");
          onDone();
        } catch (err) {
          toast((err as Error).message, "error");
        }
      },
    },
    h("div", { class: "two" }, status, h("label", { class: "check" }, helpful, "Helpful report (+3 points)")),
    reply,
    h("button", { class: "btn small", type: "submit" }, "Save reply"),
  );
}

function reportItem(r: Json, app: Json, refresh: () => void) {
  const vote = h(
    "button",
    {
      class: `vote${r.voted ? " on" : ""}`,
      "aria-pressed": String(r.voted),
      "aria-label": `Me too, ${r.upvotes} votes`,
      onclick: async () => {
        if (!(await requireSignIn())) return;
        try {
          const v = await api(`/api/reports/${r.id}/vote`, { body: {} });
          vote.classList.toggle("on", v.voted);
          vote.setAttribute("aria-pressed", String(v.voted));
          vote.querySelector("b")!.textContent = String(v.upvotes);
        } catch (err) {
          toast((err as Error).message, "error");
        }
      },
    },
    "▲",
    h("b", {}, r.upvotes),
  );
  return h(
    "article",
    { class: `card report kind-${r.kind}` },
    h(
      "div",
      { class: "row" },
      vote,
      h(
        "div",
        { class: "grow" },
        h(
          "div",
          { class: "meta" },
          h("span", { class: `badge k-${r.kind}` }, KIND_LABEL[r.kind]),
          h("span", { class: `badge s-${r.status}` }, STATUS_LABEL[r.status]),
          r.helpful ? h("span", { class: "badge gold" }, "Helpful") : null,
          stars(r.rating),
        ),
        h("h3", {}, r.title),
        h("p", { class: "pre" }, r.body),
        h(
          "div",
          { class: "muted small" },
          `@${r.author}`,
          r.author_points ? ` · ★ ${r.author_points}` : "",
          r.device ? ` · ${r.device}` : "",
          ` · ${ago(r.created_at)}`,
        ),
        r.dev_reply ? h("div", { class: "reply" }, h("b", {}, "Developer: "), r.dev_reply) : null,
        app.is_owner ? respondForm(r, refresh) : null,
      ),
    ),
  );
}

async function appView(id: number) {
  const { app, reports } = await api(`/api/apps/${id}`);
  document.title = `${app.name} · Crowdcheck`;
  let filter = "all";
  const list = h("div", { class: "reports" });
  const refresh = () => route();
  const drawList = () => {
    const shown = reports.filter((r: Json) =>
      filter === "all" ? true : filter === "open" ? r.status === "open" || r.status === "confirmed" : r.kind === filter,
    );
    list.replaceChildren(
      ...(shown.length
        ? shown.map((r: Json) => reportItem(r, app, refresh))
        : [h("p", { class: "empty" }, "Nothing here yet.")]),
    );
  };
  const tabs = h(
    "div",
    { class: "chips", role: "tablist" },
    [
      ["all", `All ${reports.length}`],
      ["open", "Open"],
      ["bug", "Bugs"],
      ["idea", "Ideas"],
      ["praise", "Praise"],
    ].map(([k, label]) =>
      h(
        "button",
        {
          role: "tab",
          class: `chip${k === filter ? " on" : ""}`,
          onclick: (e: Event) => {
            filter = k;
            tabs.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b === e.currentTarget));
            drawList();
          },
        },
        label,
      ),
    ),
  );
  drawList();
  const cfg = state.config!;
  const featureBtn = app.is_owner
    ? h(
        "div",
        { class: "card owner" },
        h("h3", {}, "Your app"),
        h(
          "p",
          { class: "muted" },
          app.featured
            ? `Featured until ${new Date(app.featured_until * 1000).toLocaleDateString()}. You can add more days.`
            : `Put your app at the top of Crowdcheck for ${cfg.featureDays} days so more testers find it.`,
        ),
        h(
          "div",
          { class: "row gap" },
          h(
            "button",
            {
              class: "btn primary",
              onclick: async (e: Event) => {
                const b = e.currentTarget as HTMLButtonElement;
                b.disabled = true;
                if (await payToFeature(app)) {
                  toast(`Featured for ${cfg.featureDays} more days`);
                  route();
                }
                b.disabled = false;
              },
            },
            `Feature for ${cfg.featurePrice} Pi`,
          ),
          h("a", { class: "btn", href: `#/edit/${app.id}` }, "Edit listing"),
        ),
      )
    : null;
  fill(main(), 
    h("a", { href: "#/", class: "back" }, "← All apps"),
    h(
      "section",
      { class: "card app-head" },
      h(
        "div",
        { class: "row" },
        h("div", { class: "avatar big", "aria-hidden": "true" }, String(app.name).slice(0, 1).toUpperCase()),
        h(
          "div",
          { class: "grow" },
          h("h1", {}, app.name, app.featured ? h("span", { class: "badge gold" }, "Featured") : null),
          h("div", { class: "muted" }, app.tagline),
          h("div", { class: "muted small" }, `by @${app.owner_username} · ${CATEGORY_LABEL[app.category] ?? app.category}`),
        ),
      ),
      h("p", { class: "pre" }, app.description),
      app.test_focus ? h("div", { class: "focus" }, h("b", {}, "Please test: "), app.test_focus) : null,
      h(
        "div",
        { class: "meta" },
        h("span", {}, `${app.report_count} reports`),
        h("span", { class: "ok" }, `${app.fixed_count} fixed`),
        app.avg_rating ? h("span", {}, `★ ${app.avg_rating}`) : null,
      ),
      appLinkBox(app.url),
    ),
    featureBtn,
    app.is_owner ? null : reportForm(app, refresh),
    h("h2", {}, "Reports"),
    tabs,
    list,
  );
}

async function appFormView(editId?: number) {
  if (!state.token) {
    fill(main(), 
      h(
        "section",
        { class: "card center" },
        h("h1", {}, "List your Pi app"),
        h("p", { class: "muted" }, "Sign in with Pi to list an app and start collecting feedback from real Pioneers. Listing is free."),
        h("button", { class: "btn primary", onclick: () => signIn().then((ok) => { if (ok) route(); }) }, "Sign in with Pi"),
      ),
    );
    return;
  }
  const existing = editId ? (await api(`/api/apps/${editId}`)).app : null;
  const field = (name: string, label: string, attrs: Record<string, unknown>, tag = "input") => {
    const el = h(tag, { name, ...attrs }) as HTMLInputElement;
    if (existing?.[name]) el.value = existing[name];
    return h("label", {}, label, el);
  };
  const category = h(
    "select",
    { name: "category", required: true },
    (state.config?.categories ?? []).map((c) =>
      h("option", { value: c, selected: existing?.category === c }, CATEGORY_LABEL[c] ?? c),
    ),
  );
  const form = h(
    "form",
    {
      class: "card form",
      onsubmit: async (e: Event) => {
        e.preventDefault();
        const data = Object.fromEntries(new FormData(form as HTMLFormElement).entries());
        try {
          if (existing) {
            await api(`/api/apps/${existing.id}`, { method: "PUT", body: data });
            location.hash = `#/app/${existing.id}`;
          } else {
            const r = await api("/api/apps", { body: data });
            toast("Your app is listed");
            location.hash = `#/app/${r.id}`;
          }
        } catch (err) {
          toast((err as Error).message, "error");
        }
      },
    },
    h("h1", {}, existing ? "Edit listing" : "List your Pi app"),
    field("name", "App name", { required: true, minlength: 2, maxlength: 40 }),
    field("url", "App link (https)", { required: true, type: "url", placeholder: "https://", maxlength: 300 }),
    field("tagline", "One-line pitch", { required: true, minlength: 5, maxlength: 80 }),
    field("description", "What it does", { required: true, minlength: 20, maxlength: 1000, rows: 4 }, "textarea"),
    h("label", {}, "Category", category),
    field(
      "test_focus",
      "What should testers try? (optional)",
      { maxlength: 300, rows: 2, placeholder: "e.g. the checkout flow on small phones" },
      "textarea",
    ),
    h("button", { class: "btn primary", type: "submit" }, existing ? "Save" : "List app for free"),
  );
  fill(main(), h("a", { href: "#/", class: "back" }, "← All apps"), form);
}

async function meView() {
  if (!state.token) {
    location.hash = "#/";
    return;
  }
  const me = await api("/api/me");
  state.me = me;
  renderHeader();
  fill(main(), 
    h(
      "section",
      { class: "card" },
      h("h1", {}, `@${me.username}`),
      h(
        "div",
        { class: "stats" },
        h("div", {}, h("b", {}, me.helpful_points), h("span", {}, "helpful points")),
        h("div", {}, h("b", {}, me.reports.length), h("span", {}, "reports")),
        h("div", {}, h("b", {}, me.reports.filter((r: Json) => r.status === "fixed").length), h("span", {}, "fixed")),
      ),
      h("button", { class: "btn small", onclick: () => { setToken(null); location.hash = "#/"; } }, "Sign out"),
    ),
    h("h2", {}, "My apps"),
    me.apps.length
      ? me.apps.map((a: Json) =>
          h("a", { href: `#/app/${a.id}`, class: "card line" }, h("span", { class: "grow" }, a.name), h("span", { class: "badge s-open" }, `${a.open_count} open`)),
        )
      : h("p", { class: "empty" }, h("a", { href: "#/new" }, "List your first app")),
    h("h2", {}, "My reports"),
    me.reports.length
      ? me.reports.map((r: Json) =>
          h(
            "a",
            { href: `#/app/${r.app_id}`, class: "card line" },
            h("span", { class: `badge k-${r.kind}` }, KIND_LABEL[r.kind]),
            h("span", { class: "grow" }, r.title, h("span", { class: "muted small" }, ` · ${r.app_name}`)),
            h("span", { class: `badge s-${r.status}` }, STATUS_LABEL[r.status]),
          ),
        )
      : h("p", { class: "empty" }, "No reports yet. Pick an app and try it out."),
  );
}

async function testersView() {
  const { testers } = await api("/api/leaderboard");
  fill(main(), 
    h("h1", {}, "Top testers"),
    h("p", { class: "muted" }, "Developers award 3 points for each report they mark as helpful."),
    testers.length
      ? h(
          "ol",
          { class: "card board" },
          testers.map((t: Json) =>
            h(
              "li",
              {},
              h("span", { class: "grow" }, `@${t.username}`),
              h("span", { class: "muted small" }, `${t.report_count} reports · ${t.fixed_count} fixed`),
              h("b", {}, `★ ${t.helpful_points}`),
            ),
          ),
        )
      : h("p", { class: "empty" }, "No testers yet."),
  );
}

// ---------- router ----------

async function route() {
  const hash = location.hash.replace(/^#/, "") || "/";
  const path = hash.split("?")[0];
  document.title = "Crowdcheck";
  document.querySelectorAll("nav a").forEach((a) =>
    a.classList.toggle("on", (a as HTMLAnchorElement).getAttribute("href") === `#${path}`),
  );
  try {
    let m: RegExpMatchArray | null;
    if ((m = path.match(/^\/app\/(\d+)$/))) await appView(Number(m[1]));
    else if (path === "/new") await appFormView();
    else if ((m = path.match(/^\/edit\/(\d+)$/))) await appFormView(Number(m[1]));
    else if (path === "/me") await meView();
    else if (path === "/testers") await testersView();
    else await homeView();
  } catch (e) {
    fill(main(), 
      h("section", { class: "card center" }, h("h1", {}, "Couldn't load this page"), h("p", { class: "muted" }, (e as Error).message), h("a", { class: "btn", href: "#/" }, "Back to apps")),
    );
  }
  window.scrollTo(0, 0);
}

async function boot() {
  state.config = await api("/api/config");
  if (piSdk()) {
    try {
      piSdk()!.init({ version: "2.0", sandbox: state.config!.sandbox });
      state.piReady = true;
    } catch (e) {
      console.error("Pi.init failed", e);
    }
  }
  renderHeader();
  if (state.token) {
    api("/api/me")
      .then((me) => {
        state.me = me;
        renderHeader();
      })
      .catch(() => {});
  }
  window.addEventListener("hashchange", route);
  await route();
}

boot();
