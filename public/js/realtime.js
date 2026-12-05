/** WebSocket client with automatic reconnection, heartbeats and typed events. */
import { state, setState, memberByUserId, emit } from './store.js';
import { api } from './api.js';
import { toastWarn, toastError } from './ui.js';

const MAX_BACKOFF = 15000;
const listeners = new Map(); // type -> Set<fn>

let socket = null;
let reconnectTimer = null;
let heartbeatTimer = null;
let attempt = 0;
let manuallyClosed = false;
let subscribedFamily = null;

export function onRealtime(type, fn) {
  if (!listeners.has(type)) listeners.set(type, new Set());
  listeners.get(type).add(fn);
  return () => listeners.get(type)?.delete(fn);
}

function fire(type, payload) {
  for (const fn of listeners.get(type) || []) {
    try { fn(payload); } catch (err) { console.error('[realtime] handler failed', err); }
  }
}

export function wsUrl() {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const path = state.config?.realtime?.path || '/ws';
  return `${protocol}//${window.location.host}${path}`;
}

function setStatus(status) {
  if (state.wsStatus === status) return;
  setState({ wsStatus: status });
  fire('status', status);
}

export function connect() {
  manuallyClosed = false;
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
  if (!navigator.onLine) { setStatus('offline'); return; }
  setStatus(attempt === 0 ? 'connecting' : 'reconnecting');

  let ws;
  try {
    ws = new WebSocket(wsUrl());
  } catch (err) {
    setStatus('offline');
    scheduleReconnect();
    return;
  }
  socket = ws;

  ws.addEventListener('open', () => {
    attempt = 0;
    setStatus('online');
    fire('open');
    startHeartbeat();
    if (subscribedFamily) send({ type: 'subscribe', familyId: subscribedFamily });
  });

  ws.addEventListener('message', (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    handleMessage(msg);
  });

  ws.addEventListener('close', (event) => {
    stopHeartbeat();
    socket = null;
    if (manuallyClosed) { setStatus('offline'); return; }
    if (event.code === 4001) {
      setStatus('offline');
      window.dispatchEvent(new CustomEvent('fc:unauthorized'));
      return;
    }
    setStatus(navigator.onLine ? 'reconnecting' : 'offline');
    scheduleReconnect();
  });

  ws.addEventListener('error', () => {
    // 'close' follows; nothing to do here.
  });
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  if (manuallyClosed) return;
  attempt += 1;
  const delay = Math.min(MAX_BACKOFF, 700 * 2 ** Math.min(attempt, 5)) + Math.random() * 400;
  reconnectTimer = setTimeout(() => {
    if (!manuallyClosed) connect();
  }, delay);
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => send({ type: 'ping' }), 25000);
}
function stopHeartbeat() {
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

export function send(payload) {
  if (socket?.readyState === WebSocket.OPEN) {
    try { socket.send(JSON.stringify(payload)); return true; } catch { return false; }
  }
  return false;
}

export function subscribeFamily(familyId) {
  subscribedFamily = familyId;
  if (familyId) send({ type: 'subscribe', familyId });
}

export function disconnect() {
  manuallyClosed = true;
  clearTimeout(reconnectTimer);
  stopHeartbeat();
  try { socket?.close(1000, 'client closing'); } catch { /* ignore */ }
  socket = null;
  setStatus('offline');
}

async function handleMessage(msg) {
  switch (msg.type) {
    case 'hello':
    case 'pong':
    case 'subscribed':
      return;
    case 'presence': {
      setState({ onlineUserIds: new Set(msg.onlineUserIds || []) });
      fire('presence', msg);
      return;
    }
    case 'location:update': {
      const member = msg.member || {};
      const local = memberByUserId(member.userId);
      const memberId = msg.memberId || local?.id;
      if (!memberId || !msg.location) return;
      // Authorization is enforced server-side; ignore anything for unknown members.
      if (!state.familyState?.members?.some((m) => m.id === memberId)) return;
      state.locations.set(memberId, msg.location);
      setState({ locations: state.locations, lastSyncAt: new Date().toISOString() });
      fire('location', { memberId, location: msg.location, member: local || member });
      return;
    }
    case 'family:updated': {
      fire('family', msg);
      try {
        const { loadFamilyState } = await import('./data.js');
        await loadFamilyState({ silent: true });
        fire('state', msg);
      } catch { /* next refresh will catch up */ }
      return;
    }
    case 'alert:new': {
      if (msg.alert) {
        state.alerts = [msg.alert, ...state.alerts].slice(0, 20);
        setState({ alerts: state.alerts });
      }
      fire('alert', msg.alert);
      return;
    }
    case 'access:revoked': {
      toastError('Your access to this family server was revoked by the host.');
      fire('revoked', msg);
      try {
        const { loadFamilyState } = await import('./data.js');
        await loadFamilyState({ silent: true });
      } catch { /* ignore */ }
      return;
    }
    case 'error': {
      if (msg.code === 'RATE_LIMITED') toastWarn('Realtime connection is sending too many updates.');
      return;
    }
    default:
      return;
  }
}

export function installNetworkWatchers() {
  window.addEventListener('online', () => {
    setState({ wsStatus: 'reconnecting' });
    connect();
  });
  window.addEventListener('offline', () => {
    setState({ wsStatus: 'offline' });
    fire('status', 'offline');
  });
}
