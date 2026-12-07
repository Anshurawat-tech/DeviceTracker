/**
 * Outbound SMS.
 *
 * Two providers behind one interface, chosen by NOTIFY_PROVIDER:
 *
 *   twilio    — real delivery, a per-country sender, priced per message.
 *   textbelt  — one key, one shared sender, a small free quota. Fine for a
 *               demo and for testing a real phone without a Twilio account.
 *   none      — the default. Everything degrades to the in-app alert, which is
 *               what the app did before a provider existed.
 *
 * Three rules this module exists to enforce:
 *
 * 1. **Never silently pretend to send.** Every caller gets a result object with
 *    `delivered` and `reason`; a provider that was asked for but is missing a
 *    credential reports `skipped`, never `sent`. The old code hard-coded the
 *    string "Alert queued for delivery" regardless of whether anything left
 *    the building, which is the one failure mode that matters here: a family
 *    believes help is coming.
 *
 * 2. **One bad recipient must not sink the batch.** /sos is an emergency
 *    path. If the second of five numbers is malformed, the other four still
 *    get their message.
 *
 * 3. **A missing provider is not an error the user caused.** With no provider
 *    configured the sender is inert and says so in words the UI can show.
 */
import { config } from '../config.js';
import { logger } from '../lib/logger.js';

/** E.164: a plus, a non-zero country code, then 6 to 14 more digits. */
const E164 = /^\+[1-9]\d{6,14}$/;

/** Providers whose messages a real phone can receive. */
const REAL_PROVIDERS = new Set(['twilio', 'textbelt', 'textbee']);

/** Textbelt answers 200 with `success:false` for a bad key or empty quota. */
const TEXTBELT_ERRORS = {
  1: 'Textbelt is out of messages for this key.',
  2: 'Textbelt rejected the request (rate limited or invalid).',
  3: 'Textbelt could not deliver to that number.',
};

/**
 * Is a real sender configured? The UI uses this to decide whether to promise
 * an SMS at all, so it must reflect the same decision sendSms() makes.
 */
export function smsConfigured() {
  const p = config.notifications.provider;
  if (!REAL_PROVIDERS.has(p)) return false;
  // textbee and textbelt both authenticate with a single key.
  if (p === 'textbee' || p === 'textbelt') return Boolean(config.notifications.apiKey);
  if (p === 'twilio') {
    return Boolean(
      config.notifications.accountSid
      && config.notifications.apiKey
      && config.notifications.from,
    );
  }
  return Boolean(config.notifications.apiKey);
}

/** Human-readable explanation of why SMS is off, for the demo notice. */
export function smsStatus() {
  const p = config.notifications.provider;
  if (!REAL_PROVIDERS.has(p)) {
    return { configured: false, provider: p, message: 'No SMS provider is configured, so alerts stay inside the app.' };
  }
  if (smsConfigured()) {
    return { configured: true, provider: p, message: `Alerts are sent by SMS through ${p}.` };
  }
  return {
    configured: false,
    provider: p,
    message: `NOTIFY_PROVIDER=${p} is set but its credentials are incomplete, so no SMS is sent.`,
  };
}

/* --------------------------------------------------------------- providers */

async function postForm(url, params, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.notifications.timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        ...headers,
      },
      body: new URLSearchParams(params).toString(),
    });
    const body = await res.json().catch(() => null);
    return { res, body };
  } finally {
    clearTimeout(timer);
  }
}

async function sendViaTwilio({ to, body: text }) {
  const { accountSid, apiKey, from } = config.notifications;
  // Twilio accepts either the console auth token or a restricted API key as
  // the password. Supporting both means a leaked key can be scoped to
  // "messages:create" instead of owning the whole account.
  const user = config.notifications.apiKeySid || accountSid;
  const password = apiKey;
  const auth = Buffer.from(`${user}:${password}`).toString('base64');
  const { res, body } = await postForm(
    `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`,
    { To: to, From: from, Body: text },
    { Authorization: `Basic ${auth}` },
  );
  if (res.ok && body?.sid) return { ok: true, id: body.sid };
  // Twilio's error body is the useful part: { code, message, status }.
  const detail = body?.message || `HTTP ${res.status}`;
  return { ok: false, error: detail, retryable: res.status === 429 || res.status >= 500 };
}

async function sendViaTextbelt({ to, body: text }) {
  const { res, body } = await postForm('https://textbelt.com/text', {
    phone: to,
    message: text,
    key: config.notifications.apiKey,
  });
  if (res.ok && body?.success) return { ok: true, id: body.textId || null };
  const known = TEXTBELT_ERRORS[body?.errorCode] || body?.error;
  const detail = known || `HTTP ${res.status}`;
  // Textbelt's quota errors (1/2) and 429s are worth retrying later; a bad
  // number (3) is not — the same message would fail the same way.
  const retryable = res.status === 429 || body?.errorCode === 1 || body?.errorCode === 2;
  return { ok: false, error: detail, retryable };
}

/**
 * textbee — SMS through an Android phone you own.
 *
 * The free plan is the reason this provider exists here: 300 messages a month,
 * 50 a day, one device, any destination country, and — unlike every other free
 * tier — your own message text. No DLT registration, because the message goes
 * out as person-to-person SMS from a real SIM rather than through a commercial
 * gateway; no rented number, because the sender *is* the phone.
 *
 * The trade is that the phone must stay on and online. textbee queues while it
 * is offline, which is the right behaviour for a family app: a message sent
 * while the phone is asleep arrives when it wakes, rather than being lost.
 */
async function sendViaTextbee({ to, body: text }) {
  const { textbeeBaseUrl, textbeeDeviceId, apiKey, timeoutMs } = config.notifications;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${textbeeBaseUrl}/gateway/send-sms`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify({
        recipients: [to],
        message: text,
        ...(textbeeDeviceId ? { deviceId: textbeeDeviceId } : {}),
      }),
    });
    const payload = await res.json().catch(() => null);
    // textbee nests its result: { data: { success, message, smsBatchId } }.
    const data = payload?.data ?? payload ?? {};
    // 200 means "queued to the phone", not "delivered". That is still the most
    // this API can promise, so a batch id is what counts as a send.
    if (res.ok && data.success !== false && (data.smsBatchId || res.status === 200)) {
      return { ok: true, id: data.smsBatchId || null };
    }
    // 429 is a used-up daily/monthly/batch allowance: nothing was sent, and it
    // is worth retrying tomorrow, not in a second.
    const retryable = res.status === 429 || res.status >= 500;
    return { ok: false, error: data.message || `HTTP ${res.status}`, retryable };
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------- public */

/**
 * Send one SMS.
 *
 * Never throws: a caller on the /sos path must still be able to answer the
 * person in danger. Returns
 *   { status: 'sent' | 'skipped' | 'failed', to, provider, id?, error? }
 */
export async function sendSms({ to, body }) {
  const provider = config.notifications.provider;
  if (!REAL_PROVIDERS.has(provider)) {
    return { status: 'skipped', to, provider, error: 'no provider configured' };
  }
  if (!smsConfigured()) {
    return { status: 'skipped', to, provider, error: 'provider credentials incomplete' };
  }
  if (!E164.test(String(to || ''))) {
    return { status: 'failed', to, provider, error: 'recipient is not an E.164 number', retryable: false };
  }
  const text = String(body || '').slice(0, config.notifications.maxLength);
  try {
    const result = provider === 'twilio'
      ? await sendViaTwilio({ to, body: text })
      : provider === 'textbee'
        ? await sendViaTextbee({ to, body: text })
        : await sendViaTextbelt({ to, body: text });
    if (result.ok) {
      logger.info('notification.sms_sent', { provider, to: maskPhone(to) });
      return { status: 'sent', to, provider, id: result.id || null };
    }
    logger.warn('notification.sms_failed', { provider, to: maskPhone(to), error: result.error });
    return { status: 'failed', to, provider, error: result.error, retryable: Boolean(result.retryable) };
  } catch (err) {
    const aborted = err?.name === 'AbortError';
    logger.warn('notification.sms_threw', { provider, to: maskPhone(to), err: err.message });
    return {
      status: 'failed',
      to,
      provider,
      error: aborted ? 'provider timed out' : (err.message || 'send failed'),
      retryable: true,
    };
  }
}

/**
 * Send the same message to many numbers.
 *
 * Deduplicated, because a person who is both a family member and a saved
 * trusted contact must not be texted twice. Runs with limited concurrency so a
 * large family does not open twenty sockets at once.
 */
export async function sendSmsBatch({ recipients, body, concurrency = 4 }) {
  const unique = [];
  const seen = new Set();
  for (const r of recipients) {
    const to = typeof r === 'string' ? r : r?.phone;
    if (!to || seen.has(to)) continue;
    seen.add(to);
    unique.push({ phone: to, name: r?.name || null });
  }
  if (unique.length === 0) {
    return { attempted: 0, sent: 0, failed: 0, skipped: 0, results: [] };
  }
  const results = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < unique.length) {
      const item = unique[cursor++];
      // eslint-disable-next-line no-await-in-loop
      const res = await sendSms({ to: item.phone, body });
      results.push({ ...res, name: item.name });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, unique.length) }, worker));
  const count = (s) => results.filter((r) => r.status === s).length;
  return {
    attempted: results.length,
    sent: count('sent'),
    failed: count('failed'),
    skipped: count('skipped'),
    results,
  };
}

/** `+919876543210` -> `+91••••43210`. Phone numbers must not sit in log files. */
export function maskPhone(phone) {
  const s = String(phone || '');
  if (s.length <= 6) return '•••';
  return `${s.slice(0, 3)}${'•'.repeat(Math.max(0, s.length - 7))}${s.slice(-4)}`;
}

/* ----------------------------------------------------------------- messages */

/**
 * Message bodies.
 *
 * Kept here, not in the routes, so the wording is in one place and testable.
 * They are written for a lock screen: the first line has to carry the whole
 * meaning, because that is all a notification preview shows.
 *
 * Deliberately no coordinates in the text. A raw lat/long is unreadable and
 * useless to someone holding a phone; the link opens the app at the map.
 */
export function sosMessage({ name, familyName, message, appUrl }) {
  const who = name || 'A family member';
  const where = familyName ? ` in ${familyName}` : '';
  const first = `SOS from ${who}${where}.`;
  const note = message ? ` "${message}"` : '';
  return `${first}${note} Open FamilyCircle to see where they are: ${appUrl}`;
}

export function joinMessage({ name, familyName, appUrl }) {
  const who = name || 'Someone';
  return `${who} asked to join ${familyName} on FamilyCircle. Approve or deny in the app: ${appUrl}`;
}

/** Absolute link back into the app, with the right tab already open. */
export function appLink(view = '') {
  const base = config.notifications.appUrl || '';
  if (!base) return '';
  return view ? `${base}/?view=${encodeURIComponent(view)}` : base;
}
