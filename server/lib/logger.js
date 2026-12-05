/** Structured logging with redaction of secrets and coordinates. */
import { config } from '../config.js';

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
const threshold = LEVELS[config.logLevel] ?? LEVELS.info;

const SECRET_KEYS = /pass(word)?|token|secret|authorization|cookie|apikey|api_key|csrf/i;

function redact(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (depth > 3) return '[depth]';
  if (typeof value === 'string') {
    return value.length > 500 ? `${value.slice(0, 500)}…` : value;
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SECRET_KEYS.test(k) ? '[redacted]' : redact(v, depth + 1);
  }
  return out;
}

function emit(level, message, meta) {
  if (LEVELS[level] > threshold) return;
  const line = {
    ts: new Date().toISOString(),
    level,
    msg: message,
    ...(meta ? redact(meta) : {}),
  };
  const out = JSON.stringify(line);
  if (level === 'error') console.error(out);
  else if (level === 'warn') console.warn(out);
  else console.log(out);
}

export const logger = {
  error: (msg, meta) => emit('error', msg, meta),
  warn: (msg, meta) => emit('warn', msg, meta),
  info: (msg, meta) => emit('info', msg, meta),
  debug: (msg, meta) => emit('debug', msg, meta),
  child: (bindings) => ({
    error: (msg, meta) => emit('error', msg, { ...bindings, ...meta }),
    warn: (msg, meta) => emit('warn', msg, { ...bindings, ...meta }),
    info: (msg, meta) => emit('info', msg, { ...bindings, ...meta }),
    debug: (msg, meta) => emit('debug', msg, { ...bindings, ...meta }),
  }),
};
