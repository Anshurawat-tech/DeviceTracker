/** Dashboard view renderers. Pure-ish HTML composition from state + helpers. */
import {
  state, activeFamily, myMember, visibleMembers,
} from './store.js';
import { THEMES, THEME_META, currentTheme } from './theme.js';
import {
  avatar, esc, firstName, greetingFor, relativeTime, clockTime, fullDate, formatCoord,
  formatAccuracy, formatAge, statusBadge, emptyState, describeHiddenReason, toneFor, initials,
} from './ui.js';
import { icon } from './icons.js';
import { attachMap, updateMapData } from './maps.js';

/* ------------------------------------------------------------- fragments */
function noFamilyCard() {
  return `
    <div class="card">
      <div class="card-header">
        <h2>${icon('users')} Start your family circle</h2>
        <span class="badge badge-blue">Setup</span>
      </div>
      <div class="card-body">
        <p class="small muted" style="margin-bottom:16px">
          Create a private family server and share the invite code with people you trust — or join an existing
          one. Nothing is visible to anyone until the host approves them.
        </p>
        <div class="grid grid-2">
          <div class="panel">
            <div class="row" style="margin-bottom:8px"><span class="stat-icon purple">${icon('server')}</span><strong>Create a family</strong></div>
            <p class="tiny muted" style="margin-bottom:12px">You become the host: approve members, revoke access and control location visibility.</p>
            <button class="btn btn-primary btn-block" type="button" data-action="open-create">${icon('plus')} Create family server</button>
          </div>
          <div class="panel">
            <div class="row" style="margin-bottom:8px"><span class="stat-icon green">${icon('key')}</span><strong>Join with a code</strong></div>
            <p class="tiny muted" style="margin-bottom:12px">Got an invite code like <span class="mono">FC-7N4K2</span>? Request to join and the host will approve you.</p>
            <button class="btn btn-outline btn-block" type="button" data-action="open-join">${icon('log-in')} Join a family</button>
          </div>
        </div>
      </div>
    </div>`;
}

function pendingFamilyCard(family) {
  return `
    <div class="card">
      <div class="card-body">
        <div class="row" style="align-items:flex-start;gap:14px">
          <span class="stat-icon amber">${icon('clock')}</span>
          <div class="grow">
            <h2 style="font-size:1.05rem;margin-bottom:4px">Waiting for approval — ${esc(family.name)}</h2>
            <p class="small muted">The host needs to approve your request before locations are shared. Live data stays hidden until then.</p>
            <div class="row" style="margin-top:14px">
              <span class="badge badge-amber">${icon('clock')} Request pending</span>
              <button class="btn btn-sm btn-ghost" type="button" data-action="refresh">${icon('refresh')} Check again</button>
            </div>
          </div>
        </div>
      </div>
    </div>`;
}

function revokedFamilyCard(family) {
  return `
    <div class="alert alert-error" style="margin-bottom:16px">
      ${icon('user-x')}
      <div><strong>Access revoked.</strong> The host of ${esc(family.name)} removed your access. Stored coordinates were deleted. You can request to join again with the invite code.</div>
    </div>
    <div class="card"><div class="card-body">
      <button class="btn btn-primary" type="button" data-action="open-join">${icon('key')} Request to join again</button>
    </div></div>`;
}

function familySwitcher() {
  const { families, familyId } = state;
  if (!families || families.length < 2) return '';
  return `<div class="card"><div class="card-body" style="padding:12px 14px">
    <label class="label" for="family-switcher" style="margin-bottom:6px">Family server</label>
    <select class="select" id="family-switcher">
      ${families.map((f) => `<option value="${esc(f.id)}" ${f.id === familyId ? 'selected' : ''}>${esc(f.name)} — ${esc(f.status)}${f.isHost ? ' (host)' : ''}</option>`).join('')}
    </select>
  </div></div>`;
}

function inviteCard(family) {
  if (!family?.inviteCode) return '';
  return `<div class="card">
    <div class="card-header">
      <h2>${icon('key')} Add member</h2>
      <span class="badge badge-purple">Host only</span>
    </div>
    <div class="card-body">
      <p class="tiny muted" style="margin-bottom:10px">Share this code with someone you want in the circle. They join as <strong>pending</strong> until you approve them.</p>
      <div class="invite-box">
        <span class="invite-code" id="invite-code-value">${esc(family.inviteCode)}</span>
        <button class="btn btn-sm btn-primary" type="button" data-action="copy-invite">${icon('copy')} Copy</button>
      </div>
      <div class="row" style="margin-top:12px">
        <button class="btn btn-sm btn-ghost" type="button" data-action="rotate-invite">${icon('refresh')} New code</button>
        <button class="btn btn-sm btn-ghost" type="button" data-action="open-join">${icon('user-plus')} Join another</button>
      </div>
    </div>
  </div>`;
}

function statTiles() {
  const family = activeFamily();
  const members = state.familyState?.members || [];
  const approved = members.filter((m) => m.status === 'approved');
  const sharingCount = approved.filter((m) => m.permissions?.canShareLocation).length;
  const pendingCount = state.familyState?.pending?.length || 0;
  const onlineCount = state.onlineUserIds.size || (state.wsStatus === 'online' ? 1 : 0);
  return `<div class="stat-grid">
    <div class="stat">
      <span class="stat-icon blue">${icon('users')}</span>
      <div class="stat-meta"><strong>${approved.length}</strong><span>Approved members</span></div>
    </div>
    <div class="stat">
      <span class="stat-icon green">${icon('navigation')}</span>
      <div class="stat-meta"><strong>${sharingCount}</strong><span>Sharing location</span></div>
    </div>
    <div class="stat">
      <span class="stat-icon ${pendingCount ? 'amber' : 'purple'}">${icon('clock')}</span>
      <div class="stat-meta"><strong>${pendingCount}</strong><span>Pending approvals</span></div>
    </div>
    <div class="stat">
      <span class="stat-icon ${state.wsStatus === 'online' ? 'green' : 'red'}">${icon('wifi')}</span>
      <div class="stat-meta"><strong>${state.wsStatus === 'online' ? 'Live' : state.wsStatus === 'reconnecting' ? 'Retry' : 'Offline'}</strong><span>Realtime · ${onlineCount} online</span></div>
    </div>
  </div>`;
}

export function myPosition() {
  const me = myMember();
  const loc = me ? state.locations.get(me.id) || me.location : null;
  if (loc) return loc;
  return state.geo.position ? { ...state.geo.position, updatedAt: state.geo.position.at, ageSeconds: 0 } : null;
}

export function currentLocationCard({ compact = false } = {}) {
  const pos = myPosition();
  const me = myMember();
  const addr = me ? state.addresses.get(me.id)?.data : null;
  const status = state.geo.status;
  const statusBadgeHtml = {
    live: '<span class="badge badge-green"><span class="dot-live"></span>Live</span>',
    paused: '<span class="badge badge-amber">Paused</span>',
    blocked: '<span class="badge badge-red">Blocked</span>',
    unavailable: '<span class="badge badge-red">Unavailable</span>',
    requesting: '<span class="badge badge-blue">Locating…</span>',
    error: '<span class="badge badge-red">Error</span>',
    idle: '<span class="badge badge-gray">Not sharing</span>',
  }[status] || '<span class="badge badge-gray">Not sharing</span>';

  const body = pos ? `
    <div class="loc-grid">
      <div class="loc-item"><dt>Latitude</dt><dd>${esc(formatCoord(pos.latitude, 'lat'))}</dd></div>
      <div class="loc-item"><dt>Longitude</dt><dd>${esc(formatCoord(pos.longitude, 'lng'))}</dd></div>
      <div class="loc-item"><dt>Accuracy</dt><dd>${esc(formatAccuracy(pos.accuracy))}</dd></div>
      <div class="loc-item" data-live="my-updated"><dt>Last updated</dt><dd>${esc(relativeTime(pos.updatedAt || pos.at))}</dd></div>
    </div>
    ${addr ? `<div class="address-block">
      <span class="addr-main">${esc(addr.name || addr.shortLabel || addr.displayName || 'Address unavailable')}</span>
      <span class="addr-sub">${esc(addr.displayName || '')}</span>
      <div class="addr-parts">
        ${addr.road ? `<span class="addr-part">${icon('road')}<span>Road</span>${esc(addr.road)}</span>` : ''}
        ${addr.neighbourhood ? `<span class="addr-part">${icon('home')}<span>Colony</span>${esc(addr.neighbourhood)}</span>` : ''}
        ${addr.city ? `<span class="addr-part">${icon('building')}<span>City</span>${esc(addr.city)}</span>` : ''}
        ${addr.postalCode ? `<span class="addr-part">${icon('mail')}<span>PIN</span>${esc(addr.postalCode)}</span>` : ''}
      </div>
    </div>` : `<p class="tiny muted" style="margin-top:10px">${state.geo.status === 'live' ? 'Looking up the address…' : 'Start sharing to see your street, colony and city.'}</p>`}
  ` : `<p class="small muted">No position yet. Tap <strong>Use my location</strong> to share where you are — your browser will ask for permission.</p>`;

  return `<div class="card">
    <div class="card-header">
      <h2>${icon('map-pin')} Current location</h2>
      <div class="row" style="gap:6px">
        ${statusBadgeHtml}
      </div>
    </div>
    <div class="card-body">
      ${body}
      ${state.geo.error ? `<div class="alert alert-warn" style="margin-top:12px">${icon('alert-triangle')}<div>${esc(state.geo.error)}</div></div>` : ''}
      <div class="row" style="margin-top:14px">
        ${state.sharing
    ? `<button class="btn btn-danger btn-sm" type="button" data-action="stop-sharing">${icon('pause')} Stop sharing</button>`
    : `<button class="btn btn-primary btn-sm" type="button" data-action="start-sharing">${icon('navigation')} Use my location</button>`}
        <button class="btn btn-sm btn-ghost" type="button" data-action="map-center">${icon('crosshair')} Center map</button>
        <button class="btn btn-sm btn-ghost" type="button" data-action="refresh-location">${icon('refresh')} Refresh address</button>
      </div>
      ${compact ? '' : `<p class="tiny muted" style="margin-top:10px">${icon('info')} Browser location sharing pauses when the tab is closed or your device suspends the browser. See Safety for details.</p>`}
    </div>
  </div>`;
}

export function memberCard(member, { manageable = false } = {}) {
  const loc = state.locations.get(member.id) || member.location;
  const addr = state.addresses.get(member.id)?.data;
  const online = member.isSelf ? state.sharing : state.onlineUserIds.has(member.userId);
  const badges = [];
  if (member.isSelf) badges.push('<span class="badge badge-green">You</span>');
  if (member.role === 'host') badges.push(`<span class="badge badge-host">${icon('crown')}Host</span>`);
  badges.push(statusBadge(member.status));
  if (member.permissions?.canShareLocation === false) badges.push('<span class="badge badge-gray">Sharing off</span>');

  const locationLine = loc
    ? `<div class="member-loc" data-member-loc="${esc(member.id)}">
         <span class="loc-name">${icon('map-pin')} ${esc(addr?.shortLabel || `${formatCoord(loc.latitude, 'lat')}, ${formatCoord(loc.longitude, 'lng')}`)}</span>
         <span class="loc-time">${esc(formatAccuracy(loc.accuracy))} · updated <span data-live-ts="${esc(loc.updatedAt)}">${esc(relativeTime(loc.updatedAt))}</span></span>
       </div>`
    : `<div class="member-loc" data-member-loc="${esc(member.id)}">
         <span class="loc-name">${icon('eye-off')} ${esc(describeHiddenReason(member.hiddenReason))}</span>
         <span class="loc-time">${member.isSelf ? 'Tap “Use my location” to start' : 'No live location shared'}</span>
       </div>`;

  const actions = [];
  if (loc) actions.push(`<button class="btn btn-sm btn-outline" type="button" data-action="focus-member" data-member="${esc(member.id)}">${icon('crosshair')} Locate</button>`);
  actions.push(`<button class="btn btn-sm btn-ghost" type="button" data-action="member-details" data-member="${esc(member.id)}">${icon('info')} Details</button>`);
  if (manageable && !member.isSelf && member.role !== 'host') {
    actions.push(`<button class="btn btn-sm btn-ghost" type="button" data-action="edit-permissions" data-member="${esc(member.id)}">${icon('key')} Access</button>`);
    actions.push(`<button class="btn btn-sm btn-danger" type="button" data-action="revoke-member" data-member="${esc(member.id)}">${icon('user-x')} Revoke</button>`);
  }

  return `<div class="card card-hoverable member-card">
    <div class="member-top">
      ${avatar(member)}
      <div class="grow">
        <strong>${esc(member.name)}</strong>
        <span>${member.isHost ? 'Family host' : 'Family member'} · last seen ${esc(relativeTime(member.lastSeen))}</span>
      </div>
      <span class="presence ${online ? 'online' : 'offline'}" title="${online ? 'Online now' : 'Offline'}" style="width:9px;height:9px;border-radius:50%;background:${online ? 'var(--green)' : 'var(--text-3)'}"></span>
    </div>
    <div class="member-meta">${badges.join('')}</div>
    ${locationLine}
    <div class="member-actions">${actions.join('')}</div>
  </div>`;
}

export function pendingRow(request) {
  return `<div class="list-row pending-row" data-pending-id="${esc(request.id)}">
    <span class="avatar avatar-sm" data-tone="${toneFor(request.id)}">${esc(request.initials || initials(request.name))}</span>
    <div class="grow">
      <strong>${esc(request.name)}</strong>
      <span>Requested ${esc(relativeTime(request.requestedAt))}${request.isSelf ? ' · this is you' : ''}</span>
    </div>
    ${request.isSelf ? '<span class="badge badge-amber">You</span>' : `
      <button class="btn btn-sm btn-green" type="button" data-action="approve-member" data-member="${esc(request.id)}">${icon('check')} Approve</button>
      <button class="btn btn-sm btn-ghost" type="button" data-action="revoke-member" data-member="${esc(request.id)}">${icon('x')} Deny</button>`}
  </div>`;
}

function pendingCard() {
  const pending = state.familyState?.pending || [];
  if (!state.familyState?.family) return '';
  if (!state.familyState.canManage) return '';
  return `<div class="card">
    <div class="card-header">
      <h2>${icon('user-check')} Pending approvals ${pending.length ? `<span class="badge badge-amber">${pending.length}</span>` : ''}</h2>
      ${pending.length ? '<span class="card-sub">Only you (host) can approve</span>' : ''}
    </div>
    <div class="card-body">
      ${pending.length ? `<div class="list">${pending.map(pendingRow).join('')}</div>`
    : `<p class="small muted">No pending requests. Share your invite code to bring someone in.</p>`}
    </div>
  </div>`;
}

function alertsCard() {
  const alerts = state.alerts || [];
  if (!alerts.length) return '';
  return `<div class="card" style="border-color:rgba(239,68,68,.3)">
    <div class="card-header"><h2>${icon('siren')} Active SOS alerts <span class="badge badge-red">${alerts.length}</span></h2></div>
    <div class="card-body"><div class="list">
      ${alerts.map((a) => `<div class="list-row">
        <span class="stat-icon red">${icon('siren')}</span>
        <div class="grow"><strong>${esc(a.memberName)}${a.mine ? ' (you)' : ''} triggered an SOS</strong>
        <span>${esc(relativeTime(a.createdAt))}${a.latitude ? ` · ${esc(formatCoord(a.latitude, 'lat'))}, ${esc(formatCoord(a.longitude, 'lng'))}` : ''}</span></div>
        ${state.familyState?.canManage ? `<button class="btn btn-sm btn-outline" type="button" data-action="resolve-alert" data-alert="${esc(a.id)}">${icon('check')} Resolve</button>` : ''}
      </div>`).join('')}
    </div></div>
  </div>`;
}

function familySummaryCard() {
  const family = activeFamily();
  if (!family) return '';
  return `<div class="card">
    <div class="card-header">
      <h2>${icon('server')} ${esc(family.name)}</h2>
      <span class="badge badge-blue">${family.memberCount} members</span>
    </div>
    <div class="card-body">
      <div class="kv">
        <div class="kv-row"><dt>Your role</dt><dd>${family.isHost ? 'Host' : 'Member'}</dd></div>
        <div class="kv-row"><dt>Membership</dt><dd>${statusBadge(family.myStatus)}</dd></div>
        <div class="kv-row"><dt>Host sharing</dt><dd>${family.settings?.hostVisible ? '<span class="badge badge-green">Visible to you</span>' : '<span class="badge badge-gray">Private (default)</span>'}</dd></div>
        <div class="kv-row"><dt>Member visibility</dt><dd>${family.settings?.memberVisibility ? '<span class="badge badge-green">On</span>' : '<span class="badge badge-amber">Off</span>'}</dd></div>
        <div class="kv-row"><dt>Family since</dt><dd>${esc(new Date(family.createdAt).toLocaleDateString())}</dd></div>
      </div>
      <div class="row" style="margin-top:12px">
        <button class="btn btn-sm btn-outline" type="button" data-nav="members">${icon('users')} Manage members</button>
        <button class="btn btn-sm btn-ghost" type="button" data-nav="permissions">${icon('key')} Permissions</button>
      </div>
    </div>
  </div>`;
}

export function sharingControlCard() {
  const me = myMember();
  if (!me || me.status !== 'approved') return '';
  const canShare = me.permissions?.canShareLocation !== false;
  const sharing = state.sharing;
  return `<div class="card">
    <div class="card-header"><h2>${icon('navigation')} Location sharing</h2>
      ${sharing ? '<span class="badge badge-green"><span class="dot-live"></span>Sharing</span>' : '<span class="badge badge-amber">Paused</span>'}
    </div>
    <div class="card-body stack-sm">
      <div class="row-between">
        <label class="switch">
          <input type="checkbox" id="toggle-sharing" ${sharing ? 'checked' : ''} ${canShare ? '' : 'disabled'} />
          <span class="switch-track"></span>
          <span class="switch-label">Share my live location
            <small>${canShare ? 'Uses high-accuracy GPS while this tab is open' : 'The host has disabled sharing for your account'}</small>
          </span>
        </label>
      </div>
      <div class="row">
        <button class="btn btn-sm btn-primary" type="button" data-action="start-sharing" ${canShare ? '' : 'disabled'}>${icon('navigation')} Use my location</button>
        <button class="btn btn-sm btn-danger" type="button" data-action="stop-sharing" ${sharing ? '' : 'disabled'}>${icon('pause')} Stop sharing</button>
      </div>
      <div class="security-list">
        <div class="security-item"><span class="dot-live ${state.geo.status === 'live' ? '' : 'paused'}"></span><span>GPS accuracy <small>${state.geo.position ? formatAccuracy(state.geo.position.accuracy) : 'waiting for a fix'}</small></span></div>
        <div class="security-item"><span class="dot-live ${state.wsStatus === 'online' ? '' : 'offline'}"></span><span>Realtime channel <small>${state.wsStatus === 'online' ? 'Encrypted WebSocket connected' : state.wsStatus}</small></span></div>
      </div>
    </div>
  </div>`;
}

/* ---------------------------------------------------------------- overview */
export function renderOverview(root) {
  const fs = state.familyState;
  if (!fs) { root.innerHTML = skeletonOverview(); return; }
  if (!fs.family) {
    root.innerHTML = `${alertsCard()}${statTiles()}<div class="grid grid-main">${noFamilyCard()}</div>`;
    return;
  }
  if (fs.family.myStatus === 'pending') {
    root.innerHTML = `${familySwitcher()}<div class="grid grid-main"><div class="stack">${pendingFamilyCard(fs.family)}${familySummaryCard()}</div><div class="stack">${currentLocationCard({ compact: true })}</div></div>`;
    return;
  }
  if (fs.family.myStatus === 'revoked') {
    root.innerHTML = `${revokedFamilyCard(fs.family)}${familySwitcher()}`;
    return;
  }

  const members = (fs.members || []).filter((m) => !m.isSelf);
  const memberCards = members.slice(0, 4).map((m) => memberCard(m, { manageable: fs.canManage })).join('');
  root.innerHTML = `
    ${familySwitcher()}
    ${alertsCard()}
    ${statTiles()}
    <div class="grid grid-main">
      <div class="stack">
        <div class="card">
          <div class="card-header">
            <h2>${icon('map')} Family map</h2>
            <span class="card-sub">${renderMapHint()}</span>
          </div>
          <div id="overview-map-slot" data-mini="true"></div>
        </div>
        ${currentLocationCard()}
        <div class="card">
          <div class="card-header">
            <h2>${icon('users')} Family members</h2>
            <button class="btn btn-sm btn-ghost" type="button" data-nav="members">View all ${icon('chevron-right')}</button>
          </div>
          <div class="card-body">
            ${memberCards ? `<div class="grid grid-2">${memberCards}</div>` : `<p class="small muted">No other approved members yet. Use Add member to invite your family.</p>`}
          </div>
        </div>
      </div>
      <div class="stack">
        ${pendingCard()}
        ${familySummaryCard()}
        ${sharingControlCard()}
        <div class="install-card" id="overview-install" hidden>
          <span class="stat-icon purple">${icon('download')}</span>
          <div class="grow"><strong style="font-size:.9rem">Install FamilyCircle</strong>
            <p class="tiny muted">Add it to your home screen for a full-screen, app-like experience.</p></div>
          <button class="btn btn-sm btn-outline" type="button" data-action="open-install">Install</button>
        </div>
      </div>
    </div>`;
  attachMap(document.getElementById('overview-map-slot'));
  requestAnimationFrame(() => updateMapData());
  const installCard = document.getElementById('overview-install');
  const browserMode = typeof window.matchMedia === 'function'
    ? window.matchMedia('(display-mode: browser)').matches
    : true;
  if (installCard && (state.installPrompt || browserMode)) installCard.hidden = false;
}

function renderMapHint() {
  const count = visibleMembers().length;
  if (!count) return 'No one is sharing yet';
  return `${count} location${count === 1 ? '' : 's'} visible`;
}

function skeletonOverview() {
  return `<div class="stat-grid">
      ${'<div class="stat"><span class="skeleton" style="width:38px;height:38px;border-radius:11px"></span><div class="grow"><div class="skeleton skeleton-line w-60"></div><div class="skeleton skeleton-line w-40"></div></div></div>'.repeat(4)}
    </div>
    <div class="grid grid-main">
      <div class="card"><div class="card-body"><div class="skeleton skeleton-block"></div></div></div>
      <div class="card"><div class="card-body"><div class="skeleton skeleton-line"></div><div class="skeleton skeleton-line"></div><div class="skeleton skeleton-line w-60"></div></div></div>
    </div>`;
}

/* -------------------------------------------------------------------- map */
export function renderMapView(root) {
  const fs = state.familyState;
  if (!fs?.family) {
    root.innerHTML = `<div class="card">${emptyState({
    iconName: 'map', title: 'No family server yet', message: 'Create or join a family server to start seeing live locations on the map.',
    actionLabel: 'Create family', action: 'open-create', actionIcon: 'plus',
  })}</div>`;
    return;
  }
  if (fs.family.myStatus !== 'approved') {
    root.innerHTML = fs.family.myStatus === 'pending' ? pendingFamilyCard(fs.family) : revokedFamilyCard(fs.family);
    return;
  }
  root.innerHTML = `
    <div id="map-view-slot"></div>
    ${currentLocationCard()}
    <div class="card">
      <div class="card-header"><h2>${icon('users')} On the map</h2><span class="card-sub">Tap a marker for details</span></div>
      <div class="card-body">${mapMemberList()}</div>
    </div>`;
  attachMap(document.getElementById('map-view-slot'));
  requestAnimationFrame(() => updateMapData());
}

function mapMemberList() {
  const members = state.familyState?.members || [];
  if (!members.length) return '<p class="small muted">No members yet.</p>';
  return `<div class="list">${members.map((m) => {
    const loc = state.locations.get(m.id) || m.location;
    return `<div class="list-row">
      ${avatar(m, 'avatar-sm')}
      <div class="grow"><strong>${esc(m.name)} ${m.isSelf ? '<span class="badge badge-green">You</span>' : ''}</strong>
        <span>${loc ? `updated <span data-live-ts="${esc(loc.updatedAt)}">${esc(relativeTime(loc.updatedAt))}</span>` : esc(describeHiddenReason(m.hiddenReason))}</span></div>
      ${m.status === 'approved' ? `
        <button class="btn btn-sm btn-outline" type="button" data-action="focus-member" data-member="${esc(m.id)}" ${loc ? '' : 'disabled'}>${icon('crosshair')} Locate</button>
        <button class="btn btn-sm btn-ghost" type="button" data-action="member-details" data-member="${esc(m.id)}">${icon('info')}</button>` : statusBadge(m.status)}
    </div>`;
  }).join('')}</div>`;
}

/* ---------------------------------------------------------------- members */
export function renderMembers(root) {
  const fs = state.familyState;
  if (!fs?.family) {
    root.innerHTML = `<div class="card">${emptyState({
    iconName: 'users', title: 'No family members yet', message: 'Create a family server or join one with an invite code, then invite people you trust.',
    actionLabel: 'Create family', action: 'open-create', actionIcon: 'plus',
  })}</div>`;
    return;
  }
  if (fs.family.myStatus !== 'approved') {
    root.innerHTML = fs.family.myStatus === 'pending' ? pendingFamilyCard(fs.family) : revokedFamilyCard(fs.family);
    return;
  }
  const members = fs.members || [];
  const host = members.find((m) => m.isHost);
  const regular = members.filter((m) => !m.isHost);
  const pending = fs.pending || [];
  const revoked = fs.revoked || [];

  root.innerHTML = `
    ${familySwitcher()}
    ${fs.canManage ? inviteCard(fs.family) : ''}
    ${fs.canManage ? pendingCard() : ''}
    <div class="card">
      <div class="card-header">
        <h2>${icon('crown')} Host</h2>
        <span class="badge badge-host">Owner</span>
      </div>
      <div class="card-body">
        ${host ? memberCard(host, { manageable: false }) : '<p class="small muted">Host not found.</p>'}
      </div>
    </div>
    <div class="card">
      <div class="card-header">
        <h2>${icon('users')} Approved members <span class="badge badge-blue">${regular.length}</span></h2>
        ${fs.canManage ? `<span class="card-sub">You approve, revoke and set access</span>` : '<span class="card-sub">Host controls access</span>'}
      </div>
      <div class="card-body">
        ${regular.length ? `<div class="grid grid-2">${regular.map((m) => memberCard(m, { manageable: fs.canManage })).join('')}</div>`
    : `<p class="small muted">No other members have been approved yet.</p>`}
      </div>
    </div>
    ${fs.canManage && revoked.length ? `<div class="card">
      <div class="card-header"><h2>${icon('user-x')} Revoked <span class="badge badge-red">${revoked.length}</span></h2></div>
      <div class="card-body"><div class="list">
        ${revoked.map((r) => `<div class="list-row">
          <span class="avatar avatar-sm" data-tone="${toneFor(r.id)}">${esc(r.initials)}</span>
          <div class="grow"><strong>${esc(r.name)}</strong><span>Access revoked · location deleted</span></div>
          <button class="btn btn-sm btn-ghost" type="button" data-action="remove-member" data-member="${esc(r.id)}">${icon('trash')} Remove</button>
        </div>`).join('')}
      </div></div>
    </div>` : ''}
    ${pending.length && !fs.canManage ? pendingFamilyCard(fs.family) : ''}
    ${!fs.canViewRoster ? `<div class="alert alert-warn">${icon('eye-off')}<div>Member list visibility is off for your account. The host can re-enable it in Permissions.</div></div>` : ''}`;
}

/* ---------------------------------------------------------------- safety */
export function renderSafety(root, { contacts = null, contactsError = null } = {}) {
  const fs = state.familyState;
  const me = myMember();
  const alerts = state.alerts || [];
  const canSos = Boolean(fs?.family && fs.family.myStatus === 'approved');

  root.innerHTML = `
    <div class="grid grid-2">
      <div class="card" style="border-color:rgba(239,68,68,.28)">
        <div class="card-header"><h2>${icon('siren')} Emergency SOS</h2><span class="badge badge-red">Emergency</span></div>
        <div class="card-body">
          <p class="small muted" style="margin-bottom:14px">Raise an alert for everyone in <strong>${esc(fs?.family?.name || 'your family')}</strong>. The host and approved members see it on their dashboard instantly.</p>
          <div class="row" style="gap:14px;margin-bottom:14px">
            <button class="sos-trigger" type="button" data-action="sos" ${canSos ? '' : 'disabled'} aria-label="Send emergency SOS">
              <span class="sos-btn-core">${icon('siren', 'icon-xl')}</span>
              <span class="sos-label">SOS</span>
            </button>
            <div class="grow">
              <strong class="small">Hold nothing back — tell your family instantly.</strong>
              <p class="tiny muted" style="margin-top:4px">${canSos ? 'You will be asked to confirm before anything is sent. No real SMS is sent unless a notification provider is configured.' : 'Join an approved family server to enable SOS.'}</p>
            </div>
          </div>
          <div class="alert alert-info">${icon('info')}<div>Demo mode: SOS shows an in-app confirmation to your family. Connect a notification provider (Twilio/Textbelt) via environment variables for real SMS.</div></div>
        </div>
      </div>
      <div class="card">
        <div class="card-header"><h2>${icon('navigation')} Sharing controls</h2></div>
        <div class="card-body stack-sm">
          <label class="switch">
            <input type="checkbox" id="toggle-sharing-safety" ${state.sharing ? 'checked' : ''} ${me && me.permissions?.canShareLocation === false ? 'disabled' : ''} />
            <span class="switch-track"></span>
            <span class="switch-label">Location sharing
              <small>${state.sharing ? 'Currently sharing live location' : 'Paused — your family sees your last shared spot only'}</small>
            </span>
          </label>
          <label class="switch">
            <input type="checkbox" id="toggle-member-visibility" ${fs?.family?.myPermissions?.canViewMembers !== false ? 'checked' : ''} ${canSos ? '' : 'disabled'} />
            <span class="switch-track"></span>
            <span class="switch-label">See other members
              <small>Turn off to hide the member list and their locations from you</small>
            </span>
          </label>
          ${state.familyState?.canManage ? `
          <label class="switch">
            <input type="checkbox" id="toggle-host-visibility" ${fs?.family?.settings?.hostVisible ? 'checked' : ''} />
            <span class="switch-track"></span>
            <span class="switch-label">Share host location
              <small>Off by default — your location stays hidden from normal members</small>
            </span>
          </label>
          <label class="switch">
            <input type="checkbox" id="toggle-family-visibility" ${fs?.family?.settings?.memberVisibility ? 'checked' : ''} />
            <span class="switch-track"></span>
            <span class="switch-label">Member-to-member visibility
              <small>Allow approved members to see each other's locations</small>
            </span>
          </label>` : ''}
          <div class="row" style="margin-top:6px">
            <button class="btn btn-sm btn-primary" type="button" data-action="start-sharing">${icon('navigation')} Use my location</button>
            <button class="btn btn-sm btn-danger" type="button" data-action="stop-sharing" ${state.sharing ? '' : 'disabled'}>${icon('pause')} Stop sharing</button>
          </div>
        </div>
      </div>
    </div>

    ${alerts.length ? alertsCard() : ''}

    <div class="card">
      <div class="card-header">
        <h2>${icon('shield-check')} Security status</h2>
        <span class="badge badge-green">Protected</span>
      </div>
      <div class="card-body">
        <div class="security-list">
          <div class="security-item">${icon('lock')}<span>Session cookie <small>HttpOnly · SameSite · ${state.config?.environment === 'production' ? 'Secure' : 'dev mode'}</small></span><span class="badge badge-green" style="margin-left:auto">Active</span></div>
          <div class="security-item">${icon('shield-check')}<span>CSRF protection <small>Double-submit token on every write</small></span><span class="badge badge-green" style="margin-left:auto">${state.config?.features?.csrf === false ? 'Off' : 'On'}</span></div>
          <div class="security-item">${icon('database')}<span>Location at rest <small>AES-256-GCM encrypted coordinates</small></span><span class="badge badge-green" style="margin-left:auto">Encrypted</span></div>
          <div class="security-item ${state.wsStatus === 'online' ? '' : 'warn'}">${icon('wifi')}<span>Realtime channel <small>${state.wsStatus === 'online' ? 'Secure WebSocket connected' : state.wsStatus === 'reconnecting' ? 'Reconnecting…' : 'Offline'}</small></span><span class="badge ${state.wsStatus === 'online' ? 'badge-green' : 'badge-amber'}" style="margin-left:auto">${state.wsStatus === 'online' ? 'Live' : 'Retry'}</span></div>
          <div class="security-item">${icon('clock')}<span>Session expiration <small>Rolling ${state.config?.session?.ttlDays || 7}-day session, hard limit 30 days</small></span><span class="badge badge-blue" style="margin-left:auto">Auto</span></div>
          <div class="security-item">${icon('users')}<span>Family access <small>${fs?.family ? `${fs.family.memberCount} approved · ${fs.pending?.length || 0} pending` : 'No family server'}</small></span><span class="badge ${fs?.family ? 'badge-green' : 'badge-gray'}" style="margin-left:auto">${fs?.family ? 'Scoped' : 'None'}</span></div>
        </div>
      </div>
    </div>

    <div class="grid grid-2">
      <div class="card">
        <div class="card-header"><h2>${icon('phone')} Trusted contacts</h2>
          <button class="btn btn-sm btn-outline" type="button" data-action="add-contact">${icon('plus')} Add</button>
        </div>
        <div class="card-body">
          ${contactsError ? `<div class="alert alert-warn">${icon('alert-triangle')}<div>${esc(contactsError)}</div></div>`
    : !contacts ? '<div class="skeleton skeleton-line"></div><div class="skeleton skeleton-line w-60"></div>'
      : contacts.length === 0
        ? `<p class="small muted">No trusted contacts yet. Add someone outside the family to call in an emergency.</p>`
        : `<div class="list">${contacts.map((c) => `<div class="list-row">
              <span class="stat-icon green">${icon('phone')}</span>
              <div class="grow"><strong>${esc(c.name)}${c.relation ? ` <span class="tiny muted">· ${esc(c.relation)}</span>` : ''}</strong><span class="mono">${esc(c.phone)}</span></div>
              <a class="btn btn-sm btn-ghost" href="tel:${esc(c.phone.replace(/[^\d+]/g, ''))}">${icon('phone')} Call</a>
              <button class="btn btn-sm btn-ghost" type="button" data-action="delete-contact" data-contact="${esc(c.id)}" aria-label="Remove contact">${icon('trash')}</button>
            </div>`).join('')}</div>`}
          <p class="tiny muted" style="margin-top:10px">${icon('lock')} Contact numbers are encrypted at rest and only visible to you.</p>
        </div>
      </div>
      <div class="card">
        <div class="card-header"><h2>${icon('info')} Permission explanations</h2></div>
        <div class="card-body stack-sm">
          <div class="security-item">${icon('map-pin')}<span>Location permission <small>Asked only when you press “Use my location”. High-accuracy GPS may drain battery faster.</small></span></div>
          <div class="security-item">${icon('clock')}<span>Background limits <small>Browsers pause location when the tab closes or the OS suspends the browser. A native app is needed for guaranteed background tracking.</small></span></div>
          <div class="security-item">${icon('bell')}<span>Notifications <small>Browser notifications are used for in-app alerts while the app is open. Push notifications require a notification provider.</small></span></div>
          <div class="security-item">${icon('eye-off')}<span>Privacy by default <small>Host location is hidden from members until the host explicitly shares it.</small></span></div>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-header"><h2>${icon('smartphone')} Background tracking (roadmap)</h2><span class="badge badge-purple">Planned</span></div>
      <div class="card-body">
        <p class="small" style="color:var(--text-2)">For guaranteed background location — even when the app is closed — FamilyCircle is structured for a native Android/iOS wrapper:</p>
        <ul class="stack-sm" style="margin-top:10px;padding-left:18px;list-style:disc">
          <li class="small muted">Capacitor or React Native shell reusing the same REST + WebSocket API.</li>
          <li class="small muted">Android foreground service (<span class="mono">location</span> type) and iOS <span class="mono">CLLocationManager</span> with background modes.</li>
          <li class="small muted">The current <span class="mono">POST /api/location</span> contract already accepts heading, speed and accuracy, so no backend change is needed.</li>
          <li class="small muted">Push notifications via FCM/APNs reuse the SOS alert pipeline.</li>
        </ul>
        <div class="alert alert-info" style="margin-top:14px">${icon('info')}<div>Current build: browser location sharing only. Keeping this tab open in the foreground gives the most reliable updates.</div></div>
      </div>
    </div>`;
}

/* ------------------------------------------------------------- permissions */
export function renderPermissions(root) {
  const fs = state.familyState;
  const family = fs?.family;
  if (!family) {
    root.innerHTML = `<div class="card">${emptyState({ iconName: 'key', title: 'No family server', message: 'Permissions apply per family server. Create or join one first.', actionLabel: 'Create family', action: 'open-create', actionIcon: 'plus' })}</div>`;
    return;
  }
  if (family.myStatus !== 'approved') {
    root.innerHTML = family.myStatus === 'pending' ? pendingFamilyCard(family) : revokedFamilyCard(family);
    return;
  }
  const members = (fs.members || []).filter((m) => !m.isHost && m.status === 'approved');
  const myPerms = family.myPermissions || {};

  root.innerHTML = `
    ${fs.canManage ? `
    <div class="card">
      <div class="card-header"><h2>${icon('settings')} Family privacy settings</h2><span class="badge badge-purple">Host</span></div>
      <div class="card-body stack-sm">
        <label class="switch">
          <input type="checkbox" id="perm-host-visible" ${family.settings?.hostVisible ? 'checked' : ''} />
          <span class="switch-track"></span>
          <span class="switch-label">Host shares location <small>Off by default. When on, members with explicit permission can see you.</small></span>
        </label>
        <label class="switch">
          <input type="checkbox" id="perm-member-visibility" ${family.settings?.memberVisibility ? 'checked' : ''} />
          <span class="switch-track"></span>
          <span class="switch-label">Approved members see each other <small>Off = members only see themselves and the host.</small></span>
        </label>
        <div class="alert alert-info">${icon('shield')}<div>The host always sees approved members. Member-to-member visibility can be turned off at any time and takes effect instantly.</div></div>
      </div>
    </div>
    <div class="card">
      <div class="card-header"><h2>${icon('key')} Member access matrix</h2><span class="card-sub">Changes save immediately</span></div>
      <div class="card-body">
        ${members.length ? `<div class="scroll-x"><table class="matrix">
          <thead><tr><th>Member</th><th>View members</th><th>Share location</th><th>View host</th></tr></thead>
          <tbody>
            ${members.map((m) => `<tr>
              <td><div class="row" style="gap:8px;flex-wrap:nowrap">${avatar(m, 'avatar-sm')}<span>${esc(m.name)}</span></div></td>
              <td><label class="switch"><input type="checkbox" data-perm="canViewMembers" data-member="${esc(m.id)}" ${m.permissions?.canViewMembers ? 'checked' : ''} /><span class="switch-track"></span></label></td>
              <td><label class="switch"><input type="checkbox" data-perm="canShareLocation" data-member="${esc(m.id)}" ${m.permissions?.canShareLocation ? 'checked' : ''} /><span class="switch-track"></span></label></td>
              <td><label class="switch"><input type="checkbox" data-perm="canViewHost" data-member="${esc(m.id)}" ${m.permissions?.canViewHost ? 'checked' : ''} ${family.settings?.hostVisible ? '' : 'disabled'} /><span class="switch-track"></span></label></td>
            </tr>`).join('')}
          </tbody>
        </table></div>` : '<p class="small muted">No approved members yet.</p>'}
      </div>
    </div>` : `
    <div class="card">
      <div class="card-header"><h2>${icon('key')} Your access</h2><span class="badge badge-blue">Member</span></div>
      <div class="card-body">
        <div class="kv">
          <div class="kv-row"><dt>View other members</dt><dd>${myPerms.canViewMembers ? '<span class="badge badge-green">Allowed</span>' : '<span class="badge badge-red">Blocked</span>'}</dd></div>
          <div class="kv-row"><dt>Share my location</dt><dd>${myPerms.canShareLocation ? '<span class="badge badge-green">Allowed</span>' : '<span class="badge badge-red">Blocked</span>'}</dd></div>
          <div class="kv-row"><dt>View host location</dt><dd>${family.settings?.hostVisible && myPerms.canViewHost ? '<span class="badge badge-green">Allowed</span>' : '<span class="badge badge-gray">Private</span>'}</dd></div>
          <div class="kv-row"><dt>Member-to-member</dt><dd>${family.settings?.memberVisibility ? '<span class="badge badge-green">On</span>' : '<span class="badge badge-amber">Off</span>'}</dd></div>
        </div>
        <div class="alert alert-info" style="margin-top:12px">${icon('info')}<div>Only the family host can change these settings. Ask them if you need more access.</div></div>
      </div>
    </div>
    <div class="card">
      <div class="card-header"><h2>${icon('navigation')} My sharing</h2></div>
      <div class="card-body stack-sm">
        <label class="switch">
          <input type="checkbox" id="perm-my-share" ${myPerms.canShareLocation ? 'checked' : ''} />
          <span class="switch-track"></span>
          <span class="switch-label">Pause my location sharing <small>Turning this off keeps your coordinates private</small></span>
        </label>
        <label class="switch">
          <input type="checkbox" id="perm-my-view" ${myPerms.canViewMembers ? 'checked' : ''} />
          <span class="switch-track"></span>
          <span class="switch-label">Let me see other members <small>You can opt out of seeing others</small></span>
        </label>
      </div>
    </div>`}

    <div class="card">
      <div class="card-header"><h2>${icon('info')} How visibility works</h2></div>
      <div class="card-body">
        <div class="timeline">
          <div class="timeline-item"><span class="timeline-dot green">${icon('check')}</span><div class="timeline-body"><strong>Host sees approved members</strong><span>Always on — the host is responsible for the family.</span></div></div>
          <div class="timeline-item"><span class="timeline-dot blue">${icon('users')}</span><div class="timeline-body"><strong>Members see each other</strong><span>Only while member-to-member visibility is on and both are sharing.</span></div></div>
          <div class="timeline-item"><span class="timeline-dot amber">${icon('crown')}</span><div class="timeline-body"><strong>Host stays private by default</strong><span>The host must turn on sharing and grant per-member permission.</span></div></div>
          <div class="timeline-item"><span class="timeline-dot red">${icon('user-x')}</span><div class="timeline-body"><strong>Revoked = no access</strong><span>Access and stored location are removed immediately on revoke.</span></div></div>
        </div>
      </div>
    </div>`;
}

/* ---------------------------------------------------------------- account */
/** Which settings tab is open. Module-level so it survives a re-render. */
let accountTab = 'profile';

export function currentAccountTab() { return accountTab; }

/**
 * `matchMedia` is not in every environment that runs this code (jsdom in tests,
 * some embedded webviews), and it used to be called inline inside the template
 * string. One throw there aborted the whole assignment, so #account-content was
 * left completely empty — profile, password, devices, Appearance and security
 * all disappearing because of one optional badge. Resolve it once, defensively,
 * before the template runs.
 */
function isStandaloneDisplay() {
  try {
    if (typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(display-mode: standalone)').matches === true;
  } catch {
    return false;
  }
}

/* ============================================================ account: panels
   Settings is one page with three tabs rather than a single long scroll, because
   the same content now also renders inside a popover from the header — and a
   twelve-card popover would be unusable. Each tab is a pure function returning
   markup, so the page, the popover and the drawer all show exactly the same
   components with no duplicated strings. */

/** Identity + edit affordance. Reads only from state, so it is safe to render
 *  before the session/health requests have come back. */
export function accountProfileCard() {
  const me = state.me?.user;
  const fs = state.familyState;
  const families = fs?.families || [];
  const name = me?.name || 'Family member';
  const joined = me?.createdAt
    ? new Date(me.createdAt).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
    : '—';

  return `
  <div class="card">
    <div class="card-header">
      <h2>${icon('user')} Profile</h2>
      <span class="badge badge-blue">${esc(fs?.family?.myRole || 'member')}</span>
    </div>
    <div class="card-body">
      <div class="row" style="gap:14px;margin-bottom:16px">
        <span class="avatar avatar-xl" data-tone="${toneFor(me?.id || name)}">${esc(initials(name))}</span>
        <div class="grow">
          <h3 style="font-size:1.05rem">${esc(name)}</h3>
          <p class="small muted mono">${esc(me?.phone || '—')}</p>
          <p class="tiny muted">Member since ${esc(joined)}</p>
        </div>
        <button class="btn btn-sm btn-outline" type="button" data-action="edit-profile">${icon('edit')} Edit</button>
      </div>
      <div class="kv">
        <div class="kv-row"><dt>Account ID</dt><dd class="mono tiny">${esc((me?.id || '').slice(0, 14))}…</dd></div>
        <div class="kv-row"><dt>Phone</dt><dd class="mono tiny">${esc(me?.phone || '—')}</dd></div>
        <div class="kv-row"><dt>Role</dt><dd>${esc(fs?.family?.myRole || 'member')}</dd></div>
        <div class="kv-row"><dt>Family servers</dt><dd>${families.length}</dd></div>
        <div class="kv-row"><dt>Member since</dt><dd>${esc(joined)}</dd></div>
        <div class="kv-row"><dt>Current session</dt><dd>${esc(state.me?.session?.device || 'This device')}</dd></div>
      </div>
    </div>
  </div>`;
}

/** Password change form. The submit is bound by id, so it works wherever it is
 *  rendered (page tab or popover). */
export function accountPasswordCard() {
  return `
  <div class="card">
<div class="card-header"><h2>${icon('lock')} Change password</h2></div>
<div class="card-body">
  <form id="password-form" novalidate>
    <div class="field">
      <label for="pw-current">Current password</label>
      <div class="input-wrap">${icon('lock')}<input class="input" type="password" id="pw-current" autocomplete="current-password" required /></div>
      <p class="field-error" id="pw-current-error">${icon('alert-circle')}<span></span></p>
    </div>
    <div class="field">
      <label for="pw-new">New password</label>
      <div class="input-wrap">${icon('key')}<input class="input" type="password" id="pw-new" autocomplete="new-password" required /></div>
      <p class="field-error" id="pw-new-error">${icon('alert-circle')}<span></span></p>
    </div>
    <div class="field">
      <label for="pw-confirm">Confirm new password</label>
      <div class="input-wrap">${icon('key')}<input class="input" type="password" id="pw-confirm" autocomplete="new-password" required /></div>
      <p class="field-error" id="pw-confirm-error">${icon('alert-circle')}<span></span></p>
    </div>
    <button class="btn btn-primary btn-block" type="submit" id="pw-submit">${icon('shield-check')} Update password</button>
    <p class="tiny muted" style="margin-top:8px">Updating signs out every other device. Requirements: 8+ chars, one letter, one number.</p>
  </form>
</div>
  </div>`;
}

/** Devices & sessions. `sessions === null` means "not loaded yet". */
export function accountSessionsCard({ sessions = null, sessionsError = null } = {}) {
  return `
<div class="card">
  <div class="card-header">
    <h2>${icon('smartphone')} Devices &amp; sessions</h2>
    <div class="row">
      <button class="btn btn-sm btn-ghost" type="button" data-action="refresh-sessions">${icon('refresh')} Refresh</button>
      <button class="btn btn-sm btn-danger" type="button" data-action="revoke-other-sessions">${icon('log-out')} Sign out others</button>
    </div>
  </div>
  <div class="card-body">
    ${sessionsError ? `<div class="alert alert-warn">${icon('alert-triangle')}<div>${esc(sessionsError)}</div></div>`
: !sessions ? '<div class="skeleton skeleton-line"></div><div class="skeleton skeleton-line w-60"></div>'
  : `<div class="list">${sessions.map((s) => `<div class="list-row">
        <span class="stat-icon ${s.current ? 'green' : 'blue'}">${/Android|iOS|iPhone/.test(s.device) ? icon('smartphone') : icon('monitor')}</span>
        <div class="grow">
          <strong>${esc(s.device)} ${s.current ? '<span class="badge badge-green">This device</span>' : ''}</strong>
          <span>Last active ${esc(relativeTime(s.lastUsedAt))} · expires ${esc(relativeTime(s.expiresAt).replace(' ago', ''))}${relativeTime(s.expiresAt).includes('ago') ? '' : ''}</span>
        </div>
        <button class="btn btn-sm btn-ghost" type="button" data-action="revoke-session" data-session="${esc(s.id)}" ${s.current ? '' : 'aria-label="Sign out this device"'}>${s.current ? 'Sign out' : icon('log-out')}</button>
      </div>`).join('')}</div>`}
    <div class="row" style="margin-top:12px">
      <button class="btn btn-sm btn-outline" type="button" data-action="logout">${icon('log-out')} Sign out this device</button>
      <button class="btn btn-sm btn-ghost" type="button" data-action="clear-local">${icon('trash')} Clear local session</button>
    </div>
  </div>
</div>
`;
}

/** Appearance / theme picker. */
export function accountAppearanceCard() {
  return `
<div class="card">
  <div class="card-header">
    <h2>${icon('settings')} Appearance</h2>
    <span class="badge badge-gray" data-theme-badge>${esc(THEME_META[currentTheme()].label)}</span>
  </div>
  <div class="card-body">
    <p class="small muted" style="margin-bottom:12px">Pick how FamilyCircle looks. The choice is saved on this device and applied before the page paints, so it never flashes the other theme.</p>
    <div class="theme-grid" role="radiogroup" aria-label="Theme">
      ${THEMES.map((name) => {
    const meta = THEME_META[name];
    const active = currentTheme() === name;
    return `<button class="theme-option${active ? ' is-active' : ''}" type="button"
        role="radio" aria-checked="${active}" data-action="set-theme" data-theme-name="${name}">
        <span class="theme-swatch" aria-hidden="true">${meta.swatch.map((c) => `<i style="background:${c}"></i>`).join('')}</span>
        <span class="theme-option-text">
          <strong>${esc(meta.label)}${active ? ` ${icon('check')}` : ''}</strong>
          <small>${esc(meta.hint)}</small>
        </span>
      </button>`;
  }).join('')}
    </div>
  </div>
</div>
`;
}

/** Security + app info. */
export function accountSystemCards({ health = null } = {}) {
  const installAvailable = Boolean(state.installPrompt);
  return `
  <div class="grid grid-2">
    <div class="card">
      <div class="card-header"><h2>${icon('shield-check')} Security</h2><span class="badge badge-green">Good</span></div>
      <div class="card-body">
        <div class="security-list">
          <div class="security-item">${icon('lock')}<span>Password hashing <small>scrypt (memory-hard, salted, 64-byte digest)</small></span></div>
          <div class="security-item">${icon('database')}<span>Coordinate storage <small>AES-256-GCM authenticated encryption</small></span></div>
          <div class="security-item">${icon('key')}<span>Session tokens <small>Stored only as HMAC-SHA256 hashes</small></span></div>
          <div class="security-item">${icon('shield')}<span>Rate limiting <small>Login attempts limited per IP + phone</small></span></div>
          <div class="security-item">${icon('globe')}<span>Transport <small>${window.location.protocol === 'https:' ? 'HTTPS + secure WebSocket' : 'HTTP (development only)'}</small></span></div>
        </div>
        <div class="row" style="margin-top:12px">
          <button class="btn btn-sm btn-ghost" type="button" data-action="open-security">${icon('info')} Full security details</button>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-header"><h2>${icon('download')} App &amp; system</h2></div>
      <div class="card-body">
        <div class="kv">
          <div class="kv-row"><dt>Install status</dt><dd>${installAvailable ? '<span class="badge badge-green">Available</span>' : isStandaloneDisplay() ? '<span class="badge badge-green">Installed</span>' : '<span class="badge badge-gray">Use browser menu</span>'}</dd></div>
          <div class="kv-row"><dt>Connection</dt><dd>${navigator.onLine ? '<span class="badge badge-green">Online</span>' : '<span class="badge badge-red">Offline</span>'}</dd></div>
          <div class="kv-row"><dt>Realtime</dt><dd>${esc(state.wsStatus)}</dd></div>
          <div class="kv-row"><dt>Geocoder</dt><dd>${esc(state.config?.geocode?.provider || '—')}</dd></div>
          <div class="kv-row"><dt>Server</dt><dd>${health ? `${health.database?.dialect} · ${health.status}` : 'checking…'}</dd></div>
          <div class="kv-row"><dt>Version</dt><dd>${esc(state.config?.version || '1.0.0')}</dd></div>
        </div>
        <div class="row" style="margin-top:12px">
          <button class="btn btn-sm btn-primary" type="button" data-action="open-install">${icon('download')} Install app</button>
          <button class="btn btn-sm btn-ghost" type="button" data-action="check-updates">${icon('refresh')} Check for updates</button>
        </div>
      </div>
    </div>
  </div>

`;
}

/** Family servers the account belongs to. */
export function accountFamiliesCard() {
  const families = state.familyState?.families || [];
  return `
  <div class="card">
    <div class="card-header"><h2>${icon('server')} Your family servers</h2></div>
    <div class="card-body">
      ${families.length ? `<div class="list">${families.map((f) => `<div class="list-row">
        <span class="stat-icon ${f.isHost ? 'purple' : 'blue'}">${f.isHost ? icon('crown') : icon('users')}</span>
        <div class="grow"><strong>${esc(f.name)}</strong><span>${f.isHost ? 'You are the host' : 'Member'} · ${esc(f.status)}</span></div>
        ${f.id === state.familyId ? '<span class="badge badge-green">Current</span>' : `<button class="btn btn-sm btn-outline" type="button" data-action="switch-family" data-family="${esc(f.id)}">Switch</button>`}
      </div>`).join('')}</div>` : '<p class="small muted">No family servers yet.</p>'}
      <div class="row" style="margin-top:12px">
        <button class="btn btn-sm btn-outline" type="button" data-action="open-create">${icon('plus')} New family</button>
        <button class="btn btn-sm btn-ghost" type="button" data-action="open-join">${icon('key')} Join with code</button>
      </div>
    </div>
  </div>`;
}

/** The destructive end of the page. */
export function accountSignOutCard() {
  return `
  <div class="card">
    <div class="card-body">
      <div class="row-between">
        <div><strong>Sign out of FamilyCircle</strong><p class="tiny muted">Your session is invalidated on the server immediately.</p></div>
        <button class="btn btn-danger" type="button" data-action="logout">${icon('log-out')} Sign out</button>
      </div>
    </div>
  </div>`;
}

/** Everything, in the order the tabs present it. */
export function accountAllSections(opts = {}) {
  return [
    accountProfileCard(),
    accountPasswordCard(),
    accountSessionsCard(opts),
    accountAppearanceCard(),
    accountSystemCards(opts),
    accountFamiliesCard(),
    accountSignOutCard(),
  ].join('');
}

/* The settings page: three tabs over the sections above. */
const ACCOUNT_TABS = [
  { id: 'profile', label: 'Profile', icon: 'user' },
  { id: 'security', label: 'Security', icon: 'shield-check' },
  { id: 'preferences', label: 'Preferences', icon: 'settings' },
];

export function renderAccount(root, { sessions = null, sessionsError = null, health = null, tab = null } = {}) {
  // Remember the open tab across re-renders (sessions arriving, theme changes)
  // but let a deep link override it.
  const active = ACCOUNT_TABS.some((t) => t.id === tab)
    ? tab
    : (ACCOUNT_TABS.some((t) => t.id === accountTab) ? accountTab : 'profile');
  accountTab = active;

  const me = state.me?.user;
  const name = me?.name || 'Family member';
  const meta = ACCOUNT_TABS.find((t) => t.id === active);

  const panels = {
    profile: accountProfileCard() + accountFamiliesCard(),
    security: accountPasswordCard() + accountSessionsCard({ sessions, sessionsError }) + accountSystemCards({ health }),
    preferences: accountAppearanceCard() + accountSignOutCard(),
  };

  root.innerHTML = `
    <div class="settings-head">
      <span class="avatar avatar-xl" data-tone="${toneFor(me?.id || name)}">${esc(initials(name))}</span>
      <div class="grow">
        <h3>${esc(name)}</h3>
        <p class="small muted mono">${esc(me?.phone || '—')}</p>
      </div>
      <button class="btn btn-sm btn-outline" type="button" data-action="edit-profile">${icon('edit')} Edit profile</button>
    </div>

    <div class="settings-tabs" role="tablist" aria-label="Account settings sections">
      ${ACCOUNT_TABS.map((t) => `<button class="settings-tab${t.id === active ? ' is-active' : ''}" type="button"
        role="tab" id="tab-${t.id}" aria-selected="${t.id === active}" aria-controls="panel-${t.id}"
        data-action="account-tab" data-tab="${t.id}">${icon(t.icon)} ${t.label}</button>`).join('')}
    </div>

    <div class="stack" id="account-panel" role="tabpanel" aria-labelledby="tab-${active}" data-panel="${active}">
      ${panels[active]}
    </div>`;
}

/**
 * The popover behind the header's settings button.
 *
 * Deliberately self-contained: it renders from `state` and re-renders itself when
 * the session list or a theme change lands, so the buttons inside it work
 * without the settings *page* being mounted. Actions are wired by delegation in
 * app.js, which is why none of them needs a handler here.
 */
export function renderSettingsPanel(root, { sessions = null, sessionsError = null, tab = null } = {}) {
  const active = ACCOUNT_TABS.some((t) => t.id === tab) ? tab : 'profile';
  const me = state.me?.user;
  const fs = state.familyState;
  const name = me?.name || 'Family member';
  const role = fs?.family?.myRole || 'member';

  const panels = {
    profile: accountProfileCard() + accountFamiliesCard(),
    security: accountPasswordCard() + accountSessionsCard({ sessions, sessionsError }) + accountSystemCards({}),
    preferences: accountAppearanceCard() + accountSignOutCard(),
  };

  root.innerHTML = `
    <div class="pop-head">
      <span class="avatar avatar-lg" data-tone="${toneFor(me?.id || name)}">${esc(initials(name))}</span>
      <div class="grow">
        <strong>${esc(name)}</strong>
        <span class="pop-sub">${esc(me?.phone || '—')} · ${esc(role)}</span>
      </div>
    </div>
    <div class="pop-tabs" role="tablist" aria-label="Account sections">
      ${ACCOUNT_TABS.map((t) => `<button class="pop-tab${t.id === active ? ' is-active' : ''}" type="button"
        role="tab" aria-selected="${t.id === active}" data-action="settings-tab" data-tab="${t.id}">${t.label}</button>`).join('')}
    </div>
    <div class="pop-body" data-settings-panel="${active}">
      ${panels[active]}
    </div>
    <div class="pop-foot">
      <button class="btn btn-sm btn-primary" type="button" data-action="open-settings">${icon('settings')} Open full settings</button>
    </div>`;
}


/* --------------------------------------------------------------- live bits */
export function updateLiveBits() {
  document.querySelectorAll('[data-live-ts]').forEach((el) => {
    const ts = el.getAttribute('data-live-ts');
    if (ts) el.textContent = relativeTime(ts);
  });
  const myUpdated = document.querySelector('[data-live="my-updated"] dd');
  if (myUpdated) {
    const pos = myPosition();
    if (pos) myUpdated.textContent = relativeTime(pos.updatedAt || pos.at);
  }
}

export function greetingText() {
  const name = state.me?.user?.name;
  return `${greetingFor()}, ${firstName(name)}`;
}

export function greetingSubtitle() {
  const fs = state.familyState;
  if (!fs?.family) return 'Set up your private family circle to get started.';
  if (fs.family.myStatus === 'pending') return `Waiting for ${fs.family.name} host approval.`;
  const sharing = visibleMembers().length;
  if (state.familyState.pending?.length) return `${state.familyState.pending.length} join request${state.familyState.pending.length === 1 ? '' : 's'} waiting for your approval.`;
  if (destructuredFamilyAlerts()) return 'There is an active SOS alert in your family.';
  if (!sharing) return `No one in ${fs.family.name} is sharing right now.`;
  return `${sharing} family location${sharing === 1 ? '' : 's'} visible in ${fs.family.name}.`;
}

function destructuredFamilyAlerts() {
  return (state.alerts || []).length > 0;
}
