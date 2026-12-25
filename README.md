# Crowdcheck

**Pioneers test Pi apps. Developers fix what matters.**

Crowdcheck is a public feedback board for apps in the Pi ecosystem. Developers list an app and say what they
want tested. Pioneers try it and post bug reports, ideas and praise, and upvote the ones they hit too ("me too").
Developers reply, mark reports Confirmed / Fixed / Won't fix, and award **helpful points** to testers whose reports
helped. A **Top testers** board makes good testing visible.

Built for the [Pi Next Hackathon](https://minepi.com/pi-next/).

## How Pi is used

| Pi feature | Where |
| --- | --- |
| **Pi Authentication** (`Pi.authenticate(['username','payments'])`) | The only way to sign in. Asked for only when someone writes, votes, lists an app or pays. The server checks every access token with Pi's `/v2/me` before it issues its own session. |
| **Pi Payments** (user-to-app) | A developer can pay Pi to **feature** their app at the top of the board for 7 days (price is a setting, default 1 Pi). The server checks the payment with Pi (user, amount, purpose, app ownership) before it approves, and completes it with the blockchain txid. Interrupted payments are finished or cancelled from Pi's own record. |
| **PiNet friendly** | Every page can be read without signing in, so people outside Pi Browser can browse apps and reports. Pi sign-in starts only on an action. |

No email, phone, wallet address or other personal data is collected. See [`public/privacy.html`](public/privacy.html).

## Demo

- Video (1:47): [`docs/crowdcheck-demo.mp4`](docs/crowdcheck-demo.mp4). Recorded from a local build with sample data; Pi sign-in and payments are simulated in it, as the label in the video says.
- Screenshots: [`docs/previews/`](docs/previews/).

## Architecture

```
Pi Browser ──> API (src/worker.ts) ──> Pi Platform API (api.minepi.com/v2)
   │  static files (public/)          │
   │  SPA (web/src/app.ts)            └──> SQLite: users, apps, reports, votes, payments
```

The same API code runs on two hosts:

- **Netlify** (live deployment): `netlify/functions/api.mts` runs the API with SQLite (sql.js) kept in one Netlify Blob.
  Each write is saved with an ETag check and retried on conflict, so concurrent writes are never lost
  (`src/netlify-core.ts`, `src/sqlite-d1.ts`).
- **Cloudflare Workers + D1**: `wrangler.jsonc`, `scripts/deploy.sh`.

- `src/worker.ts`: JSON API and payment handling. `src/pi.ts`: Platform API client. `src/session.ts`: HMAC session tokens.
- `web/src/app.ts`: dependency-free TypeScript SPA (hash routes), bundled with esbuild to `public/app.js`.
- `migrations/`: SQLite schema (copied to `src/schema.ts` by `scripts/gen-schema.mjs`).

### API

| Method | Path | Auth | |
| --- | --- | --- | --- |
| GET | `/api/config` | – | sandbox flag, feature price/days, categories |
| POST | `/api/auth/signin` | – | `{accessToken}` from `Pi.authenticate`, verified with `/v2/me` |
| GET | `/api/apps?q=&category=` | – | featured first, then most recently active |
| POST / PUT | `/api/apps`, `/api/apps/:id` | ✓ | list (max 3 per developer) / edit own app |
| GET | `/api/apps/:id` | optional | app + reports |
| POST | `/api/apps/:id/reports` | ✓ | bug / idea / praise, optional 1–5 rating; owners can't review their own app |
| POST | `/api/reports/:id/vote` | ✓ | toggle "me too" |
| POST | `/api/reports/:id/respond` | owner | status, public reply, helpful (+3 points) |
| GET | `/api/me`, `/api/leaderboard` | ✓ / – | |
| POST | `/api/payments/{approve,complete,incomplete,cancelled}` | ✓ | Pi payment callbacks |
| GET | `/validation-key.txt` | – | Pi Developer Portal domain verification |

## Run it

```bash
npm install
npm test            # 14 tests: API + payments against a fake Pi Platform API, and the UI in jsdom
npm run dev         # local Worker + local D1 on http://localhost:8787
```

Put local secrets in `.dev.vars`:

```
PI_API_KEY=your-server-api-key
SESSION_SECRET=any-long-random-string
VALIDATION_KEY=key-from-developer-portal
```

To try sign-in and payments, register the app in the Pi Developer Portal (Pi Browser → `develop.pinet.com`),
set the development URL to `http://localhost:8787`, and open the Sandbox URL from the app checklist.

## Deploy on Netlify

1. Import the GitHub repository in Netlify. `netlify.toml` sets the build (`npm run build`, publish `public/`, functions in `netlify/functions`).
2. Add the environment variable `PI_API_KEY` (Developer Portal → your app → Settings → API key).
3. Put the domain validation key from the Developer Portal in `public/validation-key.txt`.

The session secret is generated on first use and kept in Netlify Blobs; set `SESSION_SECRET` to override it.

## Deploy on Cloudflare

GitHub Actions (`.github/workflows/ci.yml`) runs the tests on every push and deploys `main` to Cloudflare once these
repository secrets exist:

- `CLOUDFLARE_API_TOKEN` (template "Edit Cloudflare Workers", plus D1 edit) and `CLOUDFLARE_ACCOUNT_ID`
- `PI_API_KEY` (Developer Portal → your app → API Key)
- `VALIDATION_KEY` (Developer Portal → checklist → domain verification)

`scripts/deploy.sh` creates the D1 database on first run, applies migrations, deploys, and sets the secrets
(`SESSION_SECRET` is generated once). Pi Next takes Mainnet apps, so `SANDBOX` is `"false"`; set it to `"true"`
only when you point a Testnet app at this deployment and test through `sandbox.minepi.com`.

## Settings

| Var | Default | |
| --- | --- | --- |
| `SANDBOX` | `"false"` | passed to `Pi.init` |
| `FEATURE_PRICE_PI` | `"1"` | price of one feature period |
| `FEATURE_DAYS` | `"7"` | days per feature period (periods stack) |
| `PI_API_BASE` | `https://api.minepi.com` | |

## License

MIT
