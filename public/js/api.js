/** Fetch wrapper: CSRF header, JSON handling, typed errors, session-expiry events. */

const DEFAULT_TIMEOUT = 20000;
let csrfToken = null;

export class ApiError extends Error {
  constructor(message, { status = 0, code = 'NETWORK_ERROR', details = null, requestId = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.requestId = requestId;
  }
  get fieldErrors() {
    return this.details?.fields || null;
  }
  get isNetwork() {
    return this.status === 0;
  }
}

export function setCsrfToken(token) {
  csrfToken = token || null;
}

export function getCsrfToken() {
  if (csrfToken) return csrfToken;
  // Fallback: readable double-submit cookie written by the server.
  const match = document.cookie.match(/(?:^|;\s*)fc_csrf=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

export function clearCsrfToken() {
  csrfToken = null;
}

function buildUrl(path, query) {
  const url = new URL(path, window.location.origin);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue;
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

export async function api(path, { method = 'GET', body, query, headers = {}, timeout = DEFAULT_TIMEOUT, signal } = {}) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new ApiError('You appear to be offline. Check your connection and try again.', { code: 'OFFLINE' });
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  const requestHeaders = { Accept: 'application/json', ...headers };
  const init = { method, credentials: 'same-origin', headers: requestHeaders, signal: controller.signal };

  if (body !== undefined) {
    requestHeaders['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const token = getCsrfToken();
    if (token) requestHeaders['X-CSRF-Token'] = token;
  }

  let response;
  try {
    response = await fetch(buildUrl(path, query), init);
  } catch (err) {
    clearTimeout(timer);
    if (err.name === 'AbortError') {
      throw new ApiError(signal?.aborted ? 'Request cancelled.' : 'The server took too long to respond. Please try again.', {
        code: signal?.aborted ? 'CANCELLED' : 'TIMEOUT',
      });
    }
    throw new ApiError('Could not reach FamilyCircle. Check your internet connection.', { code: 'NETWORK_ERROR' });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }

  const contentType = response.headers.get('content-type') || '';
  let payload = null;
  if (contentType.includes('application/json')) {
    try { payload = await response.json(); } catch { payload = null; }
  }

  /*
   * A redirected or intercepted request comes back as HTML, not JSON.
   *
   * The common cause is a deployment behind a login wall (Vercel Deployment
   * Protection, an SSO proxy, a captive portal): the static files are served,
   * but every /api call lands on a sign-in page. Without this the JSON parse
   * yields null and the user sees "Request failed (200)" — which explains
   * nothing and sends them looking in the wrong place. Say what actually
   * happened instead.
   */
  if (!contentType.includes('application/json')) {
    const looksLikeLogin = /text\/html/i.test(contentType) || contentType === '';
    throw new ApiError(
      looksLikeLogin
        ? 'The server answered with a web page instead of data. This usually means the site is behind a login wall (for example Vercel Deployment Protection), or you opened a preview URL instead of the main domain.'
        : `The server sent an unexpected response (${contentType || 'no content type'}).`,
      { status: response.status, code: 'NOT_JSON' },
    );
  }

  if (!response.ok) {
    const err = payload?.error || {};
    const apiError = new ApiError(err.message || `Request failed (${response.status}).`, {
      status: response.status,
      code: err.code || (response.status === 401 ? 'UNAUTHORIZED' : 'REQUEST_FAILED'),
      details: err.details || null,
      requestId: payload?.requestId,
    });
    apiError.retryAfter = Number(response.headers.get('retry-after') || 0);
    if (response.status === 401 && !path.startsWith('/api/auth/login') && !path.startsWith('/api/auth/me')) {
      window.dispatchEvent(new CustomEvent('fc:unauthorized', { detail: apiError }));
    }
    if (response.status === 403 && apiError.code === 'CSRF_INVALID') {
      window.dispatchEvent(new CustomEvent('fc:csrf-invalid'));
    }
    throw apiError;
  }
  return payload;
}

api.get = (path, query, opts = {}) => api(path, { ...opts, method: 'GET', query });
api.post = (path, body, opts = {}) => api(path, { ...opts, method: 'POST', body });
api.patch = (path, body, opts = {}) => api(path, { ...opts, method: 'PATCH', body });
api.del = (path, query, opts = {}) => api(path, { ...opts, method: 'DELETE', query });
