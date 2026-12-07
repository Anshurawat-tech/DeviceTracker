# FamilyCircle

A private, self-hostable **family live-location safety app**. One family server per household,
an invite code that is useless without the host's approval, and location rules that are
private by default: **the host is invisible to members until the host chooses otherwise.**

Real application, not a mockup — phone + password auth with hashed sessions, encrypted
coordinates at rest, a live map over WebSocket, three map modes, SOS, trusted contacts,
device management and an installable PWA.

```
┌─────────────┐   invite code    ┌──────────────┐   approval    ┌─────────────────┐
│  Host       │ ───────────────► │  Family      │ ────────────► │  Member sees    │
│  creates    │   FC-7N4K2       │  server      │   by host     │  live locations │
└─────────────┘                  └──────────────┘               └─────────────────┘
```

---

## Contents

- [Quick start](#quick-start)
- [Running it locally, in detail](#running-it-locally-in-detail)
- [What you get](#what-you-get)
- [Privacy model](#privacy-model)
- [Configuration](#configuration)
- [API reference](#api-reference)
- [Testing](#testing)
- [Deployment](#deployment)
- [Mobile app path](#mobile-app-path)
- [Known limits](#known-limits)

---

## Quick start

Requires **Node.js 20.11+** (uses the built-in `node:sqlite` driver for local development).

```bash
git clone <your-repo-url> familycircle
cd familycircle

npm install
cp .env.example .env          # optional in development — see the note below
npm run migrate               # creates data/familycircle.sqlite
npm start                     # http://localhost:8080
```

> **`.env` is optional for local development.** With no `.env` at all the app generates and
> persists a development session secret in `data/.dev-session-secret`, so `npm install &&
> npm run migrate && npm start` is genuinely enough. Create `.env` when you want to change
> ports, point at Postgres, add map keys or configure a notification provider.
>
> If you do copy `.env.example`, note that `COOKIE_SECURE` is intentionally **commented out** in
> that file. Secure cookies require HTTPS; leaving it `true` on `http://localhost` makes the
> browser silently drop the session cookie, so sign-in "succeeds" and then bounces you straight
> back to the login screen. The server warns about this at boot if you get it wrong.

Create the demo family (four people, an invite code and a waiting request):

```bash
npm run seed
```

Then open <http://localhost:8080> and sign in as the host:

| Role | Phone | Password |
| --- | --- | --- |
| Host | `+919876500001` | `FamilyCircle2024` |
| Member | `+919876500002` | `FamilyCircle2024` |
| Member | `+919876500003` | `FamilyCircle2024` |
| Member | `+919876500004` | `FamilyCircle2024` |
| Pending | `+919876500005` | `FamilyCircle2024` |

> Any 10-digit Indian number works without a country code — `9876543210` and `+91 98765 43210`
> resolve to the same account, so nobody accidentally ends up with two.

**Device location needs a secure context.** Browsers only expose `navigator.geolocation` on
`https://` or on `localhost`. To use the map from a phone on your LAN, put a TLS tunnel in front
of it (`cloudflared tunnel --url http://localhost:8080`, `ngrok http 8080`, or deploy — see
[Deployment](#deployment)).

---

## What you get

### Authentication
- Phone number is the account identifier. **No SMS OTP is required**, today or later.
- Password policy enforced on both sides: ≥ 8 characters, at least one letter and one number.
- Passwords stored with **scrypt** (`N=2^15, r=8, p=1`, 16-byte random salt) — never plaintext,
  never reversible. Verification is constant-time.
- Sessions are **random 256-bit tokens**; only the SHA-256 hash is stored server-side, so a
  database leak cannot be replayed as a login.
- Cookies are `HttpOnly`, `SameSite=Lax`, `Secure` in production, with a rolling idle expiry
  plus a hard absolute cap.
- Login errors are deliberately generic ("Incorrect phone number or password") and the
  unknown-account path performs a dummy hash to keep timing flat.
- Rate limits on login, signup, geocoding, location uploads and SOS.
- Every mutation carries a per-session **CSRF token** (double submit, verified in constant time).
- Origin allow-listing, strict security headers, and no `X-Powered-By`.

### Private family servers
- A host creates a server and receives an invite code like `FC-7N4K2`.
- Anyone with the code can **request** to join; **nothing is visible until the host approves.**
- The host can approve, revoke (access removed immediately, coordinates deleted) or remove
  (membership row deleted) any member.
- Invite codes can be rotated, which instantly invalidates the old code.
- One person may belong to several family servers and switch between them.

### Live location
- Continuous `watchPosition` sharing in four honest states: **live**, **paused**,
  **blocked** (permission denied) and **unavailable** (no fix / no geolocation API).
- Each position carries latitude, longitude, **accuracy radius in metres**, heading, speed,
  last-updated timestamp and an age in seconds.
- Reverse-geocoded address (road, colony/neighbourhood, city, postal code) with a
  server-side cache and a rate limit.
- Positions are encrypted at rest with AES-256-GCM before they touch the database.
- Updates stream to the right people over a WebSocket (`/ws`), re-checking each viewer's
  permission on every broadcast.

### Maps
Three switchable modes, all key-free by default and all configurable via env:

| Mode | Provider | Notes |
| --- | --- | --- |
| Street | OpenStreetMap raster tiles | Always available, no key |
| Satellite | Esri World Imagery | Attribution required, no key |
| 3D Buildings | MapLibre GL + OpenFreeMap `Liberty` style | Real extrusions, no key |

Tiles are **only** loaded from URLs in `/api/config`, never hard-coded in the client, so you
can point them at your own tile server. The service worker caches tiles cache-first for offline
last-known positions.

### Safety
- **SOS** creates a real alert visible to the whole family (live-pushed). With an SMS
  provider configured it **also texts every approved family member and the sender's own
  trusted contacts** — see [SMS notifications](#sms-notifications) below. Without one, it
  says plainly that the alert stayed in the app.
- Trusted contacts (encrypted phone numbers, up to 10).
- Alert history with resolve.

#### SMS notifications

Off by default. Nothing is sent and nothing is billed until you set `NOTIFY_PROVIDER`.

**textbee is the free option** and the one to use for a family app: it sends
through an Android phone you already own, with no card, no rented number and no
DLT registration. The free plan is 300 messages a month, 50 a day, one device,
to any country, with your own message text — and it sends from *your* SIM, so
replies reach your phone. The trade is that the phone has to stay on and
online; messages queue while it is asleep. Requires Android 7+.

The other two are not free, and neither can carry an SOS on its own: the Twilio
trial refuses custom message bodies (only its own templates), and Textbelt's
terms forbid life-safety use outright.

```bash
# textbee — free, through your own Android phone
NOTIFY_PROVIDER=textbee
NOTIFY_API_KEY=<key from your textbee dashboard>
NOTIFY_APP_URL=https://your-app.example

# Twilio — real delivery
NOTIFY_PROVIDER=twilio
NOTIFY_ACCOUNT_SID=ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
NOTIFY_API_KEY=<auth token, or an API key secret starting with SK>
NOTIFY_FROM=+14155238886          # your sender number, E.164
NOTIFY_APP_URL=https://your-app.example

# or Textbelt — one key, shared sender, small free quota
NOTIFY_PROVIDER=textbelt
NOTIFY_API_KEY=<textbelt key>
NOTIFY_APP_URL=https://your-app.example
```

What gets sent, and to whom:

| Event | Recipients |
| --- | --- |
| SOS raised | Approved family members (except the raiser), plus the raiser's own trusted contacts |
| Join request | The family host only — the one person who can approve it |

Guarantees worth knowing, because they are the point of the feature:

- **A number is texted once per event**, even if that person is both a member and a saved contact.
- **A bad number never blocks the others.** If one of five phones is malformed, four still ring.
- **"Sent" means a provider returned a message id.** Textbelt answers `200` with
  `success:false` for a bad key or an empty quota; that is reported as a failure, not a delivery.
- **A missing credential is not a silent failure.** `NOTIFY_PROVIDER=twilio` without a key
  fails at boot rather than at the moment someone presses SOS.
- **Phone numbers are masked in logs** (`+91••••••3210`).

An SMS is read on a lock screen with no browser context, so every message carries an
absolute link built from `NOTIFY_APP_URL` and opens the app on the right tab.

`NOTIFY_JOIN_REQUESTS=false` keeps join requests in-app only. `NOTIFY_SOS_RECIPIENTS`
adds comma-separated numbers that always receive an SOS, as a last resort for a family
with no numbers on file.

### Dashboard
Dark navy interface with six sections — **Overview, Live map, Members, Safety, Permissions,
Account settings** — plus toasts, modals, skeleton loaders, empty states and error states
throughout. Every button performs a real action.

### Website and entry flow

The link opens a marketing page, not a sign-in form. One route table decides where a
visitor lands, so the behaviour is testable rather than implied by CSS:

| URL | Session | Screen |
| --- | --- | --- |
| `/` | none | website |
| `/app` or `/app?mode=login\|signup` | none | sign-in form, on that tab |
| any | valid | dashboard |

- The website needs no API. If the backend is unreachable the page still renders; only
  `/app` shows the boot error, because the dashboard genuinely cannot start without config.
- The page reuses the app's design tokens (`public/styles/home.css`) and is readable
  before any JavaScript runs.
- It deliberately omits the reference site's "enter any number to locate" field and its
  trial funnel: this app cannot locate a number you were not approved to see, and there is
  no payment system behind a "start trial" button. The page says so in plain words, and
  `tests/entry-flow.test.mjs` keeps that copy honest.

### PWA
- Web app manifest, maskable icons, Apple touch icon.
- Service worker with an offline shell, network-first navigation, cache-first static assets,
  tile caching, and an explicit bypass for `/api/` and `/ws`.
- In-app install button that appears when the browser offers installation.

---

## Privacy model

This is the reason the app exists, so the rules are explicit:

| Viewer | Sees own location | Sees host location | Sees other members |
| --- | --- | --- | --- |
| Host (approved) | yes | — | yes |
| Member (approved), host hidden **(default)** | yes | **no** | yes |
| Member (approved), host visible | yes | yes | yes |
| Pending | no | no | no |
| Revoked | no | no | no |

- **The host is hidden from members by default.** Turning on *Host visibility* is an opt-in
  decision the host makes in Permissions.
- Pending and revoked users see an empty roster and **zero coordinates**, with an explanation
  of why, rather than a broken screen.
- Per-member overrides exist for `canShareLocation`, `canViewMembers` and `canViewHost`.
- Revoking access deletes stored coordinates in the same transaction.

---

## Running it locally, in detail

### The three commands that matter

```bash
npm install          # once
npm run migrate      # creates/updates the database (safe to re-run)
npm start            # http://localhost:8080
```

`npm run dev` runs the same server under `node --watch`, so it restarts when you edit a file.
There is no build step and no bundler — the browser loads the ES modules directly.

### Choosing a port

```bash
PORT=3000 npm start
```

Anything already exported into your shell wins over `.env`, so `PORT=3000 npm start` is the
quickest way to move it for one run.

### Using your own Postgres instead of SQLite

```bash
DATABASE_URL=postgres://user:pass@localhost:5432/familycircle npm run migrate
DATABASE_URL=postgres://user:pass@localhost:5432/familycircle npm start
```

No `.env` edit needed. Add `PG_SSL=false` for a local Postgres that has no TLS.

### Testing from your phone on the same Wi-Fi

The server already binds `0.0.0.0`, so it is reachable on your LAN:

```bash
# find your machine's address
hostname -I | awk '{print $1}'          # Linux
ipconfig getifaddr en0                  # macOS
```

Then open `http://<that-address>:8080` on the phone. **Everything works except the GPS**, because
browsers only expose `navigator.geolocation` in a *secure context* — `https://` or `localhost`.
Over plain `http://192.168.x.x` the app correctly reports the location state as **unavailable**.

To get real GPS on a phone, put a TLS tunnel in front of it:

```bash
cloudflared tunnel --url http://localhost:8080     # gives you an https://… URL
# or
ngrok http 8080
```

Open the HTTPS URL on the phone, allow location, and the map goes live.

### Resetting local data

```bash
rm -f data/familycircle.sqlite*    # stop the server first
npm run migrate
```

Sessions are stored server-side, so deleting the database signs every device out.

### Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Sign-in succeeds, then bounces back to login | `COOKIE_SECURE=true` over `http://`. Comment it out in `.env`, or use HTTPS. The server logs a warning at boot. |
| `EADDRINUSE` on start | Something else owns 8080. `PORT=3000 npm start`, or stop the other process. |
| Location state says **unavailable** | Not a secure context, or the browser has no geolocation. Use `localhost` or HTTPS. |
| Location state says **blocked** | Permission was denied — reset it in the browser's site settings, then reload. |
| Map is blank, tiles never load | **First run `npm run diag:map`.** It checks the CSP, the tile hosts, the vendored Leaflet/MapLibre files and the live map init in one pass. Only after it reports `Map layer is wired correctly` is an outbound network block to the tile host the likely cause. |
| Map blank in the console: `Refused to load the image … violates the Content-Security-Policy` | The CSP no longer permits the tile host. If you changed `MAP_TILE_URL`, `SATELLITE_TILE_URL` or `MAPLIBRE_STYLE_URL`, the policy follows those variables automatically — restart the server, don't hand-edit the header. A host you added elsewhere must be reachable over `https://` and declared as a full origin. |
| `Cannot find module 'node:sqlite'` | Node is older than 20.11. `node -v`, then upgrade. |
| `Invalid configuration: SESSION_SECRET …` | `NODE_ENV=production` without a `SESSION_SECRET`. Set one (see above). |
| Addresses never resolve | Nominatim is unreachable, or `GEOCODE_PROVIDER=none`. Coordinates still work; only the written address is missing. |
| `npm run seed` says the rate limit was reached | Default signup limit is 10/hour per IP. `RATE_SIGNUP_PER_HOUR=1000 npm start`, or wait. |

### Verifying your checkout

```bash
npm run verify        # static gates + 109 unit tests + 56 e2e + 18 DOM checks
npm run diag:map      # map-specific check against a running server
```

`npm run test:e2e`, `npm run test:ui` and `npm run diag:map` expect a server
already running on port 8080. `npm test` needs no running server: the CSP
contract in `tests/map-csp.test.mjs` boots its own throwaway instance on a random
port, so the policy is checked without any manual setup.

## Configuration

Copy `.env.example` to `.env`. Everything has a safe default except secrets.

### Required in production

```ini
NODE_ENV=production
SESSION_SECRET=<64+ random characters>
APP_ORIGIN=https://your-domain.example
ALLOWED_ORIGINS=https://your-domain.example
COOKIE_SECURE=true
DATABASE_URL=postgres://user:pass@host:5432/familycircle
```

Generate a secret with:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

### Database

| Value | Database |
| --- | --- |
| `DATABASE_URL` unset | Embedded SQLite at `data/familycircle.sqlite` (default, dev) |
| `DATABASE_URL=postgres://…` | PostgreSQL (recommended for production) |

Both dialects share one migration runner and identical schema semantics.

### Maps

| Variable | Used for |
| --- | --- |
| `MAP_TILE_URL` | OSM raster tile template |
| `SATELLITE_TILE_URL` / `SATELLITE_PROVIDER` | Esri World Imagery (or MapTiler/Mapbox) |
| `MAPLIBRE_STYLE_URL` / `MAPLIBRE_STYLE_NAME` | MapLibre style JSON (OpenFreeMap Liberty) |
| `MAPTILER_KEY` | Optional key for MapTiler-hosted styles |
| `MAP_TILE_ATTRIBUTION` / `SATELLITE_ATTRIBUTION` | Required attribution lines |

Tile/style URLs are served to the client through `GET /api/config`, so **no map key ever
appears in front-end source** — it stays server-side.

### Reverse geocoding

| Variable | Meaning |
| --- | --- |
| `GEOCODE_PROVIDER` | `nominatim` (default), `geoapify`, `maptiler`, `mapbox`, or `none` |
| `NOMINATIM_URL` | Nominatim base URL (point at your own instance for volume) |
| `GEOCODE_USER_AGENT` | Required politeness header for OSM's public instance |
| `GEOCODE_CACHE_TTL_SECONDS` | Server-side cache lifetime (default 300) |
| `GEOCODE_MIN_INTERVAL_MS` | Minimum spacing between upstream calls (default 1100) |

### Notifications (optional)

SOS deliberately does not pretend to send anything. To make it real:

```ini
NOTIFY_PROVIDER=twilio        # none | twilio | textbelt
NOTIFY_API_KEY=…
NOTIFY_FROM=+1…
NOTIFY_SOS_RECIPIENTS=+91…,+91…
```

With `NOTIFY_PROVIDER=none` (the default) the UI shows *"Demo mode — no SMS was sent because no
notification provider is configured."*

### Rate limits

All overridable: `RATE_LOGIN_ATTEMPTS`, `RATE_LOGIN_WINDOW_MS`, `RATE_SIGNUP_PER_HOUR`,
`RATE_GLOBAL_PER_MINUTE`, `RATE_GEOCODE_PER_MINUTE`, `RATE_LOCATION_PER_MINUTE`,
`RATE_SOS_PER_HOUR`.

> The default signup limit is **10 accounts per hour per IP**. That is deliberately tight for
> production; it will also throttle repeated `npm run seed` runs.

---

## API reference

All endpoints are JSON. Authenticated endpoints use the `fc_session` cookie; every
state-changing request must also echo the `fc_csrf` token in an `X-CSRF-Token` header.

Errors always look like this:

```json
{ "error": { "code": "INVALID_CREDENTIALS", "message": "Incorrect phone number or password. Please try again.",
             "details": {} }, "requestId": "9f2c…" }
```

### Auth

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/auth/signup` | Create an account. `{name, phone, password, confirmPassword}` → `201 {user, csrfToken, session}` |
| `POST` | `/api/auth/login` | Sign in → `200 {user, csrfToken, session}` |
| `POST` | `/api/auth/logout` | Destroy this session server-side |
| `GET` | `/api/auth/me` | Current user, or `401` |
| `POST` | `/api/auth/password` | Change password (requires current password; revokes other sessions) |

### Family servers

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/family/create` | `{name}` → `201 {familyId, inviteCode, state}` |
| `POST` | `/api/family/join` | `{inviteCode}` → `201 {familyId, memberId, status:"pending"}` |
| `POST` | `/api/family/approve` | Host approves. `{familyId, memberId}` |
| `POST` | `/api/family/revoke` | Host revokes and deletes stored coordinates |
| `GET` | `/api/family/state` | Everything the dashboard needs for one server |
| `GET` | `/api/family/members` | Approved roster |
| `DELETE` | `/api/family/member` | Remove a membership. Body `{familyId, memberId}` |
| `PATCH` | `/api/family/settings` | `{hostVisible, memberVisibility}` |
| `PATCH` | `/api/family/member` | Per-member permission overrides |
| `POST` | `/api/family/invite/rotate` | New invite code, old one dies |
| `GET` | `/api/family/permissions` | Permission matrix for the host |

### Location

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/location` | Upload a position. `{latitude, longitude, accuracy?, heading?, speed?}` |
| `GET` | `/api/locations` | Only the coordinates this viewer may see, plus `hidden[]` reasons |
| `GET` | `/api/locations/history?memberId=` | A member's last 24 hours, oldest first, plus a summary |
| `DELETE` | `/api/location` | Stop sharing and delete my stored coordinates *and* my trail |
| `GET` | `/api/geocode/reverse?lat=&lng=` | Cached reverse geocode |

#### The 24-hour trail

Every accepted upload is also appended to `location_history`, which is what the
map draws when someone taps **24h** on a member card. The rules are deliberate:

- **A point is kept only if it is ≥20 m from the last one, or ≥5 minutes have
  passed.** A fixed phone reports its position every 8 seconds; without this the
  table would hold ten thousand near-identical rows a day and the drawn line
  would be a scribble. The 5-minute floor means a stationary person still leaves
  proof of being somewhere.
- **Nothing older than 24 hours is kept.** The window is enforced on write *and*
  on read, so a table nobody is uploading to still cannot drift past a day. There
  is no cron job to trust — a schedule that silently stopped would turn a
  clear privacy promise into an unlogged retention of months.
- **Visibility is the live pin's.** `locationVisibility()` decides both. If the
  host hid their position, a member turned sharing off, or the viewer is pending
  or revoked, the trail is invisible with the same reason code. History is more
  revealing than a single fix, so anything that hides the pin must hide this.
- **Revoke and remove erase it.** A revoked member's trail is deleted rather than
  left to age out; a re-approved member starts with a clean one.
- **`DELETE /api/location` clears it**, because "stop sharing" that leaves a day
  of movement readable is not stopping.
- Responses are `Cache-Control: no-store`, and at most 2,000 points are returned
  per read, with `truncated: true` rather than a silently partial line.

### Safety & account

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/safety/sos` | Raise an SOS alert (demo unless a provider is configured) |
| `GET` | `/api/safety/alerts` | Open + recent alerts |
| `POST` | `/api/safety/alerts/:id/resolve` | Resolve |
| `GET/POST/DELETE` | `/api/safety/contacts[/:id]` | Trusted contacts |
| `GET` | `/api/account/sessions` | Devices signed in |
| `DELETE` | `/api/account/sessions/:id` | Sign one device out |
| `POST` | `/api/account/sessions/revoke-all` | Sign out all other devices |
| `PATCH` | `/api/profile` | Change display name |
| `GET` | `/api/health` | Liveness + database + realtime + migrations |
| `GET` | `/api/config` | Public, secret-free client configuration |

### WebSocket `/ws`

Connected with the same session cookie. The server sends `hello` and subscribes you to your
family automatically.

```jsonc
// client → server
{ "type": "subscribe", "familyId": "fam_…" }
{ "type": "ping" }

// server → client
{ "type": "hello", "user": {…} }
{ "type": "location:update", "memberId": "mem_…", "location": { latitude, longitude, accuracy, updatedAt } }
{ "type": "presence", "online": ["usr_…"] }
{ "type": "family:updated", "reason": "member.approved" }
{ "type": "alert:new", "alert": {…} }
{ "type": "access:revoked" }
{ "type": "pong" }
```

Permissions are re-evaluated per broadcast, so a revoked member stops receiving the moment the
revocation commits.

---

## Testing

The project ships four independent layers, all runnable locally:

```bash
npm test              # 81 unit/integration tests (node:test + real HTTP)
npm run test:e2e      # 56 checks against a running server (two real users)
npm run test:ui       # boots the real front end in a headless DOM (18 checks)
npm run verify        # everything above, plus static analysis
```

| Script | What it proves |
| --- | --- |
| `npm test` | Auth, hashing, cookies, CSRF, rate limits, invites, approvals, revocation, the privacy matrix, encryption at rest, WebSocket auth, SOS, PWA assets — on an isolated database |
| `npm run test:e2e` | The whole product flow against the live process: signup → create family → invite → approve → live location over WebSocket → host-visibility toggle → revoke → SOS |
| `npm run test:ui` | `public/index.html` + the real ES modules in jsdom: boot, tab switching, a real signup through the form, and navigation across all six sections |
| `npm run check:ui` | Every icon exists in the sprite, every `getElementById` target is created, every `data-action` has a handler, and every client REST call matches a server route |
| `npm run check:imports` | Every named ES import is actually exported |
| `npm run check:css` | Every class used in markup has a CSS rule (catches unstyled UI) |

`npm run test:ui` needs `jsdom` (`npm i -D jsdom`) and a server already running.

### Manual QA checklist

1. Sign up with a weak password → rejected with a specific reason.
2. Sign up properly → land on the dashboard, session survives a refresh.
3. Create a family → note the `FC-XXXXX` code.
4. In a second browser profile, join with that code → see the "waiting for approval" state.
5. As host, approve → the member's roster appears without a reload.
6. Share location on both sides → pins move on the map within a few seconds.
7. Confirm the member **cannot** see the host, then enable *Host visibility* → they can.
8. Revoke the member → they immediately lose the roster, the map and sharing.
9. Raise an SOS → the alert appears for everyone; confirm the demo-mode notice.
10. Toggle street / satellite / 3D buildings.
11. Sign in on a second device → Account settings lists both; revoke one.

---

## Deployment

### Vercel

`vercel.json` and `api/index.js` are included and the deployment is ready to run; a
database and one secret are required before it is fully live.

**1. A Postgres database.** Not optional. Serverless has no persistent disk, so the
embedded SQLite file cannot work: every invocation would start from an empty schema and
accounts would vanish.

[![Deploy with Neon](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/Anshurawat-tech/DeviceTracker&env=SESSION_SECRET&envDescription=SESSION_SECRET%20must%20be%20a%20long%20random%20string&integration-store=vercel%2Fneon)

The button asks for `SESSION_SECRET`, creates a Neon database alongside the project, and
injects its connection variables — `.env.vercel-neon.example` lists the names it provides.

Prefer doing it by hand? **Project → Storage → Create Database → Neon** connects a database
to an existing project, with the same effect.

If you create the database somewhere else, set **either** of these in
**Project Settings → Environment Variables**:

| Variable | Notes |
| --- | --- |
| `DATABASE_URL` | The canonical name; an explicit value here always wins. |
| `POSTGRES_URL` | What a Vercel storage integration injects. |
| `POSTGRES_PRISMA_URL` / `POSTGRES_URL_NON_POOLING` | What the Neon integration injects. |

For a serverless deployment prefer the **pooled** connection string (the one with
`-pooler` in the host, or port `6543`): every invocation opens its own connection, and the
direct port runs out of slots under load.

Migrations run automatically on the first request of each instance. Many instances boot at
once, so they are serialised with a Postgres advisory lock — otherwise two cold starts would
both try to create the same tables and one would fail with a duplicate-key error.

Until a database is configured, the site loads normally and every API call returns:

```json
{ "error": { "code": "DATABASE_NOT_CONFIGURED", "message": "No Postgres database is configured for this deployment." } }
```

That is deliberate — a loud, specific 503 beats silently writing to a filesystem that
forgets everything.

To check the whole deployment path against a real database before shipping:

```bash
DATABASE_URL=postgres://… npm run verify:postgres
```

It drives the actual Vercel entrypoint (`api/index.js`) request by request and asserts the
schema is created, an account can sign up, the session survives into the next invocation, a
family can be created, and a duplicate signup is rejected.

**Check the deployment actually uses it.** The browser console will show
`DATABASE_NOT_CONFIGURED` until a deployment is built *after* the database was attached —
Vercel does not restart running deployments. Redeploy once (Project → Deployments → ⋯ →
Redeploy). If a deployment is somehow still unconfigured, the environment list in
**Settings → Environment Variables** confirms whether the store injected its variables at all.

**Deployment Protection must be off, or nobody can use the app.** With Vercel Authentication
enabled, the HTML is still served but every `/api/*` request redirects to a Vercel login page,
so the app reports "Cannot reach the server" for every visitor. Turn it off at
**Project → Settings → Deployment Protection → Vercel Authentication → Disabled** (this is a
team-level setting).

**2. `SESSION_SECRET` — any long random string** (`openssl rand -base64 48`). Required in
production; sessions cannot be signed without it.

`ALLOWED_ORIGINS` is filled in automatically from `VERCEL_URL`, so sign-in works on the
deployment's own domain without extra configuration. Add it only if you attach a custom
domain, e.g. `ALLOWED_ORIGINS=https://family.example.com`.

Build settings, if you are wiring the project up by hand rather than importing this repo:
build command `node scripts/build.js`, output directory `public`, no framework preset.
The build step is what copies Leaflet and MapLibre into `public/vendor` — without it the map
library 404s, because Vercel does not serve files out of `node_modules`.

**What is different on Vercel:** there is no WebSocket server in a serverless function, so
live push is unavailable. The client detects this and falls back to polling every 15
seconds, so locations still move between family members — just at polling latency instead of
instantly. For true realtime (and for a single-node deployment of your own), deploy on a
long-running host: Railway, Fly.io, Render or a VPS.

Deploy from the CLI or by importing the repo in the Vercel dashboard:

```bash
npm i -g vercel
vercel link
vercel env add DATABASE_URL production
vercel env add SESSION_SECRET production
vercel --prod
```

### Cloudflare

- **Pages** can host the static client (`public/`) behind the same domain.
- For the API + WebSocket, run the Node process on a container host (Fly.io, Railway, Render)
  and put Cloudflare in front for TLS, caching and DDoS protection.
- Ensure `wss://` is allowed by your proxy (WebSockets are enabled by default on Cloudflare).

### Supabase (Postgres)

1. Create a project and copy the connection string (use the **pooled** port for serverless,
   the direct port for a long-running server).
2. `DATABASE_URL=postgresql://postgres:[PASSWORD]@db.[PROJECT].supabase.co:5432/postgres`
3. Run `npm run migrate` once against that URL.

The schema uses portable SQL (TEXT ids, ISO timestamps, explicit indexes) and works on both
SQLite and Postgres without changes.

### Any VPS / Docker host

```bash
git clone … && cd familycircle
npm ci --omit=dev
cp .env.example .env       # fill in secrets, set NODE_ENV=production
npm run migrate
npm start                  # behind nginx/caddy for TLS
```

Front it with Caddy for automatic HTTPS:

```
family.example.com {
    reverse_proxy localhost:8080
}
```

> **TLS is mandatory in production.** `COOKIE_SECURE=true` sets the `Secure` flag, and browsers
> refuse geolocation on insecure origins.

### Database backups

- SQLite: copy `data/familycircle.sqlite` (stop the server first, or use `.backup`).
- Postgres: `pg_dump "$DATABASE_URL" > backup.sql`.

---

## Mobile app path

The structure is deliberately native-convertible:

- The client is a **static SPA** (`public/`) that talks to a versioned JSON API — nothing is
  rendered on the server.
- Auth is cookie-based for the browser; the API also returns a CSRF token in the body, so a
  native shell can adopt a bearer-token variant with a single middleware.
- **Capacitor** can wrap `public/` directly. `navigator.geolocation` is already abstracted in
  `public/js/geo.js`, so a Capacitor `@capacitor/geolocation` plugin can be swapped in there
  without touching the UI.
- Push notifications: the service worker already has `push` and `notificationclick` handlers;
  a native build would use FCM/APNs and the same `/api/safety` alert endpoints.

---

## Known limits

**Browser location is not a background tracker.** This is a browser and operating-system
restriction, not a bug:

- Location updates **stop when the browser tab is closed**, backgrounded on mobile, or when the
  OS suspends the browser. iOS Safari and Android Chrome both throttle or freeze background
  tabs.
- Locking the phone screen will usually stop updates.
- The map therefore shows the **last known position with a timestamp and age**, and members see
  "last updated 12 min ago" rather than a silently frozen pin.
- Truly continuous tracking requires a native app with a foreground service (Android) or
  background location entitlement (iOS) — see [Mobile app path](#mobile-app-path).
- Geolocation requires HTTPS. On `localhost` it works for development only.
- Reverse geocoding uses OpenStreetMap's public Nominatim when configured; respect its usage
  policy, or point `NOMINATIM_URL` at your own instance.
- SOS is an in-app alert. It is not a substitute for calling emergency services, and it sends
  no SMS until you configure a provider.

---

## Project layout

```
server/
  app.js              Express app: middleware, static, SPA fallback, errors
  index.js            HTTP + WebSocket bootstrap
  config.js           Environment parsing & validation
  migrate.js          Dual-dialect migration runner
  migrations/         sqlite/ and postgres/ 0001_init.sql
  lib/                crypto, db, errors, logger, ratelimit, security, validate
  services/           authService, familyService, permissions, geocode
  routes/             auth, family, locations, safety, account
  realtime.js         WebSocket hub, per-broadcast permission checks
public/
  index.html          App shell + SVG icon sprite
  styles/             Design system, self-hosted fonts
  js/                 api, store, ui, geo, realtime, data, maps, views, app, install
  sw.js               Service worker (offline shell, tile cache, push)
tests/                node:test suites (auth, family, locations)
tools/                static-check, check-imports, check-css, e2e-smoke, dom-smoke
scripts/seed-demo.js  Demo family seeder
scripts/build-icons.mjs  Regenerates every PWA icon from the brand tokens
```

## License

Private project. All rights reserved.
