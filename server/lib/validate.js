/** Strict input validation + normalization for every mutating endpoint. */

const PHONE_CHARS = /^[0-9+\-\s().]+$/;

export function normalizePhone(input) {
  if (typeof input !== 'string') return { ok: false, error: 'Phone number is required.' };
  const raw = input.trim();
  if (raw.length === 0) return { ok: false, error: 'Phone number is required.' };
  if (raw.length > 24) return { ok: false, error: 'Phone number is too long.' };
  if (!PHONE_CHARS.test(raw)) return { ok: false, error: 'Phone number can only contain digits, spaces, +, -, ( and ).' };
  const plus = raw.trim().startsWith('+');
  let digits = raw.replace(/\D/g, '');
  if (digits.length < 10) return { ok: false, error: 'Enter a valid phone number with the country code (at least 10 digits).' };
  if (digits.length > 15) return { ok: false, error: 'Phone number is too long (max 15 digits).' };

  // Canonicalise to E.164. A 10-digit number typed without a country code is
  // assumed to be an Indian mobile number (the app's first market), so that
  // "98765 43210", "09876543210" and "+91 98765 43210" all resolve to one
  // account instead of silently creating duplicates.
  if (!plus) {
    if (digits.length === 10) digits = `91${digits}`;
    else if (digits.length === 11 && digits.startsWith('0')) digits = `91${digits.slice(1)}`;
    else if (digits.length === 12 && digits.startsWith('91')) { /* already prefixed */ }
  } else if (digits.length === 12 && digits.startsWith('91')) {
    // fine
  }
  const e164 = `+${digits}`;
  const last10 = digits.slice(-10);
  const prefix = digits.length > 10 ? `+${digits.slice(0, -10)} ` : '';
  const display = `${prefix}${last10.slice(0, 5)} ${last10.slice(5)}`.trim();
  return { ok: true, value: e164, digits, display };
}

export function validateName(input) {
  const name = String(input ?? '').trim().replace(/\s+/g, ' ');
  if (name.length < 2) return { ok: false, error: 'Please enter your full name (at least 2 characters).' };
  if (name.length > 80) return { ok: false, error: 'Name is too long (max 80 characters).' };
  if (!/^[\p{L}\p{M}][\p{L}\p{M}\s.'’-]*$/u.test(name)) {
    return { ok: false, error: 'Name can contain letters, spaces, apostrophes, dots and hyphens.' };
  }
  return { ok: true, value: name };
}

/** Returns strength analysis. Policy: ≥8 chars, at least one letter and one number. */
export function validatePassword(password, confirm) {
  if (typeof password !== 'string' || password.length === 0) {
    return { ok: false, error: 'Password is required.', code: 'PASSWORD_REQUIRED' };
  }
  const problems = [];
  if (password.length < 8) problems.push('at least 8 characters');
  if (!/\p{L}/u.test(password)) problems.push('one letter');
  if (!/\d/.test(password)) problems.push('one number');
  if (password.length > 128) problems.push('at most 128 characters');
  if (problems.length) {
    return {
      ok: false,
      code: 'WEAK_PASSWORD',
      error: `Password must contain ${problems.join(', ')}.`,
    };
  }
  if (confirm !== undefined && password !== confirm) {
    return { ok: false, code: 'PASSWORD_MISMATCH', error: 'Passwords do not match.' };
  }
  const score = passwordStrength(password);
  return { ok: true, value: password, score };
}

export function passwordStrength(password) {
  let score = 0;
  if (password.length >= 8) score += 1;
  if (password.length >= 12) score += 1;
  if (/[a-z]/.test(password) && /[A-Z]/.test(password)) score += 1;
  if (/\d/.test(password)) score += 1;
  if (/[^A-Za-z0-9]/.test(password)) score += 1;
  return Math.min(score, 5);
}

export function validateFamilyName(input) {
  const name = String(input ?? '').trim().replace(/\s+/g, ' ');
  if (name.length < 2) return { ok: false, error: 'Family name must be at least 2 characters.' };
  if (name.length > 60) return { ok: false, error: 'Family name is too long (max 60 characters).' };
  if (!/^[\p{L}\p{M}\d][\p{L}\p{M}\d\s.'’&()-]*$/u.test(name)) {
    return { ok: false, error: 'Family name contains unsupported characters.' };
  }
  return { ok: true, value: name };
}

export function normalizeInviteCode(input) {
  const raw = String(input ?? '').trim().toUpperCase().replace(/\s+/g, '');
  if (!raw) return { ok: false, error: 'Invite code is required.' };
  const withPrefix = raw.startsWith('FC-') ? raw.slice(3) : raw;
  if (!/^[A-Z2-9]{5}$/.test(withPrefix)) {
    return { ok: false, error: 'Invite codes look like FC-7N4K2 — please check the code and try again.' };
  }
  return { ok: true, code: `FC-${withPrefix}` };
}

export function validateCoordinates(lat, lng, accuracy) {
  const latitude = typeof lat === 'string' && lat.trim() !== '' ? Number(lat) : lat;
  const longitude = typeof lng === 'string' && lng.trim() !== '' ? Number(lng) : lng;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    return { ok: false, error: 'Latitude and longitude are required numbers.' };
  }
  if (latitude < -90 || latitude > 90) return { ok: false, error: 'Latitude must be between -90 and 90.' };
  if (longitude < -180 || longitude > 180) return { ok: false, error: 'Longitude must be between -180 and 180.' };
  if (latitude === 0 && longitude === 0) return { ok: false, error: 'That location looks invalid (0, 0).' };
  let acc = accuracy === undefined || accuracy === null || accuracy === '' ? null : Number(accuracy);
  if (acc !== null) {
    if (!Number.isFinite(acc) || acc < 0 || acc > 100000) return { ok: false, error: 'Accuracy must be between 0 and 100000 metres.' };
    acc = Math.round(acc * 10) / 10;
  }
  return { ok: true, latitude, longitude, accuracy: acc };
}

export function validateOptionalNumber(value, { min = -Infinity, max = Infinity, label = 'value', round = 1 } = {}) {
  if (value === undefined || value === null || value === '') return { ok: true, value: null };
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return { ok: false, error: `${label} must be between ${min} and ${max}.` };
  return { ok: true, value: Math.round(n * Math.pow(10, round)) / Math.pow(10, round) };
}

export function validateId(value, label = 'id') {
  const s = String(value ?? '').trim();
  // IDs are prefixed like `usr_…`, `fam_…`, `mem_…`; allow the underscore too.
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(s)) return { ok: false, error: `Invalid ${label}.` };
  return { ok: true, value: s };
}

export function validateBoolean(value) {
  return typeof value === 'boolean';
}

export function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (c) => `\\${c}`);
}
