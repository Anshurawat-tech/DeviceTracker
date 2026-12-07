/**
 * Who gets an SMS, and why.
 *
 * Keeping this apart from the sender is deliberate: the hard part is not
 * talking to Twilio, it is deciding whose phone number may be dialled. Every
 * rule below is a privacy or a cost rule, and they are not interchangeable.
 *
 *   • **Family members** are opted in by joining. Their number is already on
 *     their account, because it is how they sign in.
 *   • **Trusted contacts** are numbers the user typed in themselves, under a
 *     heading that promises they will be contacted in an emergency. They are
 *     a *self-declared* list, so they are only texted about that user's own
 *     SOS — never about anyone else in the family.
 *   • **The host** is the only person who can approve a join request, so the
 *     host is the only person told about one. Texting the whole family that a
 *     stranger asked to join would be noise and a small leak.
 *
 * A person who is both an approved member and a saved contact is one number,
 * deduplicated here.
 */
import * as db from '../lib/db.js';
import { decryptField } from '../lib/crypto.js';
import { logger } from '../lib/logger.js';
import { getFamilyContext } from './familyService.js';
import { ROLE, STATUS } from './permissions.js';

const isUsable = (phone) => typeof phone === 'string' && /^\+[1-9]\d{6,14}$/.test(phone);

/**
 * Approved members of a family who can receive an SMS.
 *
 * The raiser is excluded: the person pressing SOS already knows. So are
 * pending and revoked rows — they are not part of the family yet.
 */
export async function familyRecipients(familyId, { excludeUserId = null } = {}) {
  const context = await getFamilyContext(familyId);
  if (!context) return [];
  return context.members
    .filter((m) => m.status === STATUS.APPROVED)
    .filter((m) => m.userId !== excludeUserId)
    .filter((m) => isUsable(m.phone))
    .map((m) => ({ phone: m.phone, name: m.displayName || m.name, source: 'family' }));
}

/** A user's own saved trusted contacts. Phones are encrypted at rest. */
export async function trustedContactRecipients(userId) {
  const rows = await db.all(
    'SELECT name, phone FROM trusted_contacts WHERE user_id = ? ORDER BY created_at ASC',
    [userId],
  );
  const out = [];
  for (const row of rows) {
    let phone = '';
    try {
      phone = decryptField(row.phone) || '';
    } catch {
      // A contact saved under an older LOCATION_ENCRYPTION_KEY cannot be read.
      // Skip it loudly rather than failing the whole alert.
      logger.warn('notification.contact_undecryptable', { userId });
      continue;
    }
    if (isUsable(phone)) out.push({ phone, name: row.name, source: 'contact' });
  }
  return out;
}

/**
 * Everyone to text when `userId` raises an SOS in `familyId`.
 *
 * Family first, then that user's own contacts, deduplicated by number. The
 * host is included as a family member like anyone else.
 */
export async function sosRecipients({ familyId, userId }) {
  const [family, contacts] = await Promise.all([
    familyId ? familyRecipients(familyId, { excludeUserId: userId }) : [],
    trustedContactRecipients(userId),
  ]);
  return dedupe([...family, ...contacts]);
}

/**
 * The host to text when `userId` asks to join `familyId`.
 *
 * Returns at most one recipient. If the host has no usable number the request
 * simply carries no SMS — the in-app pending badge is still the source of
 * truth, so nothing is lost.
 */
export async function joinRequestRecipients({ familyId, userId }) {
  const context = await getFamilyContext(familyId);
  if (!context) return [];
  const host = context.members.find(
    (m) => m.role === ROLE.HOST && m.status === STATUS.APPROVED && m.userId !== userId,
  );
  if (!host || !isUsable(host.phone)) return [];
  return [{ phone: host.phone, name: host.displayName || host.name, source: 'host' }];
}

/** Keep the first occurrence of each number; later duplicates are dropped. */
export function dedupe(recipients) {
  const seen = new Set();
  const out = [];
  for (const r of recipients) {
    if (!r?.phone || seen.has(r.phone)) continue;
    seen.add(r.phone);
    out.push(r);
  }
  return out;
}
