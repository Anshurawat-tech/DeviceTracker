/** In-memory sliding-window rate limiter (per process, sufficient for a single node). */
import { tooMany } from './errors.js';

export class RateLimiter {
  constructor({ limit, windowMs, name = 'limiter' }) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.name = name;
    this.hits = new Map();
    this.timer = setInterval(() => this.sweep(), Math.max(windowMs, 60000));
    this.timer.unref?.();
  }

  sweep() {
    const now = Date.now();
    for (const [key, stamps] of this.hits) {
      const fresh = stamps.filter((t) => now - t < this.windowMs);
      if (fresh.length === 0) this.hits.delete(key);
      else this.hits.set(key, fresh);
    }
  }

  /** Records a hit and returns { allowed, remaining, retryAfterSeconds }. */
  hit(key) {
    const now = Date.now();
    const stamps = (this.hits.get(key) || []).filter((t) => now - t < this.windowMs);
    if (stamps.length >= this.limit) {
      const retryAfterSeconds = Math.max(1, Math.ceil((stamps[0] + this.windowMs - now) / 1000));
      this.hits.set(key, stamps);
      return { allowed: false, remaining: 0, retryAfterSeconds };
    }
    stamps.push(now);
    this.hits.set(key, stamps);
    return { allowed: true, remaining: this.limit - stamps.length, retryAfterSeconds: 0 };
  }

  reset(key) {
    this.hits.delete(key);
  }

  /** Express middleware factory. `keyFn` decides the bucket (ip, ip+phone, user id…). */
  middleware(keyFn, message) {
    return (req, _res, next) => {
      let key;
      try { key = keyFn(req); } catch { key = req.ip; }
      const result = this.hit(String(key));
      if (!result.allowed) {
        const err = tooMany(message || 'Too many requests. Please slow down and try again shortly.', result.retryAfterSeconds);
        err.retryAfterSeconds = result.retryAfterSeconds;
        return next(err);
      }
      return next();
    };
  }
}
