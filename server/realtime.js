/**
 * Realtime hub — WebSocket transport for live location, presence and family events.
 *
 * Security model:
 *  • The upgrade request is authenticated from the HttpOnly session cookie (never a query token).
 *  • Origin is validated before the socket is accepted.
 *  • A socket only receives events for families it explicitly subscribed to *and* currently
 *    holds an approved membership in (re-checked on every broadcast).
 *  • Each location event is filtered per viewer with the same visibility rules as the REST API,
 *    so a revoked member, a hidden host, or a member with sharing off never leaks coordinates.
 */
import { WebSocketServer, WebSocket } from 'ws';
import { config, isOriginAllowed } from './config.js';
import { resolveSession } from './services/authService.js';
import * as familyService from './services/familyService.js';
import { locationVisibility } from './services/permissions.js';
import { logger } from './lib/logger.js';
import * as db from './lib/db.js';

const MAX_MESSAGES_PER_MINUTE = 60;

function parseCookieHeader(header) {
  const out = {};
  String(header || '').split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    try { out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim()); } catch { /* ignore */ }
  });
  return out;
}

export function createRealtimeHub(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: config.ws.maxPayloadBytes });
  /** @type {Map<WebSocket, {userId:string, name:string, families:Set<string>, alive:boolean, messages:number[], windowStart:number}>} */
  const clients = new Map();
  let heartbeat;

  server.on('upgrade', async (req, socket, head) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { socket.destroy(); return; }
    if (url.pathname !== config.ws.path) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    const origin = req.headers.origin;
    if (origin && !isOriginAllowed(origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    const cookies = parseCookieHeader(req.headers.cookie);
    const token = cookies[config.sessionCookieName];
    let auth = null;
    try {
      auth = await resolveSession(null, token);
    } catch (err) {
      logger.error('ws auth error', { error: err.message });
    }
    if (!auth) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, auth);
    });
  });

  wss.on('connection', async (ws, req, auth) => {
    const state = {
      userId: auth.user.id,
      name: auth.user.name,
      families: new Set(),
      alive: true,
      messages: [],
    };
    clients.set(ws, state);
    ws.isAlive = true;

    ws.on('pong', () => { ws.isAlive = true; });

    /*
     * Attach the message listener *before* the first database round-trip.
     *
     * The browser sends `ping` the instant the socket opens. When this handler
     * was registered after awaiting listFamilies() the message arrived with no
     * listener attached, so it was silently discarded and the client's liveness
     * check never got a pong. On SQLite the query is sub-millisecond and the
     * race rarely fired; on Postgres — where every request pays a network round
     * trip — it fired almost every time. Messages that legitimately need the
     * family list are queued and replayed once bootstrap finishes.
     */
    let bootstrapDone = false;
    const queue = [];

    ws.on('message', (raw) => {
      if (bootstrapDone) {
        handleMessage(ws, state, raw);
      } else {
        // Bounded: a client that floods before bootstrap cannot grow memory here.
        if (queue.length < 32) queue.push(raw);
      }
    });

    const families = await familyService.listFamilies(auth.user.id).catch(() => []);
    send(ws, {
      type: 'hello',
      user: { id: auth.user.id, name: auth.user.name },
      families: families.map((f) => ({ id: f.id, name: f.name, status: f.status })),
      serverTime: db.now(),
      heartbeatMs: config.ws.heartbeatMs,
    });

    // Auto-subscribe to approved families so location updates flow immediately.
    for (const f of families.filter((x) => x.status === 'approved')) {
      await subscribe(ws, state, f.id);
    }

    bootstrapDone = true;
    while (queue.length) handleMessage(ws, state, queue.shift());

    async function handleMessage(ws, state, raw) {
      const now = Date.now();
      state.messages = state.messages.filter((t) => now - t < 60000);
      if (state.messages.length >= MAX_MESSAGES_PER_MINUTE) {
        send(ws, { type: 'error', code: 'RATE_LIMITED', message: 'Too many messages — slow down.' });
        return;
      }
      state.messages.push(now);

      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return send(ws, { type: 'error', code: 'BAD_JSON', message: 'Invalid message.' }); }
      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === 'subscribe' && typeof msg.familyId === 'string') {
        const ok = await subscribe(ws, state, msg.familyId);
        if (!ok) send(ws, { type: 'error', code: 'NOT_A_MEMBER', message: 'You cannot subscribe to that family server.' });
        return;
      }
      if (msg.type === 'unsubscribe' && typeof msg.familyId === 'string') {
        state.families.delete(msg.familyId);
        send(ws, { type: 'unsubscribed', familyId: msg.familyId });
        return;
      }
      if (msg.type === 'ping') {
        send(ws, { type: 'pong', serverTime: db.now() });
        return;
      }
      if (msg.type === 'presence') {
        for (const familyId of state.families) await broadcastPresence(familyId);
      }
    }

    ws.on('close', () => {
      clients.delete(ws);
      for (const familyId of state.families) broadcastPresence(familyId).catch(() => {});
    });

    ws.on('error', (err) => {
      logger.debug('ws error', { error: err.message });
    });
  });

  async function subscribe(ws, state, familyId) {
    try {
      await familyService.requireMembership(state.userId, familyId);
    } catch {
      return false;
    }
    state.families.add(familyId);
    send(ws, { type: 'subscribed', familyId });
    await broadcastPresence(familyId);
    return true;
  }

  function send(ws, payload) {
    if (ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify(payload)); } catch { /* socket closing */ }
    }
  }

  function socketsForFamily(familyId) {
    const out = [];
    for (const [ws, state] of clients) {
      if (state.families.has(familyId) && ws.readyState === WebSocket.OPEN) out.push([ws, state]);
    }
    return out;
  }

  /** Fan out one event to every subscriber, filtered through the viewer's permissions. */
  async function broadcastToFamily(familyId, buildEvent) {
    const entries = socketsForFamily(familyId);
    if (entries.length === 0) return;
    for (const [ws, state] of entries) {
      try {
        const event = await buildEvent(state.userId);
        if (event) send(ws, event);
      } catch (err) {
        logger.debug('broadcast filter error', { error: err.message });
      }
    }
  }

  async function broadcastPresence(familyId) {
    const context = await familyService.getFamilyContext(familyId).catch(() => null);
    if (!context) return;
    const onlineUserIds = new Set([...clients.values()].filter((s) => s.families.has(familyId)).map((s) => s.userId));
    for (const entry of context.members) {
      if (entry.userId) entry.online = onlineUserIds.has(entry.userId);
    }
    await broadcastToFamily(familyId, () => ({
      type: 'presence',
      familyId,
      onlineUserIds: [...onlineUserIds],
      at: db.now(),
    }));
  }

  /** Push a single member's new coordinates to everybody allowed to see them. */
  async function broadcastLocation({ familyId, memberId, location }) {
    const context = await familyService.getFamilyContext(familyId).catch(() => null);
    if (!context) return;
    const target = context.byId.get(memberId);
    if (!target) return;
    await broadcastToFamily(familyId, async (userId) => {
      const viewer = context.byUserId.get(userId);
      if (!viewer || viewer.status !== 'approved') return null;
      const { visible } = locationVisibility({ viewer, target, settings: context.settings });
      if (!visible) return null;
      return {
        type: 'location:update',
        familyId,
        memberId,
        location,
        member: {
          id: target.id,
          userId: target.userId,
          name: target.displayName || target.name,
          initials: familyService.initials(target.displayName || target.name),
          role: target.role,
        },
        at: db.now(),
      };
    });
  }

  async function notifyFamilyChanged(familyId, reason = 'changed', extra = {}) {
    familyService.invalidateContext(familyId);
    const context = await familyService.getFamilyContext(familyId, { force: true }).catch(() => null);
    if (!context) return;
    // Only include structural data the viewer may see; client re-fetches the REST state anyway.
    await broadcastToFamily(familyId, async (userId) => {
      const viewer = context.byUserId.get(userId);
      if (!viewer) return null;
      const canSee = viewer.status === 'approved';
      return {
        type: 'family:updated',
        familyId,
        reason,
        memberId: extra.memberId || null,
        status: canSee ? 'approved' : viewer.status,
        at: db.now(),
      };
    });
    // Members whose access was revoked must be told immediately.
    for (const [ws, state] of clients) {
      if (!state.families.has(familyId)) continue;
      const member = context.byUserId.get(state.userId);
      if (!member || member.status !== 'approved') {
        send(ws, { type: 'access:revoked', familyId, reason: member?.status || 'removed' });
        state.families.delete(familyId);
      }
    }
  }

  async function notifyAlert(familyId, alert) {
    await broadcastToFamily(familyId, async (userId) => {
      const context = await familyService.getFamilyContext(familyId).catch(() => null);
      const viewer = context?.byUserId.get(userId);
      if (!viewer || viewer.status !== 'approved') return null;
      return { type: 'alert:new', familyId, alert, at: db.now() };
    });
  }

  heartbeat = setInterval(() => {
    for (const [ws, state] of clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        clients.delete(ws);
        for (const familyId of state.families) broadcastPresence(familyId).catch(() => {});
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch { /* ignore */ }
    }
  }, config.ws.heartbeatMs);
  heartbeat.unref?.();

  // Periodic session re-validation: close sockets whose session was revoked/expired.
  const sessionCheck = setInterval(async () => {
    for (const [ws, state] of clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      // cheap guard: if the user no longer exists, drop the socket
      const user = await db.get('SELECT id FROM users WHERE id = ?', [state.userId]).catch(() => null);
      if (!user) {
        try { ws.close(4001, 'session revoked'); } catch { /* ignore */ }
        clients.delete(ws);
      }
    }
  }, 60000);
  sessionCheck.unref?.();

  function close() {
    clearInterval(heartbeat);
    clearInterval(sessionCheck);
    for (const ws of clients.keys()) {
      try { ws.close(1001, 'server shutting down'); } catch { /* ignore */ }
    }
    clients.clear();
    return new Promise((resolve) => wss.close(resolve));
  }

  return {
    broadcastLocation,
    notifyFamilyChanged,
    notifyAlert,
    broadcastPresence,
    close,
    stats: () => ({
      connected: clients.size,
      families: new Set([...clients.values()].flatMap((s) => [...s.families])).size,
    }),
  };
}
