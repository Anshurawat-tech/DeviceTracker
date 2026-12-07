/**
 * SMS notifications.
 *
 * Two things are worth testing, and only one of them is about HTTP.
 *
 * The first is that a message actually leaves the building — the provider is
 * called with the right shape, and a burst of recipients does not open one
 * socket per phone. The network is stubbed, so these run offline and never
 * spend credit.
 *
 * The second, and the reason this file is long, is what happens when sending
 * fails. An SOS screen that says "your family was texted" when nothing was
 * sent is worse than one that admits the truth: the person in danger stops
 * seeking other help. So most of the cases below pin down the honest answer
 * for a provider outage, a malformed number, a missing credential and a
 * recipient with no phone at all.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupEnv } from './helpers.mjs';

setupEnv();

const { config } = await import('../server/config.js');

/*
 * The config object is built once at import time from process.env, so these
 * tests mutate the same object the sender reads. That is closer to production
 * than re-importing: nothing reconfigure the process at runtime either.
 */
function withProvider(overrides = {}) {
  Object.assign(config.notifications, {
    provider: 'none',
    apiKey: '',
    apiKeySid: '',
    accountSid: '',
    from: '',
    appUrl: 'https://family.example',
    ...overrides,
  });
}

const notifications = await import('../server/services/notifications.js');
const { sendSms, sendSmsBatch, sosMessage, joinMessage, appLink, maskPhone, smsConfigured, smsStatus } =
  notifications;

/* ------------------------------------------------------------- a fake network */

/** Replace global fetch for one test and record every call. */
function stubFetch(handler) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const params = new URLSearchParams(init.body || '');
    const call = { url: String(url), params: Object.fromEntries(params), headers: init.headers || {} };
    calls.push(call);
    const { status = 200, body = {} } = handler(call) || {};
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    };
  };
  return {
    calls,
    restore() { globalThis.fetch = original; },
  };
}

const TWILIO = {
  provider: 'twilio',
  accountSid: 'AC_test_account_sid_000000000000',
  apiKey: 'secret-token',
  from: '+14155238886',
};

/* ----------------------------------------------------------------- happy path */

test('twilio: posts a correctly shaped request and reports the sid', async () => {
  withProvider(TWILIO);
  const net = stubFetch(() => ({ body: { sid: 'SM123' } }));
  try {
    const result = await sendSms({ to: '+919876543210', body: 'hello' });
    assert.equal(result.status, 'sent');
    assert.equal(result.id, 'SM123');
    assert.equal(net.calls.length, 1);

    const call = net.calls[0];
    assert.match(call.url, /Accounts\/AC_test_account_sid_000000000000\/Messages\.json$/);
    assert.equal(call.params.To, '+919876543210');
    assert.equal(call.params.From, '+14155238886');
    assert.equal(call.params.Body, 'hello');
    // Basic auth must carry the account SID, not a bearer token.
    assert.match(call.headers.Authorization, /^Basic [A-Za-z0-9+/=]+$/);
    const decoded = Buffer.from(call.headers.Authorization.slice(6), 'base64').toString();
    assert.equal(decoded, 'AC_test_account_sid_000000000000:secret-token');
  } finally {
    net.restore();
  }
});

test('twilio: an API key sid replaces the account sid as the basic-auth user', async () => {
  withProvider({ ...TWILIO, apiKeySid: 'SK9999' });
  const net = stubFetch(() => ({ body: { sid: 'SM1' } }));
  try {
    await sendSms({ to: '+919876543210', body: 'x' });
    const decoded = Buffer.from(net.calls[0].headers.Authorization.slice(6), 'base64').toString();
    // Scoped keys exist so a leak cannot take over the whole account.
    assert.equal(decoded, 'SK9999:secret-token');
  } finally {
    net.restore();
  }
});

test('textbelt: success is reported only when the body says success', async () => {
  withProvider({ provider: 'textbelt', apiKey: 'tb-key' });
  const net = stubFetch(() => ({ body: { success: true, textId: '42' } }));
  try {
    const result = await sendSms({ to: '+919876543210', body: 'hi' });
    assert.equal(result.status, 'sent');
    assert.equal(result.id, '42');
    assert.equal(net.calls[0].url, 'https://textbelt.com/text');
    assert.equal(net.calls[0].params.key, 'tb-key');
    assert.equal(net.calls[0].params.message, 'hi');
  } finally {
    net.restore();
  }
});

/* ------------------------------------------------------------- honest failures */

test('textbelt: a 200 with success:false is a failure, not a delivery', async () => {
  // Textbelt answers 200 for a bad key or an empty quota. Treating the status
  // code as the verdict is exactly how an app comes to claim a text was sent.
  withProvider({ provider: 'textbelt', apiKey: 'tb-key' });
  const net = stubFetch(() => ({ body: { success: false, errorCode: 1 } }));
  try {
    const result = await sendSms({ to: '+919876543210', body: 'hi' });
    assert.equal(result.status, 'failed');
    assert.match(result.error, /out of messages/i);
    assert.equal(result.retryable, true);
  } finally {
    net.restore();
  }
});

test('a provider outage is reported as a failure, never as sent', async () => {
  withProvider(TWILIO);
  const net = stubFetch(() => ({ status: 500, body: { message: 'boom' } }));
  try {
    const result = await sendSms({ to: '+919876543210', body: 'hi' });
    assert.equal(result.status, 'failed');
    assert.equal(result.error, 'boom');
    assert.equal(result.retryable, true);
  } finally {
    net.restore();
  }
});

test('a network throw is caught, so an SOS route cannot 500 because of SMS', async () => {
  withProvider(TWILIO);
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('ECONNREFUSED'); };
  try {
    const result = await sendSms({ to: '+919876543210', body: 'hi' });
    assert.equal(result.status, 'failed');
    assert.match(result.error, /ECONNREFUSED/);
  } finally {
    globalThis.fetch = original;
  }
});

test('a malformed recipient is refused before any request is made', async () => {
  withProvider(TWILIO);
  const net = stubFetch(() => ({ body: { sid: 'x' } }));
  try {
    // No country code: Twilio would reject it, but only after a round trip and
    // a billed attempt.
    for (const bad of ['9876543210', '', 'not-a-number', '+']) {
      const result = await sendSms({ to: bad, body: 'hi' });
      assert.equal(result.status, 'failed', `expected ${JSON.stringify(bad)} to fail`);
    }
    assert.equal(net.calls.length, 0);
  } finally {
    net.restore();
  }
});

/* ------------------------------------------------------------------- textbee */

test('textbee: sends JSON with the api key header and reports the batch id', async () => {
  withProvider({ provider: 'textbee', apiKey: 'tb-key', textbeeBaseUrl: 'https://api.textbee.dev/api/v1', textbeeDeviceId: '' });
  let seen = null;
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    seen = { url: String(url), headers: init.headers, body: JSON.parse(init.body) };
    return { ok: true, status: 200, json: async () => ({ data: { success: true, smsBatchId: 'batch1' } }) };
  };
  try {
    const result = await sendSms({ to: '+919876543210', body: 'hi' });
    assert.equal(result.status, 'sent');
    assert.equal(result.id, 'batch1');
    // The key travels in a header, never in the body or the URL.
    assert.equal(seen.headers['x-api-key'], 'tb-key');
    assert.ok(!seen.url.includes('tb-key'));
    assert.equal(seen.body.recipients[0], '+919876543210');
    assert.equal(seen.body.message, 'hi');
    // No device id configured: let the account default pick the phone.
    assert.equal(seen.body.deviceId, undefined);
  } finally {
    globalThis.fetch = original;
  }
});

test('textbee: a configured device id is forwarded', async () => {
  withProvider({ provider: 'textbee', apiKey: 'k', textbeeBaseUrl: 'https://api.textbee.dev/api/v1', textbeeDeviceId: 'dev123' });
  let body = null;
  const original = globalThis.fetch;
  globalThis.fetch = async (_u, init) => {
    body = JSON.parse(init.body);
    return { ok: true, status: 200, json: async () => ({ data: { success: true, smsBatchId: 'b' } }) };
  };
  try {
    await sendSms({ to: '+919876543210', body: 'x' });
    assert.equal(body.deviceId, 'dev123');
  } finally {
    globalThis.fetch = original;
  }
});

test('textbee: a 200 that carries failure is not treated as sent', async () => {
  withProvider({ provider: 'textbee', apiKey: 'k', textbeeBaseUrl: 'https://api.textbee.dev/api/v1' });
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ data: { success: false, message: 'No enabled device to send from' } }),
  });
  try {
    const result = await sendSms({ to: '+919876543210', body: 'x' });
    assert.equal(result.status, 'failed');
    assert.match(result.error, /No enabled device/);
  } finally {
    globalThis.fetch = original;
  }
});

test('textbee: a used-up plan is retryable and says nothing was sent', async () => {
  withProvider({ provider: 'textbee', apiKey: 'k', textbeeBaseUrl: 'https://api.textbee.dev/api/v1' });
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 429,
    json: async () => ({ message: 'daily limit reached' }),
  });
  try {
    const result = await sendSms({ to: '+919876543210', body: 'x' });
    assert.equal(result.status, 'failed');
    assert.equal(result.retryable, true);
    assert.match(result.error, /daily limit/);
  } finally {
    globalThis.fetch = original;
  }
});

test('textbee: needs only an api key to count as configured', async () => {
  withProvider({ provider: 'textbee', apiKey: 'k' });
  assert.equal(smsConfigured(), true);
  withProvider({ provider: 'textbee', apiKey: '' });
  assert.equal(smsConfigured(), false);
  assert.match(smsStatus().message, /credentials are incomplete/i);
});

/* ------------------------------------------------------------- missing config */

test('no provider: nothing is sent and the result says so', async () => {
  withProvider({ provider: 'none' });
  const net = stubFetch(() => ({ body: { sid: 'should-not-happen' } }));
  try {
    const result = await sendSms({ to: '+919876543210', body: 'hi' });
    assert.equal(result.status, 'skipped');
    assert.equal(net.calls.length, 0);
    assert.equal(smsConfigured(), false);
  } finally {
    net.restore();
  }
});

test('a named provider with missing credentials is skipped, not sent', async () => {
  // The failure this guards against: NOTIFY_PROVIDER=twilio with no key in the
  // environment. The app must not claim delivery it cannot make.
  withProvider({ provider: 'twilio', accountSid: TWILIO.accountSid, apiKey: '', from: TWILIO.from });
  const net = stubFetch(() => ({ body: { sid: 'x' } }));
  try {
    const result = await sendSms({ to: '+919876543210', body: 'hi' });
    assert.equal(result.status, 'skipped');
    assert.equal(net.calls.length, 0);
    const status = smsStatus();
    assert.equal(status.configured, false);
    assert.match(status.message, /credentials are incomplete/i);
  } finally {
    net.restore();
  }
});

test('smsConfigured requires a sender number, not just a key', async () => {
  withProvider({ ...TWILIO, from: '' });
  assert.equal(smsConfigured(), false);
  withProvider({ ...TWILIO, from: '+14155238886' });
  assert.equal(smsConfigured(), true);
});

/* ------------------------------------------------------------------- batches */

test('the same number twice is texted once', async () => {
  // A person who is both an approved member and a saved contact is one phone.
  withProvider(TWILIO);
  const net = stubFetch(() => ({ body: { sid: 'x' } }));
  try {
    await sendSmsBatch({
      recipients: [
        { phone: '+919876543210', name: 'A' },
        { phone: '+919876543210', name: 'A again' },
        { phone: '+919876543211', name: 'B' },
      ],
      body: 'hi',
    });
    assert.equal(net.calls.length, 2);
  } finally {
    net.restore();
  }
});

test('one bad number does not stop the rest of the batch', async () => {
  // In an emergency the other four phones still have to ring.
  withProvider(TWILIO);
  const net = stubFetch((call) => (
    call.params.To === '+919876543211'
      ? { status: 400, body: { message: 'not a valid number' } }
      : { body: { sid: 'ok' } }
  ));
  try {
    const result = await sendSmsBatch({
      recipients: ['+919876543210', '+919876543211', '+919876543212'],
      body: 'hi',
    });
    assert.equal(result.attempted, 3);
    assert.equal(result.sent, 2);
    assert.equal(result.failed, 1);
  } finally {
    net.restore();
  }
});

test('an empty recipient list is a no-op, not an error', async () => {
  withProvider(TWILIO);
  const net = stubFetch(() => ({ body: { sid: 'x' } }));
  try {
    const result = await sendSmsBatch({ recipients: [], body: 'hi' });
    assert.deepEqual(
      { attempted: result.attempted, sent: result.sent, failed: result.failed },
      { attempted: 0, sent: 0, failed: 0 },
    );
    assert.equal(net.calls.length, 0);
  } finally {
    net.restore();
  }
});

test('message text is capped so one alert cannot become ten segments', async () => {
  withProvider({ ...TWILIO, maxLength: 40 });
  const net = stubFetch(() => ({ body: { sid: 'x' } }));
  try {
    await sendSms({ to: '+919876543210', body: 'x'.repeat(500) });
    assert.equal(net.calls[0].params.Body.length, 40);
  } finally {
    net.restore();
  }
});

/* ------------------------------------------------------------------- messages */

test('an SOS message leads with who and where, and carries a link', () => {
  const text = sosMessage({
    name: 'Anshul',
    familyName: 'Rawat Family',
    message: 'fell off the bike',
    appUrl: 'https://family.example/?view=safety',
  });
  // Lock-screen previews truncate: the first clause has to carry the meaning.
  assert.match(text, /^SOS from Anshul in Rawat Family\./);
  assert.match(text, /fell off the bike/);
  assert.match(text, /https:\/\/family\.example/);
});

test('an SOS message without a note or family still reads as an emergency', () => {
  const text = sosMessage({ name: 'Anshul', appUrl: 'https://family.example' });
  assert.match(text, /^SOS from Anshul\./);
  assert.doesNotMatch(text, /""/);
});

test('a join message names the requester and the family', () => {
  const text = joinMessage({ name: 'Meera', familyName: 'Rawat Family', appUrl: 'https://family.example' });
  assert.match(text, /^Meera asked to join Rawat Family on FamilyCircle\./);
  assert.match(text, /Approve or deny/);
});

test('appLink points at the right tab and degrades to no link', () => {
  withProvider({ appUrl: 'https://family.example' });
  assert.equal(appLink('safety'), 'https://family.example/?view=safety');
  assert.equal(appLink(), 'https://family.example');
  withProvider({ appUrl: '' });
  assert.equal(appLink('safety'), '');
});

/* -------------------------------------------------------------------- masking */

test('phone numbers are masked before they can reach a log line', () => {
  const masked = maskPhone('+919876543210');
  assert.doesNotMatch(masked, /98765/);
  assert.match(masked, /3210$/);
  // The country code stays legible so an operator can tell which market a
  // delivery failure belongs to.
  assert.match(masked, /^\+91/);
  assert.equal(maskPhone(''), '•••');
});
