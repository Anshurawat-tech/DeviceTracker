/** Minimal observable app state (no framework, no dependencies). */

const listeners = new Set();

export const state = {
  config: null,
  me: null, // { user, csrfToken, session, activeSessionCount }
  familyState: null, // payload from /api/family/state
  familyId: null,
  families: [],
  locations: new Map(), // memberId -> location object
  trailMemberId: null, // member whose 24h journey is currently drawn, if any
  addresses: new Map(), // memberId -> reverse geocode result
  onlineUserIds: new Set(),
  wsStatus: 'offline', // connecting | online | reconnecting | offline
  view: 'overview',
  mapMode: 'street',
  geo: {
    status: 'idle', // idle | requesting | live | paused | blocked | unavailable | error
    position: null, // { latitude, longitude, accuracy, heading, speed, at }
    watching: false,
    error: null,
    permission: 'unknown', // unknown | granted | denied | prompt
  },
  sharing: false,
  lastSyncAt: null,
  alerts: [],
  installPrompt: null,
  busy: new Set(), // keys of in-flight actions for button loading states
};

export function setState(patch) {
  Object.assign(state, patch);
  emit();
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

let scheduled = false;
export function emit() {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    for (const fn of listeners) {
      try { fn(state); } catch (err) { console.error('[store] listener failed', err); }
    }
  });
}

export function setBusy(key, value) {
  if (value) state.busy.add(key);
  else state.busy.delete(key);
  emit();
}

export function isBusy(key) {
  return state.busy.has(key);
}

/** Active family object from the last state payload. */
export function activeFamily() {
  return state.familyState?.family || null;
}

export function myMember() {
  const fs = state.familyState;
  if (!fs?.members) return null;
  return fs.members.find((m) => m.isSelf) || null;
}

export function memberById(id) {
  return state.familyState?.members?.find((m) => m.id === id) || null;
}

export function memberByUserId(userId) {
  return state.familyState?.members?.find((m) => m.userId === userId) || null;
}

export function locationFor(memberId) {
  return state.locations.get(memberId) || null;
}

/** Members that currently have a visible location, ordered: host, self, then others. */
export function visibleMembers() {
  const members = state.familyState?.members || [];
  return members
    .filter((m) => m.canSeeLocation && (m.location || state.locations.has(m.id)))
    .map((m) => ({ ...m, location: state.locations.get(m.id) || m.location }))
    .filter((m) => m.location)
    .sort((a, b) => {
      if (a.isHost !== b.isHost) return a.isHost ? -1 : 1;
      if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
}
