/** Shared HTTP helpers for route modules. */
import { config } from '../config.js';
import { serializeCookie } from '../lib/security.js';
import * as familyService from '../services/familyService.js';
import { forbidden } from '../lib/errors.js';

/** Non-HttpOnly CSRF companion cookie (double-submit pattern). */
export function setCsrfCookie(res, token) {
  if (!config.csrfEnabled) return;
  res.append(
    'Set-Cookie',
    serializeCookie('fc_csrf', token, { maxAgeSeconds: config.sessionTtlDays * 86400, httpOnly: false, sameSite: 'strict' }),
  );
}

export function clearCsrf(res) {
  res.append('Set-Cookie', serializeCookie('fc_csrf', '', { maxAgeSeconds: 0, httpOnly: false, sameSite: 'strict' }));
}

/** Resolve family + approved membership for a request; throws clean authz errors. */
export async function resolveAuthorizedFamily(req) {
  const requested = req.query.familyId || req.body?.familyId || req.get('x-family-id') || null;
  if (requested !== null && typeof requested !== 'string') throw forbidden('Invalid family server reference.');
  const { familyId } = await familyService.resolveFamilyId(req.user.id, requested);
  if (!familyId) return { familyId: null, member: null };
  const context = await familyService.getFamilyContext(familyId, { force: true });
  if (!context) return { familyId: null, member: null };
  const member = context.byUserId.get(req.user.id) ||
    (await familyService.requireMembership(req.user.id, familyId, { allowPending: true }));
  if (!member) throw forbidden('You are not a member of this family server.', 'NOT_A_MEMBER');
  return { familyId, member, context: context.byUserId ? context : null };
}

export function headerSafe(value) {
  return String(value || '').replace(/[\r\n]/g, ' ');
}
