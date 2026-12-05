/** Small typed errors + helpers for consistent, non-leaky API responses. */

export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.expose = true;
  }
}

export const badRequest = (code, message, fields) => new AppError(400, code, message, fields ? { fields } : undefined);
export const unauthorized = (message = 'Please sign in to continue.', code = 'UNAUTHORIZED') =>
  new AppError(401, code, message);
export const forbidden = (message = 'You do not have access to this resource.', code = 'FORBIDDEN') =>
  new AppError(403, code, message);
export const notFound = (message = 'Not found.', code = 'NOT_FOUND') => new AppError(404, code, message);
export const conflict = (message = 'That request conflicts with existing data.', code = 'CONFLICT') =>
  new AppError(409, code, message);
export const tooMany = (message = 'Too many attempts. Please try again later.', retryAfterSeconds = 60) => {
  const e = new AppError(429, 'RATE_LIMITED', message);
  e.retryAfterSeconds = retryAfterSeconds;
  return e;
};

/** Wrap an async express handler so rejected promises reach the error middleware. */
export const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
