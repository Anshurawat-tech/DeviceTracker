/**
 * Geolocation lifecycle: permission state, high-accuracy watch, throttled uploads.
 *
 * Browser reality: when the tab is closed or the OS suspends the browser, the
 * watch stops. We surface that honestly in the UI and stop uploads while paused.
 */
import { state, setState, emit } from './store.js';
import { api } from './api.js';
import { toastError, toastWarn } from './ui.js';

const UPLOAD_INTERVAL_MS = 8000; // at most one POST /api/location every 8s
const MIN_DISTANCE_M = 3;

let watchId = null;
let undelivered = null; // latest position not yet sent
let uploadTimer = null;
let lastUpload = { at: 0, lat: null, lng: null };
const listeners = new Set();

export function onGeoUpdate(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function notifyGeo() {
  emit();
  for (const fn of listeners) {
    try { fn(state.geo); } catch (err) { console.error('[geo] listener', err); }
  }
}

export function geoSupported() {
  return typeof navigator !== 'undefined' && 'geolocation' in navigator;
}

export async function refreshPermission() {
  if (!geoSupported()) {
    state.geo.permission = 'unsupported';
    return 'unsupported';
  }
  if (!navigator.permissions?.query) {
    return state.geo.permission;
  }
  try {
    const result = await navigator.permissions.query({ name: 'geolocation' });
    state.geo.permission = result.state;
    result.onchange = () => {
      state.geo.permission = result.state;
      if (result.state === 'denied' && state.geo.watching) {
        handleBlocked();
      }
      notifyGeo();
    };
    return result.state;
  } catch {
    return state.geo.permission;
  }
}

function handleBlocked() {
  stopWatch({ keepState: true });
  setState({
    geo: { ...state.geo, status: 'blocked', watching: false, error: 'Location permission was denied.' },
    sharing: false,
  });
  notifyGeo();
}

function toPosition(pos) {
  return {
    latitude: pos.coords.latitude,
    longitude: pos.coords.longitude,
    accuracy: pos.coords.accuracy,
    heading: Number.isFinite(pos.coords.heading) ? pos.coords.heading : null,
    speed: Number.isFinite(pos.coords.speed) ? pos.coords.speed : null,
    altitude: Number.isFinite(pos.coords.altitude) ? pos.coords.altitude : null,
    at: new Date(pos.timestamp || Date.now()).toISOString(),
  };
}

function onPosition(pos) {
  const position = toPosition(pos);
  setState({
    geo: { ...state.geo, status: state.geo.status === 'paused' ? 'paused' : 'live', position, error: null, permission: 'granted' },
  });
  if (state.sharing) queueUpload(position);
  notifyGeo();
}

function mapGeoError(err) {
  switch (err.code) {
    case 1: return { status: 'blocked', message: 'Location permission is blocked. Enable it in your browser settings (site permissions) and try again.' };
    case 2: return { status: 'unavailable', message: 'Your device could not determine a position. Move near a window or check that GPS is on.' };
    case 3: return { status: 'error', message: 'Getting your location timed out. Please try again.' };
    default: return { status: 'error', message: 'Location is unavailable right now.' };
  }
}

function onError(err) {
  const { status, message } = mapGeoError(err);
  if (status === 'blocked') {
    handleBlocked();
    return;
  }
  setState({ geo: { ...state.geo, status, error: message } });
  notifyGeo();
}

export async function startWatching({ silent = false } = {}) {
  if (!geoSupported()) {
    setState({ geo: { ...state.geo, status: 'unavailable', error: 'This browser does not support geolocation.' } });
    notifyGeo();
    if (!silent) toastError('This browser does not support geolocation.');
    return false;
  }
  if (state.geo.watching && state.geo.status === 'live') return true;

  await refreshPermission();
  setState({ geo: { ...state.geo, status: 'requesting', error: null } });
  notifyGeo();

  return new Promise((resolve) => {
    let settled = false;
    const watchdog = setTimeout(() => {
      if (settled) return;
      settled = true;
      setState({ geo: { ...state.geo, status: 'error', error: 'No position received. Check that location services are enabled on your device.' } });
      notifyGeo();
      if (!silent) toastWarn('Still waiting for a GPS fix. Check your device location settings.');
      resolve(false);
    }, 25000);

    try {
      watchId = navigator.geolocation.watchPosition(
        (pos) => {
          onPosition(pos);
          if (!settled) {
            settled = true;
            clearTimeout(watchdog);
            resolve(true);
          }
        },
        (err) => {
          onError(err);
          if (!settled) {
            settled = true;
            clearTimeout(watchdog);
            resolve(false);
          }
        },
        { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 },
      );
    } catch (err) {
      settled = true;
      clearTimeout(watchdog);
      onError({ code: 2 });
      resolve(false);
      return;
    }
    setState({
      geo: { ...state.geo, watching: true, status: state.geo.position ? 'live' : 'requesting' },
    });
    notifyGeo();
  });
}

export function stopWatch({ keepState = false } = {}) {
  if (watchId !== null) {
    try { navigator.geolocation.clearWatch(watchId); } catch { /* ignore */ }
    watchId = null;
  }
  clearInterval(uploadTimer);
  uploadTimer = null;
  if (!keepState) {
    setState({ geo: { ...state.geo, watching: false, status: 'idle' } });
    notifyGeo();
  }
}

export function pauseSharing() {
  stopWatch({ keepState: true });
  setState({ geo: { ...state.geo, watching: false, status: 'paused' }, sharing: false });
  notifyGeo();
}

/* ---------------------------------------------------------------- uploads */
function queueUpload(position) {
  undelivered = position;
  if (uploadTimer) return;
  const elapsed = Date.now() - lastUpload.at;
  const wait = Math.max(0, UPLOAD_INTERVAL_MS - elapsed);
  uploadTimer = setTimeout(flushUpload, wait);
}

function movedEnough(position) {
  if (lastUpload.lat === null) return true;
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(position.latitude - lastUpload.lat);
  const dLng = toRad(position.longitude - lastUpload.lng);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lastUpload.lat)) * Math.cos(toRad(position.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a)) >= MIN_DISTANCE_M;
}

async function flushUpload() {
  uploadTimer = null;
  const position = undelivered;
  if (!position || !state.sharing) return;
  undelivered = null;
  if (!movedEnough(position) && Date.now() - lastUpload.at < UPLOAD_INTERVAL_MS * 3) {
    // still schedule the next tick so accuracy freshness is maintained
    uploadTimer = setTimeout(flushUpload, 1000);
    return;
  }
  try {
    await api.post('/api/location', {
      latitude: position.latitude,
      longitude: position.longitude,
      accuracy: position.accuracy,
      heading: position.heading,
      speed: position.speed,
      familyId: state.familyId || undefined,
    });
    lastUpload = { at: Date.now(), lat: position.latitude, lng: position.longitude };
    // reflect our own position immediately
    const me = state.familyState?.members?.find((m) => m.isSelf);
    if (me) {
      state.locations.set(me.id, {
        latitude: position.latitude,
        longitude: position.longitude,
        accuracy: position.accuracy,
        heading: position.heading,
        speed: position.speed,
        updatedAt: new Date().toISOString(),
        ageSeconds: 0,
      });
      emit();
      notifyGeo();
    }
  } catch (err) {
    if (err.code === 'SHARING_DISABLED' || err.code === 'PENDING_APPROVAL' || err.code === 'MEMBERSHIP_REVOKED') {
      setState({ sharing: false, geo: { ...state.geo, status: 'paused' } });
      toastError(err.message);
      notifyGeo();
      return;
    }
    if (err.code !== 'OFFLINE' && err.code !== 'RATE_LIMITED') {
      console.warn('[geo] upload failed', err.message);
    }
    undelivered = undelivered || position; // retry next tick
    if (state.sharing) uploadTimer = setTimeout(flushUpload, UPLOAD_INTERVAL_MS);
  }
}

export async function beginSharing() {
  const ok = await startWatching();
  if (!ok) return false;
  setState({ sharing: true, geo: { ...state.geo, status: 'live' } });
  if (state.geo.position) {
    undelivered = state.geo.position;
    flushUpload();
  }
  notifyGeo();
  return true;
}

export async function endSharing({ clearServer = true } = {}) {
  stopWatch({ keepState: true });
  setState({ sharing: false, geo: { ...state.geo, watching: false, status: 'paused' } });
  notifyGeo();
  if (clearServer) {
    try {
      await api.del('/api/location', { familyId: state.familyId || undefined });
      const me = state.familyState?.members?.find((m) => m.isSelf);
      if (me) state.locations.delete(me.id);
      emit();
    } catch (err) {
      if (err.code !== 'OFFLINE') toastWarn('Location sharing stopped locally, but the server could not be notified.');
    }
  }
}

export function currentPosition() {
  return state.geo.position;
}

export function distanceMeters(a, b) {
  if (!a || !b) return Infinity;
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLng = toRad(b.longitude - a.longitude);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
