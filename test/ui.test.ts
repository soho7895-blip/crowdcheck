// Runs the real frontend bundle (public/app.js) in jsdom against the real Worker (Miniflare),
// with a fake Pi SDK standing in for Pi Browser.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newPayment, payments, startWorker } from "./helpers";

let mf: Miniflare;
let appJs: string;
const html = readFileSync("public/index.html", "utf8").replace(/<script[^>]*src="[^"]*"[^>]*><\/script>/g, "");

beforeAll(async () => {
  execSync("node web/build.mjs");
  appJs = readFileSync("public/app.js", "utf8");
  mf = await startWorker();
});
afterAll(async () => {
  await mf?.dispose();
});

async function open(hash: string, opts: { piUser?: string; storage?: Record<string, string> } = {}) {
  const dom = new JSDOM(html, { url: `https://app.test/${hash}`, runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window as any;
  for (const [k, v] of Object.entries(opts.storage ?? {})) w.localStorage.setItem(k, v);
  w.fetch = (path: string, init: RequestInit) => mf.dispatchFetch(new URL(path, "https://app.test").toString(), init as any);
  w.scrollTo = () => {};
  const piLog: string[] = [];
  if (opts.piUser) {
    w.Pi = {
      init: (o: unknown) => piLog.push(`init ${JSON.stringify(o)}`),
      authenticate: async (scopes: string[]) => {
        piLog.push(`auth ${scopes.join(",")}`);
        return { accessToken: opts.piUser, user: { uid: "x", username: "x" } };
      },
      createPayment: (data: any, cb: any) => {
        piLog.push(`pay ${data.amount} ${JSON.stringify(data.metadata)}`);
        newPayment("pay-ui", "uid-carol", data.amount, data.metadata);
        cb.onReadyForServerApproval("pay-ui");
        const wait = setInterval(() => {
          if (payments["pay-ui"].status.developer_approved) {
            clearInterval(wait);
            payments["pay-ui"].transaction = { txid: "tx-ui", verified: true, _link: "" };
            payments["pay-ui"].status.transaction_verified = true;
            cb.onReadyForServerCompletion("pay-ui", "tx-ui");
          }
        }, 20);
      },
    };
  }
  w.eval(appJs);
  return { w, doc: w.document as Document, piLog };
}

async function until(fn: () => boolean, label: string, ms = 4000) {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const text = (doc: Document) => doc.getElementById("main")!.textContent ?? "";

function setValue(el: Element | null, v: string) {
  (el as HTMLInputElement).value = v;
}

describe("frontend", () => {
  let token = "";

  it("shows the empty home page without signing in or calling Pi.authenticate", async () => {
    const { doc, piLog } = await open("#/", { piUser: "tok-carol" });
    await until(() => text(doc).includes("Developers fix what matters"), "home");
    expect(text(doc)).toContain("No apps yet");
    expect(piLog).toEqual(['init {"version":"2.0","sandbox":true}']);
    expect(doc.getElementById("account")!.textContent).toContain("Sign in with Pi");
  });

  it("signs in with Pi and lists an app through the form", async () => {
    const { w, doc, piLog } = await open("#/new", { piUser: "tok-carol" });
    await until(() => text(doc).includes("Sign in with Pi to list"), "sign-in prompt");
    (doc.querySelector("main button.primary") as HTMLButtonElement).click();
    await until(() => text(doc).includes("App name"), "form");
    expect(piLog).toContain("auth username,payments");
    token = w.localStorage.getItem("cc_token");
    expect(token).toBeTruthy();
    const f = doc.querySelector("form")!;
    setValue(f.querySelector("[name=name]"), "Bakery Club");
    setValue(f.querySelector("[name=url]"), "https://bakery.example.com");
    setValue(f.querySelector("[name=tagline]"), "Order bread with Pi");
    setValue(f.querySelector("[name=description]"), "Pre-order fresh bread from local bakers and pay in Pi.");
    setValue(f.querySelector("[name=category]"), "lifestyle");
    f.dispatchEvent(new w.Event("submit", { cancelable: true }));
    await until(() => w.location.hash.startsWith("#/app/") && text(doc).includes("Feature for 1 Pi"), "app page");
    expect(text(doc)).toContain("Bakery Club");
    expect(text(doc)).not.toContain("Write a report"); // owners can't review themselves
  });

  it("features the app with a Pi payment", async () => {
    const { w, doc, piLog } = await open("#/app/1", { piUser: "tok-carol", storage: { cc_token: token } });
    await until(() => text(doc).includes("Feature for 1 Pi"), "owner box");
    const btn = [...doc.querySelectorAll("main button")].find((b) => b.textContent === "Feature for 1 Pi") as HTMLButtonElement;
    btn.click();
    await until(() => text(doc).includes("Featured until"), "featured");
    expect(piLog.some((l) => l.startsWith('pay 1 {"purpose":"feature","appId":1}'))).toBe(true);
    expect(payments["pay-ui"].status.developer_completed).toBe(true);
    expect(w.document.title).toContain("Bakery Club");
  });

  it("lets another Pioneer post a bug report, then the owner marks it fixed", async () => {
    const bob = await open("#/app/1", { piUser: "tok-bob" });
    await until(() => text(bob.doc).includes("Write a report"), "report form");
    const form = [...bob.doc.querySelectorAll("form")].find((f) => f.textContent?.includes("Write a report"))!;
    const inputs = form.querySelectorAll("input");
    setValue(inputs[0], "Pay button hidden");
    setValue(form.querySelector("textarea"), "On a small screen the pay button sits under the keyboard.");
    (form.querySelectorAll(".star-input button")[3] as HTMLButtonElement).click();
    form.dispatchEvent(new bob.w.Event("submit", { cancelable: true }));
    await until(() => text(bob.doc).includes("Pay button hidden"), "report listed");
    expect(text(bob.doc)).toContain("★★★★☆");

    const owner = await open("#/app/1", { piUser: "tok-carol", storage: { cc_token: token } });
    await until(() => text(owner.doc).includes("Save reply"), "respond form");
    const rf = owner.doc.querySelector("form.respond")!;
    setValue(rf.querySelector("select"), "fixed");
    setValue(rf.querySelector("textarea"), "Fixed, thank you!");
    (rf.querySelector("input[type=checkbox]") as HTMLInputElement).checked = true;
    rf.dispatchEvent(new owner.w.Event("submit", { cancelable: true }));
    await until(() => text(owner.doc).includes("Developer: Fixed, thank you!"), "reply shown");

    const board = await open("#/testers");
    await until(() => text(board.doc).includes("@bob"), "leaderboard");
    expect(text(board.doc)).toContain("★ 3");
  });

  it("asks people outside Pi Browser to open it there instead of failing", async () => {
    const { doc } = await open("#/app/1");
    await until(() => text(doc).includes("Write a report"), "page");
    const vote = doc.querySelector("button.vote") as HTMLButtonElement;
    // jsdom has no <dialog>.showModal; stub it to see the hint
    (doc.defaultView as any).HTMLDialogElement.prototype.showModal = function () {
      this.setAttribute("open", "");
    };
    vote.click();
    await until(() => !!doc.querySelector("dialog[open]"), "hint");
    expect(doc.querySelector("dialog")!.textContent).toContain("Open Crowdcheck in Pi Browser");
  });
});
