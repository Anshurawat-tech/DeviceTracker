/** Data layer: all REST calls, state hydration, geocoding cache, sharing controls. */
import { api, setCsrfToken, ApiError } from './api.js';
import { state, setState, activeFamily, myMember, setBusy } from './store.js';
import { toastError, toastWarn } from './ui.js';

/* ------------------------------------------------------------------ config */
export async function loadConfig() {
  if (state.config) return state.config;
  const config = await api.get('/api/config');
  setState({ config });
  return config;
}

/* -------------------------------------------------------------------- auth */
export async function loadMe() {
  try {
    const me = await api.get('/api/auth/me');
    setCsrfToken(me.csrfToken);
    setState({ me });
    return me;
  } catch (err) {
    if (err.status === 401) {
      setState({ me: null });
      return null;
    }
    throw err;
  }
}

export async function login({ phone, password }) {
  const result = await api.post('/api/auth/login', { phone, password });
  setCsrfToken(result.csrfToken);
  setState({ me: result });
  return result;
}

export async function signup({ name, phone, password, confirmPassword }) {
  const result = await api.post('/api/auth/signup', { name, phone, password, confirmPassword });
  setCsrfToken(result.csrfToken);
  setState({ me: result });
  return result;
}

export async function logout() {
  try { await api.post('/api/auth/logout', {}); } catch { /* best effort */ }
  setCsrfToken(null);
  setState({ me: null, familyState: null, families: [], locations: new Map(), onlineUserIds: new Set() });
}

export async function changePassword(payload) {
  return api.post('/api/auth/password', payload);
}

export async function updateProfile(name) {
  return api.patch('/api/profile', { name });
}

/* ------------------------------------------------------------ family state */
export async function loadFamilyState({ familyId = state.familyId, silent = false } = {}) {
  if (!silent) setBusy('load-state', true);
  try {
    const data = await api.get('/api/family/state', { familyId: familyId || undefined });
    applyFamilyState(data);
    return data;
  } catch (err) {
    if (err.status === 401) return null;
    if (!silent) throw err;
    return null;
  } finally {
    if (!silent) setBusy('load-state', false);
  }
}

export function applyFamilyState(data) {
  const locations = new Map();
  for (const m of data.members || []) {
    if (m.location) {
      locations.set(m.id, m.location);
    }
  }
  // keep streaming positions for members whose REST payload has no row yet
  for (const [id, loc] of state.locations) {
    if (!locations.has(id) && data.members?.some((m) => m.id === id && m.canSeeLocation)) {
      locations.set(id, loc);
    }
  }
  setState({
    familyState: data,
    familyId: data.activeFamilyId || null,
    families: data.families || [],
    locations,
    alerts: data.alerts || [],
    lastSyncAt: new Date().toISOString(),
  });
}

/* ---------------------------------------------------------------- families */
export async function createFamily(name) {
  setBusy('create-family', true);
  try {
    const result = await api.post('/api/family/create', { name });
    if (result.state) applyFamilyState(result.state);
    return result;
  } finally {
    setBusy('create-family', false);
  }
}

export async function joinFamily(inviteCode) {
  setBusy('join-family', true);
  try {
    const result = await api.post('/api/family/join', { inviteCode });
    await loadFamilyState({ silent: true });
    return result;
  } finally {
    setBusy('join-family', false);
  }
}

export async function selectFamily(familyId) {
  setState({ familyId, locations: new Map() });
  return loadFamilyState({ familyId });
}

export async function rotateInvite() {
  const family = activeFamily();
  if (!family) throw new ApiError('Join a family server first.');
  return api.post('/api/family/invite/rotate', { familyId: family.id });
}

export async function renameFamily(name) {
  const family = activeFamily();
  return api.patch('/api/family/rename', { familyId: family.id, name });
}

/* ------------------------------------------------------------- moderation */
export async function approveMember(memberId) {
  const family = activeFamily();
  return api.post('/api/family/approve', { familyId: family.id, memberId });
}

export async function revokeMember(memberId) {
  const family = activeFamily();
  return api.post('/api/family/revoke', { familyId: family.id, memberId });
}

export async function removeMember(memberId) {
  const family = activeFamily();
  return api.del('/api/family/member', { familyId: family.id, memberId });
}

export async function updateMember(memberId, payload) {
  const family = activeFamily();
  return api.patch('/api/family/member', { familyId: family.id, memberId, ...payload });
}

export async function updateFamilySettings(settings) {
  const family = activeFamily();
  return api.patch('/api/family/settings', { familyId: family.id, ...settings });
}

export async function updateMyFamilyPreferences(payload) {
  const family = activeFamily();
  return api.patch('/api/family/me', { familyId: family.id, ...payload });
}

/* -------------------------------------------------------------- locations */
export async function fetchLocations({ silent = true } = {}) {
  try {
    const data = await api.get('/api/locations', { familyId: state.familyId || undefined });
    const locations = new Map(state.locations);
    for (const item of data.locations || []) {
      if (item.location) locations.set(item.memberId, item.location);
    }
    setState({ locations });
    return data;
  } catch (err) {
    if (!silent) throw err;
    return null;
  }
}

export async function reverseGeocode(memberId, lat, lng) {
  const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
  const entry = state.addresses.get(memberId);
  if (entry && entry.key === key && Date.now() - entry.fetchedAt < 5 * 60 * 1000) return entry.data;
  try {
    const data = await api.get('/api/geocode/reverse', { lat, lng });
    state.addresses.set(memberId, { key, data, fetchedAt: Date.now() });
    setState({ addresses: state.addresses });
    return data;
  } catch (err) {
    const fallback = err.details?.fallback || err.fallback;
    if (fallback) {
      state.addresses.set(memberId, { key, data: fallback, fetchedAt: Date.now(), stale: true });
      setState({ addresses: state.addresses });
      return fallback;
    }
    return null;
  }
}

/* ------------------------------------------------------------------ safety */
export async function raiseSOS({ latitude, longitude, accuracy, message } = {}) {
  const family = activeFamily();
  return api.post('/api/safety/sos', {
    familyId: family?.id,
    latitude, longitude, accuracy, message,
  });
}

export async function resolveAlert(alertId) {
  const family = activeFamily();
  return api.post(`/api/safety/alerts/${encodeURIComponent(alertId)}/resolve`, { familyId: family?.id });
}

/**
 * A member's last 24 hours.
 *
 * Not cached: a trail is only useful if it is current, and the server is the
 * only place that knows whether this viewer is still allowed to see it. A
 * client-side copy would keep showing a trail after access was revoked.
 */
export async function loadHistory(memberId) {
  return api.get('/api/locations/history', {
    familyId: state.familyId || undefined,
    memberId: memberId || undefined,
  });
}

export async function loadAlerts() {
  const data = await api.get('/api/safety/alerts', { familyId: state.familyId || undefined });
  setState({ alerts: data.alerts || [] });
  return data.alerts || [];
}

export async function loadContacts() {
  return api.get('/api/safety/contacts');
}

export async function addContact(payload) {
  return api.post('/api/safety/contacts', payload);
}

export async function deleteContact(id) {
  return api.del(`/api/safety/contacts/${encodeURIComponent(id)}`);
}

/* ----------------------------------------------------------------- devices */
export async function loadSessions() {
  return api.get('/api/account/sessions');
}

export async function revokeSession(id) {
  return api.del(`/api/account/sessions/${encodeURIComponent(id)}`);
}

export async function revokeOtherSessions() {
  return api.post('/api/account/sessions/revoke-all', {});
}

export async function clearLocalSession() {
  try { await api.post('/api/account/clear-local-session', {}); } catch { /* ignore */ }
  setCsrfToken(null);
}

/* ------------------------------------------------------------------ health */
export async function loadHealth() {
  return api.get('/api/health');
}

export function handleActionError(err, fallback = 'Something went wrong. Please try again.') {
  if (err instanceof ApiError) {
    if (err.code === 'OFFLINE') {
      toastWarn('You are offline. Changes will need to be retried when you reconnect.');
      return;
    }
    toastError(err.message || fallback);
    return;
  }
  console.error(err);
  toastError(fallback);
}

export { myMember };
