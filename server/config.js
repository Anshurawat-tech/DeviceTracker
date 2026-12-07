/**
 * Central configuration. Everything is env-driven so no secret ever lands in source.
 * See .env.example for the full list of supported variables.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');

/*
 * Load `.env` from the project root before anything reads process.env.
 *
 * node:process.loadEnvFile (Node >= 20.12) parses quoting and `#` comments and
 * — crucially — never overwrites a variable that is already set. That gives the
 * precedence everyone expects: real environment variables (CI, Docker, `PORT=9000
 * npm start`) win over the file. A missing .env is normal in production, where
 * configuration comes from the platform.
 */
const ENV_FILE = process.env.FC_ENV_FILE || path.join(ROOT_DIR, '.env');
if (fs.existsSync(ENV_FILE) && typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(ENV_FILE);
  } catch (err) {
    // A broken .env should be loud, but must not take the process down before
    // the logger exists — surface it on stderr and let validateConfig() decide.
    console.error(`[config] could not read ${ENV_FILE}: ${err.message}`);
  }
}

export const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
export const DATA_DIR = process.env.DATA_DIR || path.join(ROOT_DIR, 'data');

const bool = (v, def = false) => {
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
};
const int = (v, def) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) ? n : def;
};

const NODE_ENV = process.env.NODE_ENV || 'development';
const IS_PROD = NODE_ENV === 'production';

// In development we persist a generated secret so sessions survive restarts.
// In production SESSION_SECRET is mandatory (see validateConfig()).
function devSecret() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const file = path.join(DATA_DIR, '.dev-session-secret');
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
    const secret = crypto.randomBytes(48).toString('base64url');
    fs.writeFileSync(file, secret, { mode: 0o600 });
    return secret;
  } catch {
    return crypto.randomBytes(48).toString('base64url');
  }
}

const sessionSecret = process.env.SESSION_SECRET || (IS_PROD ? '' : devSecret());

// Derive a dedicated 32-byte AES key. If LOCATION_ENCRYPTION_KEY is provided it must be
// 32 bytes base64/hex; otherwise we HKDF it from the session secret with a domain label.
function deriveEncryptionKey() {
  const raw = process.env.LOCATION_ENCRYPTION_KEY || '';
  if (raw) {
    let buf = null;
    if (/^[0-9a-fA-F]{64}$/.test(raw)) buf = Buffer.from(raw, 'hex');
    else {
      try { buf = Buffer.from(raw, 'base64'); } catch { buf = null; }
    }
    if (!buf || buf.length !== 32) {
      throw new Error('LOCATION_ENCRYPTION_KEY must be 32 bytes encoded as hex (64 chars) or base64.');
    }
    return buf;
  }
  if (!sessionSecret) throw new Error('SESSION_SECRET (or LOCATION_ENCRYPTION_KEY) is required.');
  return Buffer.from(crypto.hkdfSync('sha256', sessionSecret, 'familycircle-salt', 'location-encryption-v1', 32));
}

/*
 * Resolve the Postgres connection string.
 *
 * Every storage integration names its variable differently: a Neon store sets
 * POSTGRES_URL, Vercel Postgres sets POSTGRES_URL, Supabase sets POSTGRES_URL
 * plus a pooled pair, and Neon's Prisma helper adds POSTGRES_PRISMA_URL and
 * POSTGRES_URL_NON_POOLING. Reading only DATABASE_URL makes "Connect Store" in
 * the Vercel dashboard look like it did nothing at all — the deployment keeps
 * answering DATABASE_NOT_CONFIGURED while a perfectly good database sits there.
 *
 * DATABASE_URL stays first so an explicit override always beats whatever a
 * store injects. A value that is not a postgres:// URL is not considered here;
 * it still falls through to DATABASE_URL so sqlite: overrides keep working.
 */
export const DATABASE_URL_VARS = [
  'DATABASE_URL',
  'POSTGRES_URL', // Vercel Postgres, Neon, Supabase
  'POSTGRES_PRISMA_URL', // Neon, pooled
  'POSTGRES_URL_NON_POOLING', // Neon, direct connection
  'NEON_DATABASE_URL',
  'SUPABASE_DB_URL',
  'PG_URL',
];

export function resolveDatabaseUrl(env = process.env) {
  for (const key of DATABASE_URL_VARS) {
    const raw = String(env[key] || '').trim();
    if (/^postgres(ql)?:\/\//i.test(raw)) return { url: raw, variable: key };
  }
  const fallback = String(env.DATABASE_URL || '').trim();
  return { url: fallback, variable: fallback ? 'DATABASE_URL' : null };
}

const RESOLVED_DATABASE = resolveDatabaseUrl();

function parseOrigins() {
  const list = (process.env.ALLOWED_ORIGINS || process.env.APP_ORIGIN || '')
    .split(',')
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter(Boolean);
  // Vercel hands every deployment its own URL. Without this, a production deploy
  // would either fail validateConfig() (no allowlist) or 403 every sign-in
  // (allowlist present but wrong host). VERCEL_URL has no protocol.
  if (process.env.VERCEL_URL) list.push(`https://${process.env.VERCEL_URL}`);
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    list.push(`https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`);
  }
  return [...new Set(list)];
}

export const config = {
  env: NODE_ENV,
  isProd: IS_PROD,
  port: int(process.env.PORT, 8080),
  host: process.env.HOST || '0.0.0.0',
  trustProxy: bool(process.env.TRUST_PROXY, true),
  appName: 'FamilyCircle',
  version: '1.0.0',

  // Database: postgres://… uses pg, anything else falls back to the embedded SQLite engine.
  // `databaseUrl` is the resolved string; `databaseUrlVariable` names the variable
  // it came from so the deployment can say which one to fix.
  databaseUrl: RESOLVED_DATABASE.url,
  databaseUrlVariable: RESOLVED_DATABASE.variable,
  sqlitePath: process.env.SQLITE_PATH || path.join(DATA_DIR, 'familycircle.sqlite'),

  // Sessions & crypto
  sessionSecret,
  sessionPepper: process.env.SESSION_PEPPER || `fc-pepper:${sessionSecret}`,
  sessionTtlDays: Math.min(Math.max(int(process.env.SESSION_TTL_DAYS, 7), 1), 30),
  sessionAbsoluteTtlDays: Math.min(Math.max(int(process.env.SESSION_ABSOLUTE_TTL_DAYS, 30), 1), 90),
  sessionCookieName: process.env.SESSION_COOKIE_NAME || 'fc_session',
  cookieSecure: bool(process.env.COOKIE_SECURE, IS_PROD),
  cookieSameSite: (process.env.COOKIE_SAME_SITE || 'lax').toLowerCase(),
  csrfEnabled: bool(process.env.CSRF_ENABLED, true),
  passwordAlgo: (process.env.PASSWORD_HASH_ALGO || 'scrypt').toLowerCase(),
  scryptCost: Math.min(Math.max(int(process.env.SCRYPT_N, 32768), 16384), 1048576),
  encryptionKey: deriveEncryptionKey(),
  allowedOrigins: parseOrigins(),

  // Reverse geocoding
  geocode: {
    provider: (process.env.GEOCODE_PROVIDER || 'nominatim').toLowerCase(),
    apiKey: process.env.REVERSE_GEOCODING_API_KEY || process.env.GEOCODE_API_KEY || '',
    nominatimUrl: process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org',
    userAgent: process.env.GEOCODE_USER_AGENT || 'FamilyCircle/1.0 (self-hosted family safety app)',
    cacheTtlSeconds: Math.max(int(process.env.GEOCODE_CACHE_TTL_SECONDS, 300), 30),
    minIntervalMs: Math.max(int(process.env.GEOCODE_MIN_INTERVAL_MS, 1100), 0),
    timeoutMs: Math.max(int(process.env.GEOCODE_TIMEOUT_MS, 6000), 1000),
  },

  // Maps (all delivered to the browser by GET /api/config — keys stay server side)
  maps: {
    streetTileUrl: process.env.MAP_TILE_URL || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    streetAttribution: process.env.MAP_TILE_ATTRIBUTION || '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    satelliteTileUrl:
      process.env.SATELLITE_TILE_URL ||
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    satelliteAttribution:
      process.env.SATELLITE_ATTRIBUTION || 'Imagery &copy; Esri, Maxar, Earthstar Geographics',
    satelliteProvider: process.env.SATELLITE_PROVIDER || 'esri',
    mapTilerKey: process.env.MAPTILER_KEY || '',
    maplibreStyleUrl:
      process.env.MAPLIBRE_STYLE_URL ||
      (process.env.MAPTILER_KEY
        ? `https://api.maptiler.com/maps/streets-v2/style.json?key=${process.env.MAPTILER_KEY}`
        : 'https://tiles.openfreemap.org/styles/liberty'),
    maplibreStyleName: process.env.MAPLIBRE_STYLE_NAME || 'Liberty (OpenFreeMap)',
    defaultCenter: [30.3165, 78.0322], // Dehradun — only used before we have real coordinates
    defaultZoom: 13,
    geolocationTimeoutMs: int(process.env.GEOLOCATION_TIMEOUT_MS, 15000),
  },

  /**
   * Turn-by-turn routing for "take me to this person".
   *
   * The browser never talks to the routing engine. Two reasons: the OSRM demo
   * server exists for light testing and its usage policy rules out a shipped
   * app hammering it from every client, and routing a *pair* of positions
   * needs the proxy anyway to cache and to rate-limit. A self-hosted OSRM or
   * GraphHopper instance is a URL swap.
   *
   * `profiles` lists what the engine actually serves. The demo OSRM build has
   * only the car profile, and asking it for /foot returns a 400 rather than
   * quietly changing the mode — so the server probes once and the client is
   * told which profiles are real instead of guessing.
   */
  routing: {
    provider: (process.env.ROUTING_PROVIDER || 'osrm').toLowerCase(),
    baseUrl: (process.env.ROUTING_BASE_URL || 'https://router.project-osrm.org').replace(/\/$/, ''),
    // Walking is the default: family members are usually on foot and the
    // shortest footpath is not the shortest drive.
    defaultProfile: (process.env.ROUTING_PROFILE || 'foot').toLowerCase(),
    userAgent: process.env.ROUTING_USER_AGENT || 'FamilyCircle/1.0 (self-hosted family safety app)',
    timeoutMs: Math.max(int(process.env.ROUTING_TIMEOUT_MS, 7000), 1000),
    minIntervalMs: Math.max(int(process.env.ROUTING_MIN_INTERVAL_MS, 250), 0),
    cacheTtlSeconds: Math.max(int(process.env.ROUTING_CACHE_TTL_SECONDS, 120), 10),
  },

  /**
   * Outbound SMS for SOS alerts and family join requests.
   *
   * `provider` decides everything. `none` is the default and keeps the app
   * entirely local: alerts land in the app and no phone buzzes. Twilio and
   * Textbelt are the two real senders.
   *
   * Twilio needs three values, which is why `accountSid` is separate from
   * `apiKey`: `apiKey` is the secret, and `apiKeySid` says which kind of
   * secret it is. Left blank, the console auth token is used, which is how
   * most people start. Setting both to an API key/SID pair lets a deployment
   * run on a key scoped to messages:create rather than the account token.
   *
   * `appUrl` is baked into every message because an SMS is read on a lock
   * screen, away from the browser it came from — a relative link is no use.
   */
  notifications: {
    /**
     * Four providers. `textbee` is the free one and the recommended default
     * for a family app: it sends through your own Android phone and SIM, with
     * no DLT registration, no rented number and no per-message fee.
     *
     * It is also the only free option that sends a *custom* message body. The
     * Twilio trial refuses anything but its own templates, and Textbelt's
     * terms forbid life-safety use entirely, so neither can carry an SOS.
     */
    provider: (process.env.NOTIFY_PROVIDER || 'none').toLowerCase(),
    apiKey: process.env.NOTIFY_API_KEY || '',
    apiKeySid: process.env.NOTIFY_API_KEY_SID || '',
    accountSid: process.env.NOTIFY_ACCOUNT_SID || '',
    from: process.env.NOTIFY_FROM || '',
    // textbee: base URL and an optional device id. Without deviceId it uses
    // the default phone on the account, which is what a one-phone setup wants.
    textbeeBaseUrl: (process.env.NOTIFY_TEXTBEE_URL || 'https://api.textbee.dev/api/v1').replace(/\/$/, ''),
    textbeeDeviceId: process.env.NOTIFY_TEXTBEE_DEVICE_ID || '',
    // Twilio caps a message at 1600 characters and bills per 160-char
    // segment. 480 is three segments: enough for an SOS with a custom note,
    // short enough that nobody pays for a small essay.
    maxLength: Math.max(int(process.env.NOTIFY_MAX_LENGTH, 480), 40),
    timeoutMs: Math.max(int(process.env.NOTIFY_TIMEOUT_MS, 8000), 1000),
    // If the app's public address is not known from ALLOWED_ORIGINS, this is
    // what gets pasted into the SMS. Empty means messages carry no link.
    appUrl: (process.env.NOTIFY_APP_URL || process.env.APP_ORIGIN || '').replace(/\/$/, ''),
    // Addresses that always get an SOS, even with no family joined — a
    // last-resort channel when the phone that raised it has no family yet.
    sosRecipients: (process.env.NOTIFY_SOS_RECIPIENTS || '').split(',').map((s) => s.trim()).filter(Boolean),
    // Join requests are opt-in: they are not emergencies, and an SMS per
    // stranger who mistypes an invite code is a way to burn credit.
    notifyJoinRequests: bool(process.env.NOTIFY_JOIN_REQUESTS, true),
  },

  demoMode: bool(process.env.DEMO_MODE, false),
  rateLimits: {
    globalPerMinute: int(process.env.RATE_GLOBAL_PER_MINUTE, 240),
    loginAttempts: int(process.env.RATE_LOGIN_ATTEMPTS, 8),
    loginWindowMs: int(process.env.RATE_LOGIN_WINDOW_MS, 15 * 60 * 1000),
    signupPerHour: int(process.env.RATE_SIGNUP_PER_HOUR, 10),
    geocodePerMinute: int(process.env.RATE_GEOCODE_PER_MINUTE, 30),
    sosPerHour: int(process.env.RATE_SOS_PER_HOUR, 10),
    locationPerMinute: int(process.env.RATE_LOCATION_PER_MINUTE, 180),
  },
  ws: {
    path: '/ws',
    heartbeatMs: 30000,
    maxPayloadBytes: 8 * 1024,
  },
  logLevel: (process.env.LOG_LEVEL || (IS_PROD ? 'info' : 'debug')).toLowerCase(),
};

/**
 * Normalise a tile/style/geocode URL into a CSP source expression.
 *
 * A URL template like `https://tile.openstreetmap.org/{z}/{x}/{y}.png` becomes
 * `https://tile.openstreetmap.org`. A wildcard host such as
 * `https://{s}.tile.openstreetmap.org` becomes `https://*.tile.openstreetmap.org`.
 *
 * Important: CSP's `*.example.com` matches subdomains *only* — it does not match
 * the apex `example.com`. Getting that wrong silently blocks every tile, which is
 * exactly how the map can look permanently blank while the rest of the app works.
 */
export function cspHostFromUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  let host = url.hostname.toLowerCase();
  if (!host) return null;
  // Keep a non-default port — a self-hosted tile server may well live on :8081.
  // CSP treats the port as part of the source, so dropping it would block the tiles.
  const portPart = url.port ? `:${url.port}` : '';
  // `{s}` / `{subdomain}` in a template host means the provider load-balances across subdomains.
  if (host.includes('{s}') || host.includes('{sub')) {
    const wildcard = host.replace(/^\{[^}]+\}\./, '*.');
    return `${url.protocol}//${wildcard}${portPart}`;
  }
  return `${url.protocol}//${host}${portPart}`;
}

/** All map-related hosts the browser is allowed to fetch tiles, styles and glyphs from. */
export function mapCspHosts() {
  const urls = [
    config.maps.streetTileUrl,
    config.maps.satelliteTileUrl,
    config.maps.maplibreStyleUrl,
    config.geocode.nominatimUrl,
    // The routing engine is called by the server, not the browser, but the
    // CSP is derived from the same config and a self-hosted engine on a
    // different origin will be added here by whoever swaps the URL. Including
    // it keeps the policy and the configuration telling the same story.
    config.routing.baseUrl,
  ];
  const hosts = new Set();
  for (const raw of urls) {
    const host = cspHostFromUrl(raw);
    if (host) hosts.add(host);
  }
  // Tile providers that use `{s}` subdomains also serve the 3D style's sprite/glyph
  // requests from sibling subdomains, so allow the wildcard form of those hosts too.
  for (const host of [...hosts]) {
    const m = host.match(/^(https?):\/\/([^/:]+?)(:\d+)?$/);
    if (m && !m[2].startsWith('*')) hosts.add(`${m[1]}://*.${m[2]}${m[3] || ''}`);
  }
  return [...hosts];
}

export function validateConfig() {
  const problems = [];
  if (config.isProd) {
    if (!process.env.SESSION_SECRET) problems.push('SESSION_SECRET must be set in production.');
    // VERCEL_URL (added in parseOrigins) satisfies this on Vercel.
    if (config.allowedOrigins.length === 0) {
      problems.push('ALLOWED_ORIGINS (or APP_ORIGIN) must list the exact frontend origin(s) in production.');
    }
    if (!config.cookieSecure && !bool(process.env.ALLOW_INSECURE_COOKIES, false)) {
      problems.push('COOKIE_SECURE must stay true in production (HTTPS only).');
    }
  }
  if (!['lax', 'strict', 'none'].includes(config.cookieSameSite)) {
    problems.push('COOKIE_SAME_SITE must be one of lax, strict, none.');
  }
  if (config.cookieSameSite === 'none' && !config.cookieSecure) {
    problems.push('COOKIE_SAME_SITE=none requires COOKIE_SECURE=true.');
  }
  if (!['scrypt', 'pbkdf2'].includes(config.passwordAlgo)) {
    problems.push('PASSWORD_HASH_ALGO must be scrypt or pbkdf2.');
  }
  // A provider that is named but cannot work is worse than no provider: the UI
  // would tell a person their family had been texted when nothing was sent.
  // Fail at boot instead, where the message is easy to act on.
  const notify = config.notifications;
  if (!['none', 'twilio', 'textbelt', 'textbee'].includes(notify.provider)) {
    problems.push('NOTIFY_PROVIDER must be one of none, twilio, textbelt, textbee.');
  } else if (notify.provider === 'twilio') {
    if (!notify.accountSid) problems.push('NOTIFY_ACCOUNT_SID is required when NOTIFY_PROVIDER=twilio.');
    if (!notify.apiKey) problems.push('NOTIFY_API_KEY is required when NOTIFY_PROVIDER=twilio (the auth token or an API key secret).');
    if (!notify.from) problems.push('NOTIFY_FROM is required when NOTIFY_PROVIDER=twilio (the sender number, in E.164).');
    else if (!/^\+[1-9]\d{6,14}$/.test(notify.from)) problems.push('NOTIFY_FROM must be an E.164 number, e.g. +14155238886.');
  } else if (notify.provider === 'textbelt') {
    if (!notify.apiKey) problems.push('NOTIFY_API_KEY is required when NOTIFY_PROVIDER=textbelt.');
  } else if (notify.provider === 'textbee') {
    if (!notify.apiKey) problems.push('NOTIFY_API_KEY is required when NOTIFY_PROVIDER=textbee (the key from your textbee dashboard).');
  }
  // Twilio's REST path is built from the account SID, so a wrong-shaped value
  // produces a 404 that reads like a permissions error.
  if (notify.accountSid && !/^AC[0-9a-f]{32}$/i.test(notify.accountSid)) {
    problems.push('NOTIFY_ACCOUNT_SID must look like AC followed by 32 hex characters.');
  }
  if (notify.notifyJoinRequests && notify.provider !== 'none' && !notify.appUrl) {
    problems.push('NOTIFY_APP_URL (or APP_ORIGIN) must be set when SMS is enabled, so messages carry a working link.');
  }
  if (problems.length) {
    const err = new Error(`Invalid configuration:\n - ${problems.join('\n - ')}`);
    err.code = 'CONFIG_INVALID';
    throw err;
  }
}

export function isOriginAllowed(origin) {
  if (!origin) return true; // same-origin requests may omit Origin (e.g. curl, same-origin GET)
  if (config.allowedOrigins.length === 0) {
    // Dev fallback: allow localhost / the current host when no explicit allowlist is set.
    try {
      const u = new URL(origin);
      return /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname) || u.hostname.endsWith('.e2b.app');
    } catch { return false; }
  }
  return config.allowedOrigins.includes(origin.replace(/\/$/, ''));
}
