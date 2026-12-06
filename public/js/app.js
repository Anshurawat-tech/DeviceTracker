/** FamilyCircle frontend controller: boot, auth, routing, actions, realtime wiring. */
import { icon } from './icons.js';
import {
  state, setState, subscribe, myMember, activeFamily, visibleMembers,
} from './store.js';
import {
  esc, toast, toastSuccess, toastError, toastWarn, openModal, closeModal, confirmModal, copyText,
  clientPhoneError, clientPasswordError, passwordStrength, strengthLabel, setFieldError, clearFieldErrors,
  setButtonLoading, relativeTime, fullDate, formatCoord, formatAccuracy, avatar, statusBadge,
  initials, toneFor, emptyState, describeHiddenReason, debounce, firstName,
} from './ui.js';
import * as data from './data.js';
import * as geo from './geo.js';
import * as realtime from './realtime.js';
import * as maps from './maps.js';
import * as views from './views.js';
import { installPWA } from './install.js';
import { initTheme, setTheme, toggleTheme, currentTheme, THEME_META } from './theme.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

let currentView = 'overview';
let geoUnsub = null;
let tickTimer = null;
let contactsCache = null;
let contactsError = null;
let sessionsCache = null;
let sessionsError = null;
let healthCache = null;
let installedBindings = false;

/* ==================================================================== boot */
async function boot() {
  // Applied first so the very first paint after boot matches what the pre-paint
  // script in index.html already chose; this also picks up cross-tab changes.
  initTheme();
  bindGlobalActions();
  bindSettingsMenuDismiss();
  bindAuthTabs();
  bindAuthForms();
  registerServiceWorker();

  // The marketing page is static HTML/CSS and needs no API. If the backend is
  // unreachable the website must still be readable — replacing it with a boot
  // error would turn an API outage into a blank shopfront. Only the app route
  // gets the error, because the dashboard genuinely cannot work without config.
  let configOk = true;
  try {
    await data.loadConfig();
  } catch (err) {
    configOk = false;
  }
  if (!configOk && /^\/app\/?$/.test(window.location.pathname)) {
    showBootError('Could not reach the FamilyCircle server. Check that the backend is running and refresh.');
    return;
  }

  // Reflect the mode on <body> for CSS offline banners
  document.body.classList.toggle('is-offline', !navigator.onLine);
  window.addEventListener('online', () => document.body.classList.remove('is-offline'));
  window.addEventListener('offline', () => document.body.classList.add('is-offline'));

  let me = null;
  if (configOk) {
    try {
      me = await data.loadMe();
    } catch (err) {
      me = null;
    }
  }

  const route = resolveEntryRoute({
    signedIn: Boolean(me),
    pathname: window.location.pathname,
    search: window.location.search,
  });

  if (route.screen === 'app') {
    await enterApp();
  } else if (route.screen === 'auth') {
    showAuth();
    applyAuthMode(route.mode);
  } else {
    showHome();
  }
  hideBoot();
}

/**
 * Decide which screen a visitor lands on. Extracted from boot() so it can be
 * unit-tested without a DOM — the entry flow is the whole point of the home page,
 * and a wrong branch here is invisible until someone hits the URL.
 *
 *   link -> website -> (CTA) -> sign in -> app
 *
 *   · signed in                -> dashboard, whatever the URL
 *   · no session, /app         -> sign-in form (a shared /app link must not dump
 *                                 someone on a marketing page they already read)
 *   · no session, ?mode=       -> sign-in form, landing on that tab
 *   · no session, anything else-> the marketing page
 */
export function resolveEntryRoute({ signedIn, pathname = '/', search = '' } = {}) {
  if (signedIn) return { screen: 'app', mode: null };
  const params = new URLSearchParams(search);
  const isAppPath = /^\/app\/?$/.test(pathname);
  const mode = params.get('mode');
  // Any ?mode= value means "the user was trying to reach the sign-in form", so
  // route there and normalise the tab. Showing the website instead would ignore
  // a deliberate click and leave the person on a page they did not ask for.
  if (isAppPath || mode !== null) {
    return { screen: 'auth', mode: mode === 'signup' ? 'signup' : 'login' };
  }
  return { screen: 'home', mode: null };
}

/* ================================================================== screens
 * Exactly one of #home-screen / #auth-screen / #app-screen is visible. The
 * `hidden` attribute does the work ([hidden]{display:none!important} in
 * app.css), so there is no CSS state to keep in sync.
 */
function showScreen(id) {
  for (const name of ['home-screen', 'auth-screen', 'app-screen']) {
    const el = document.getElementById(name);
    if (el) el.hidden = name !== id;
  }
  // Marketing copy is ~30KB of DOM nobody reads inside the app; keeping it in
  // the tab but out of the layout is enough, and it keeps Back navigation cheap.
  document.body.classList.toggle('on-home', id === 'home-screen');
  window.scrollTo({ top: 0, behavior: 'auto' });
}

function showHome() {
  realtime.disconnect();
  stopTick();
  maps.destroyMap();
  showScreen('home-screen');
  document.title = 'FamilyCircle — Know where your family is';
  // Canonicalise the URL so a reload (or a bookmark made here) opens the website
  // rather than an app route. Only touch the params that belong to the app —
  // `?view=` (notification deep links, PWA shortcuts) is left alone so that a
  // signed-in visitor still lands on the right dashboard section.
  const url = new URL(window.location.href);
  const appRoute = /^\/app\/?$/.test(url.pathname);
  if (appRoute || url.searchParams.has('mode')) {
    url.pathname = '/';
    url.searchParams.delete('mode');
    url.searchParams.delete('source');
    history.replaceState({ screen: 'home' }, '', url);
  }
}

/** Home-page CTA -> the sign-in form, with the requested tab already open. */
function goToAuth(mode) {
  showAuth();
  applyAuthMode(mode);
}

/**
 * Select a tab on the sign-in form and record it in the URL, so a reload of
 * /app?mode=signup opens "create account" rather than resetting to "sign in".
 * `replaceState` keeps the Back button pointing at the home page.
 */
function applyAuthMode(mode) {
  const tab = mode === 'signup' ? 'signup' : 'login';
  switchAuthTab(tab);
  const url = new URL(window.location.href);
  url.pathname = '/app';
  if (mode === 'signup' || mode === 'login') url.searchParams.set('mode', mode);
  else url.searchParams.delete('mode');
  history.replaceState({ screen: 'auth' }, '', url);
}

function hideBoot() {
  const boot = document.getElementById('boot');
  if (!boot) return;
  boot.style.opacity = '0';
  boot.style.transition = 'opacity .25s ease';
  setTimeout(() => boot.remove(), 260);
}

function showBootError(message) {
  const boot = document.getElementById('boot');
  if (boot) boot.innerHTML = `<div class="empty" style="max-width:420px"><span class="empty-icon">${icon('alert-triangle', 'icon-lg')}</span><h3>Cannot start FamilyCircle</h3><p>${esc(message)}</p><button class="btn btn-outline btn-sm" type="button" onclick="location.reload()">Retry</button></div>`;
}

function showAuth() {
  realtime.disconnect();
  stopTick();
  maps.destroyMap();
  showScreen('auth-screen');
  document.title = 'FamilyCircle — Sign in';
  requestAnimationFrame(() => $('#login-phone')?.focus());
}

/* ==================================================================== auth */
function bindAuthTabs() {
  const tabs = $$('.auth-tab');
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => switchAuthTab(tab.dataset.tab));
  });
  $$('[data-toggle-password]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const input = document.getElementById(btn.dataset.togglePassword);
      if (!input) return;
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      btn.innerHTML = `<svg class="icon icon-sm"><use href="#i-${show ? 'eye-off' : 'eye'}"></use></svg>`;
    });
  });

  const pw = $('#signup-password');
  if (pw) {
    const updateMeter = () => {
      const value = pw.value;
      const score = passwordStrength(value);
      const meter = $('#pw-meter');
      meter.dataset.score = String(score);
      $('#pw-meter-label').textContent = value ? `${strengthLabel(score)} password` : 'Use 8+ characters with a letter and a number';
      const rulesEl = $('#pw-rules');
      if (rulesEl) {
        rulesEl.querySelector('[data-rule="length"]').classList.toggle('ok', value.length >= 8 && value.length <= 128);
        rulesEl.querySelector('[data-rule="letter"]').classList.toggle('ok', /\p{L}/u.test(value));
        rulesEl.querySelector('[data-rule="number"]').classList.toggle('ok', /\d/.test(value));
      }
    };
    pw.addEventListener('input', updateMeter);
    updateMeter();
  }
}

function switchAuthTab(tabName) {
  $$('.auth-tab').forEach((t) => t.setAttribute('aria-selected', String(t.dataset.tab === tabName)));
  $$('.auth-panel').forEach((panel) => {
    const active = panel.id === `panel-${tabName}`;
    panel.classList.toggle('active', active);
    panel.hidden = !active;
  });
  $('#auth-heading').textContent = tabName === 'login' ? 'Welcome back' : 'Create your account';
  $('#auth-subheading').textContent = tabName === 'login'
    ? 'Sign in to see your family circle.'
    : 'One account, then create or join your private family server.';
  hideAuthAlert();
  const firstInput = tabName === 'login' ? $('#login-phone') : $('#signup-name');
  requestAnimationFrame(() => firstInput?.focus());
}

function showAuthAlert(messageHtml, type = 'error') {
  const el = $('#auth-alert');
  el.hidden = false;
  el.className = `alert-alert alert-${type}`;
  el.className = `alert alert-${type}`;
  el.innerHTML = `${icon(type === 'error' ? 'alert-circle' : 'info')}<div>${messageHtml}</div>`;
}

function hideAuthAlert() {
  const el = $('#auth-alert');
  if (el) { el.hidden = true; el.innerHTML = ''; }
}

function bindAuthForms() {
  const loginForm = $('#panel-login');
  const signupForm = $('#panel-signup');

  loginForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearFieldErrors(loginForm);
    hideAuthAlert();
    const phone = $('#login-phone').value;
    const password = $('#login-password').value;
    const phoneErr = clientPhoneError(phone);
    if (phoneErr) setFieldError('login-phone', phoneErr);
    if (!password) setFieldError('login-password', 'Password is required.');
    if (phoneErr || !password) return;

    const button = $('#login-submit');
    setButtonLoading(button, true);
    try {
      await data.login({ phone, password });
      toastSuccess('Signed in. Loading your family circle…');
      await enterApp();
    } catch (err) {
      handleAuthError(err, 'login');
    } finally {
      setButtonLoading(button, false);
    }
  });

  signupForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearFieldErrors(signupForm);
    hideAuthAlert();
    const name = $('#signup-name').value.trim();
    const phone = $('#signup-phone').value;
    const password = $('#signup-password').value;
    const confirmPassword = $('#signup-confirm').value;
    let invalid = false;
    if (name.length < 2) { setFieldError('signup-name', 'Enter your full name (at least 2 characters).'); invalid = true; }
    const phoneErr = clientPhoneError(phone);
    if (phoneErr) { setFieldError('signup-phone', phoneErr); invalid = true; }
    const pwErr = clientPasswordError(password);
    if (pwErr) { setFieldError('signup-password', pwErr); invalid = true; }
    if (confirmPassword !== password) { setFieldError('signup-confirm', 'Passwords do not match.'); invalid = true; }
    if (invalid) return;

    const button = $('#signup-submit');
    setButtonLoading(button, true);
    try {
      await data.signup({ name, phone, password, confirmPassword });
      toastSuccess('Account created. Welcome to FamilyCircle!');
      await enterApp({ isNewAccount: true });
    } catch (err) {
      handleAuthError(err, 'signup');
    } finally {
      setButtonLoading(button, false);
    }
  });

  ['login-phone', 'login-password', 'signup-name', 'signup-phone', 'signup-password', 'signup-confirm'].forEach((id) => {
    const input = document.getElementById(id);
    input?.addEventListener('input', () => {
      if (input.getAttribute('aria-invalid') === 'true') setFieldError(id, null);
    });
  });
}

function handleAuthError(err, context) {
  const fields = err.fieldErrors;
  if (fields) {
    for (const [name, message] of Object.entries(fields)) {
      const map = context === 'login'
        ? { phone: 'login-phone', password: 'login-password' }
        : { name: 'signup-name', phone: 'signup-phone', password: 'signup-password', confirmPassword: 'signup-confirm' };
      if (map[name]) setFieldError(map[name], message);
    }
  }
  if (err.code === 'PHONE_TAKEN') {
    showAuthAlert('That phone number already has an account. Switch to <strong>Sign in</strong> instead.');
    return;
  }
  if (err.code === 'RATE_LIMITED') {
    showAuthAlert(`Too many attempts. Please wait ${err.retryAfter || 60} seconds and try again.`, 'warn');
    return;
  }
  if (err.code === 'INVALID_CREDENTIALS') {
    showAuthAlert('Incorrect phone number or password. Please try again.');
    return;
  }
  if (err.code === 'OFFLINE' || err.isNetwork) {
    showAuthAlert('You appear to be offline. FamilyCircle needs a connection to sign in.');
    return;
  }
  showAuthAlert(esc(err.message || 'Something went wrong. Please try again.'));
}

/* ================================================================== enter */
async function enterApp({ isNewAccount = false } = {}) {
  hideAuthAlert();
  showScreen('app-screen');
  document.title = 'FamilyCircle — Dashboard';

  try {
    await data.loadFamilyState({ silent: true });
  } catch (err) {
    console.warn('[app] state load failed', err.message);
  }
  renderChrome();
  hydrateFromUrl();
  switchView(currentView, { force: true });
  startTick();
  if (!geoUnsub) geoUnsub = geo.onGeoUpdate(onGeoChanged);
  geo.refreshPermission().then((perm) => {
    if (perm === 'granted' && state.sharing) geo.beginSharing();
  });
  realtime.connect();
  realtime.subscribeFamily(state.familyId);
  installRealtimeHandlers();

  if (isNewAccount && !state.familyState?.family) {
    setTimeout(() => openCreateFamilyModal(), 500);
  } else if (!state.familyState?.family) {
    toast('Create a family server or join with an invite code to get started.', { type: 'info', title: 'One more step' });
  }
}

function renderChrome() {
  const me = state.me?.user;
  const name = me?.name || 'Family member';
  $('#side-name').textContent = name;
  $('#side-phone').textContent = me?.phone || '—';
  const sideAvatar = $('#side-avatar');
  sideAvatar.textContent = initials(name);
  sideAvatar.dataset.tone = String(toneFor(me?.id || name));
  // The header avatar doubles as the settings trigger, so it carries the user's
  // initials and tone. Guarded: chrome should degrade, never abort the render.
  const headerAvatar = $('#header-avatar');
  if (headerAvatar) {
    headerAvatar.textContent = initials(name);
    headerAvatar.dataset.tone = String(toneFor(me?.id || name));
  }

  const family = activeFamily();
  $('#header-family').textContent = family?.name || 'FamilyCircle';
  updateConnectionUI();
  updatePendingBadges();
  updateSharingBadge();
}

function updateConnectionUI() {
  const dot = $('#conn-dot');
  const label = $('#conn-label');
  if (!dot || !label) return;
  const status = state.wsStatus;
  dot.classList.remove('offline', 'paused');
  if (status === 'online') {
    label.textContent = 'Live · realtime connected';
  } else if (status === 'connecting' || status === 'reconnecting') {
    dot.classList.add('paused');
    label.textContent = status === 'connecting' ? 'Connecting…' : 'Reconnecting…';
  } else {
    dot.classList.add('offline');
    label.textContent = navigator.onLine ? 'Offline · retrying' : 'Offline';
  }
}

function updatePendingBadges() {
  const count = state.familyState?.pending?.length || 0;
  const navPending = $('#nav-pending');
  const mobilePending = $('#mobile-pending');
  if (navPending) {
    navPending.hidden = count === 0;
    navPending.textContent = String(count);
  }
  if (mobilePending) mobilePending.hidden = count === 0;
}

function updateSharingBadge() {
  const badge = $('#sharing-badge');
  if (badge) badge.hidden = !state.sharing;
}

/* ================================================================ routing */
const VIEW_TITLES = {
  overview: 'Dashboard', map: 'Live map', members: 'Members', safety: 'Safety', permissions: 'Permissions', account: 'Account settings',
};

function switchView(name, { force = false } = {}) {
  if (!VIEW_TITLES[name]) name = 'overview';
  if (!force && currentView === name) {
    // still refresh dynamic content
  }
  if (currentView !== name && (currentView === 'map' || currentView === 'overview')) {
    // the map card detaches itself when reattached below
  }
  currentView = name;
  state.view = name;

  $$('.view').forEach((el) => { el.hidden = el.id !== `view-${name}`; });
  $$('.nav-item').forEach((el) => el.classList.toggle('active', el.dataset.nav === name));
  $$('.bottom-nav button').forEach((el) => el.classList.toggle('active', el.dataset.nav === name));
  $('#sidebar')?.classList.remove('open');
  $('#btn-sidebar')?.setAttribute('aria-expanded', 'false');

  renderCurrentView();
  const url = new URL(window.location.href);
  url.searchParams.set('view', name);
  history.replaceState({ view: name }, '', url);

  if (name === 'map') {
    requestAnimationFrame(() => {
      maps.updateMapData();
      if (visibleMembers().length || state.geo.position) maps.fitToFamily();
    });
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function renderCurrentView() {
  const fs = state.familyState;
  switch (currentView) {
    case 'overview': {
      views.renderOverview($('#overview-content'));
      const greet = $('#greeting');
      if (greet) greet.textContent = views.greetingText();
      const sub = $('#greeting-sub');
      if (sub) sub.textContent = views.greetingSubtitle();
      break;
    }
    case 'map':
      views.renderMapView($('#map-side'));
      break;
    case 'members':
      views.renderMembers($('#members-content'));
      break;
    case 'safety':
      views.renderSafety($('#safety-content'), { contacts: contactsCache, contactsError });
      break;
    case 'permissions':
      views.renderPermissions($('#permissions-content'));
      break;
    case 'account':
      views.renderAccount($('#account-content'), { sessions: sessionsCache, sessionsError, health: healthCache });
      break;
    default:
      break;
  }
  if (currentView === 'safety' && contactsCache === null && !contactsError) loadContacts();
  if (currentView === 'account' && sessionsCache === null && !sessionsError) loadSessions();
  bindViewSpecificHandlers();
  updatePendingBadges();
}

/* ====================================================== view-specific binds */
function bindViewSpecificHandlers() {
  const switcher = $('#family-switcher');
  if (switcher) {
    switcher.addEventListener('change', async () => {
      const id = switcher.value;
      try {
        await data.selectFamily(id);
        realtime.subscribeFamily(id);
        renderChrome();
        renderCurrentView();
        toastSuccess('Switched family server.');
      } catch (err) {
        data.handleActionError(err, 'Could not switch family server.');
      }
    });
  }

  // permissions matrix
  $$('[data-perm]').forEach((input) => {
    input.addEventListener('change', async () => {
      const memberId = input.dataset.member;
      const perm = input.dataset.perm;
      input.disabled = true;
      try {
        await data.updateMember(memberId, { permissions: { [perm]: input.checked } });
        toastSuccess('Permission updated.');
        await reloadState();
      } catch (err) {
        input.checked = !input.checked;
        data.handleActionError(err, 'Could not update permission.');
      } finally {
        input.disabled = false;
      }
    });
  });

  bindToggle('#toggle-sharing', (checked) => (checked ? startSharing() : stopSharing()));
  bindToggle('#toggle-sharing-safety', (checked) => (checked ? startSharing() : stopSharing()));
  bindToggle('#perm-host-visible', async (checked) => {
    await updateFamilySettings({ hostVisible: checked });
  });
  bindToggle('#perm-member-visibility', async (checked) => {
    await updateFamilySettings({ memberVisibility: checked });
  });
  bindToggle('#toggle-host-visibility', async (checked) => {
    await updateFamilySettings({ hostVisible: checked });
  });
  bindToggle('#toggle-family-visibility', async (checked) => {
    await updateFamilySettings({ memberVisibility: checked });
  });
  bindToggle('#perm-my-share', async (checked) => {
    await updateMyPreferences({ shareLocation: checked });
    if (!checked) geo.pauseSharing();
  });
  bindToggle('#perm-my-view', async (checked) => {
    await updateMyPreferences({ viewMembers: checked });
  });

  const passwordForm = $('#password-form');
  if (passwordForm) passwordForm.addEventListener('submit', onChangePassword);
}

function bindToggle(selector, handler) {
  const el = $(selector);
  if (!el) return;
  el.addEventListener('change', async () => {
    const checked = el.checked;
    el.disabled = true;
    try {
      await handler(checked);
    } catch (err) {
      el.checked = !checked;
      data.handleActionError(err);
    } finally {
      el.disabled = false;
    }
  });
}

/* ============================================================ global events */
function bindGlobalActions() {
  document.addEventListener('click', async (event) => {
    const navEl = event.target.closest('[data-nav]');
    if (navEl && !navEl.disabled) {
      event.preventDefault();
      switchView(navEl.dataset.nav);
      return;
    }
    const modeEl = event.target.closest('[data-map-mode]');
    if (modeEl) {
      maps.setMapMode(modeEl.dataset.mapMode);
      return;
    }
    const actionEl = event.target.closest('[data-action]');
    if (!actionEl || actionEl.disabled) return;
    await handleAction(actionEl.dataset.action, actionEl, event);
  });

  $('#btn-sidebar')?.addEventListener('click', () => {
    const sidebar = $('#sidebar');
    sidebar?.classList.toggle('open');
    $('#btn-sidebar')?.setAttribute('aria-expanded', String(sidebar?.classList.contains('open')));
  });

  window.addEventListener('fc:unauthorized', () => {
    if (!state.me) return;
    toastWarn('Your session expired. Please sign in again.');
    setState({ me: null, familyState: null });
    showAuth();
  });

  window.addEventListener('fc:csrf-invalid', () => {
    data.loadMe().then(() => toast('Security token refreshed. Please retry.', { type: 'info' })).catch(() => {});
  });

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    state.installPrompt = event;
    setState({ installPrompt: event });
    const btn = $('#auth-install-btn');
    if (btn) btn.hidden = false;
  });
}

async function handleAction(action, el, event) {
  try {
    switch (action) {
      case 'logout': return await doLogout();
      case 'home-top': {
        if (event) event.preventDefault();
        window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }
      case 'home-signin': return goToAuth('login');
      case 'home-signup': return goToAuth('signup');
      case 'back-home': {
        if (event) event.preventDefault();
        return showHome();
      }
      case 'toggle-theme': {
        const next = toggleTheme();
        toast(`${THEME_META[next].label} theme on`, { type: 'info', duration: 1800 });
        // The account screen shows the theme picker; keep its badge honest if
        // the toggle was used while that screen is open.
        // The Appearance card can be on screen twice — once on the settings page
        // and once inside the popover — so refresh every badge rather than one id.
        $$('[data-theme-badge]').forEach((b) => { b.textContent = THEME_META[next].label; });
        if (currentView === 'account') {
          views.renderAccount($('#account-content'), {
            sessions: sessionsCache, sessionsError, health: healthCache, tab: views.currentAccountTab(),
          });
        }
        if (settingsMenuOpen) renderSettingsMenu();
        return undefined;
      }
      case 'set-theme': {
        const name = el.dataset.themeName;
        if (!name || name === currentTheme()) { setTheme(name); return undefined; }
        const applied = setTheme(name);
        toast(`${THEME_META[applied].label} theme on`, { type: 'info', duration: 1800 });
        if (currentView === 'account') {
          views.renderAccount($('#account-content'), {
            sessions: sessionsCache, sessionsError, health: healthCache, tab: views.currentAccountTab(),
          });
        }
        if (settingsMenuOpen) renderSettingsMenu();
        return undefined;
      }
      case 'refresh': return await doRefresh(el);
      case 'start-sharing': return await startSharing();
      case 'stop-sharing': return await stopSharing();
      case 'refresh-location': return await refreshAddress();
      case 'map-center': {
        if (!maps.centerOnMe()) toastWarn('No location to center on yet. Start sharing first.');
        return;
      }
      case 'map-fit': {
        if (!visibleMembers().length && !state.geo.position) return toastWarn('No family locations to fit yet.');
        maps.fitToFamily();
        return;
      }
      case 'copy-invite': {
        const code = $('#invite-code-value')?.textContent?.trim() || activeFamily()?.inviteCode;
        if (code) await copyText(code, `Invite code ${code} copied`);
        return;
      }
      case 'rotate-invite': return await rotateInvite();
      case 'members-add': {
        // The add-member path IS the invite code. It lives in the Add member
        // card; scroll it into view instead of duplicating the code up top.
        const card = $('#members-content .invite-box')?.closest('.card');
        if (!card) {
          toast('Only the family host can add members.', { type: 'info' });
          return;
        }
        card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        card.classList.add('flash-highlight');
        setTimeout(() => card.classList.remove('flash-highlight'), 1200);
        return;
      }
      case 'open-create': closeSettingsMenu(); return openCreateFamilyModal();
      case 'open-join': closeSettingsMenu(); return openJoinFamilyModal();
      case 'open-install': return openInstallModal();
      case 'open-security': return openSecurityModal();
      case 'open-alerts': return openAlertsModal();
      case 'approve-member': return await approveMember(el.dataset.member);
      case 'revoke-member': return await revokeMember(el.dataset.member);
      case 'remove-member': return await removeMember(el.dataset.member);
      case 'edit-permissions': return openMemberPermissionsModal(el.dataset.member);
      case 'member-details': return openMemberDetails(el.dataset.member);
      case 'focus-member': return focusMember(el.dataset.member);
      case 'sos': return openSosModal();
      case 'resolve-alert': return await resolveAlert(el.dataset.alert);
      case 'add-contact': return openAddContactModal();
      case 'delete-contact': return await removeContact(el.dataset.contact);
      case 'edit-profile': return openEditProfileModal();
      case 'refresh-sessions': return loadSessions(true);
      case 'open-settings-menu': {
        // "Change theme" in the sidebar opens the same popover pre-pointed at
        // Preferences, so the list entry lands people on the theme control.
        const tab = el.dataset.tabTarget;
        return tab ? openSettingsMenu(tab) : toggleSettingsMenu();
      }
      case 'settings-tab': {
        const tab = el.dataset.tab;
        if (!tab) return undefined;
        renderSettingsMenu({ tab });
        const pop = $('#settings-pop');
        if (pop) pop.dataset.tab = tab;
        if (tab === 'security' && sessionsCache === null && !sessionsError) loadSessions();
        return undefined;
      }
      case 'account-tab': {
        const tab = el.dataset.tab;
        if (!tab) return undefined;
        views.renderAccount($('#account-content'), {
          sessions: sessionsCache, sessionsError, health: healthCache, tab,
        });
        bindViewSpecificHandlers();
        if (tab === 'security' && sessionsCache === null && !sessionsError) loadSessions();
        return undefined;
      }
      case 'open-settings': {
        closeSettingsMenu();
        switchView('account');
        return undefined;
      }
      case 'revoke-session': return await revokeSession(el.dataset.session);
      case 'revoke-other-sessions': return await revokeOtherSessions();
      case 'clear-local': return await clearLocal();
      case 'switch-family': return await switchFamily(el.dataset.family);
      case 'check-updates': return await checkUpdates(el);
      case 'map-fullscreen': return toggleFullscreen();
      case 'toggle-sidebar': {
        $('#sidebar')?.classList.toggle('open');
        return;
      }
      default: return undefined;
    }
  } catch (err) {
    data.handleActionError(err);
  }
}

/* ================================================================== logout */
async function doLogout() {
  const ok = await confirmModal({
    title: 'Sign out of FamilyCircle?',
    message: 'Your session will be invalidated on the server. Location sharing stops immediately.',
    confirmLabel: 'Sign out', tone: 'danger', iconName: 'log-out',
  });
  if (!ok) return;
  setButtonLoading($('[data-action="logout"]'), true);
  await geo.endSharing({ clearServer: false }).catch(() => {});
  geo.stopWatch();
  realtime.disconnect();
  await data.logout();
  contactsCache = null; sessionsCache = null; healthCache = null;
  closeModal();
  showAuth();
  $('#login-password').value = '';
  toastSuccess('Signed out safely.');
}

/* ================================================================ refresh */
const doRefresh = debounce(async (el) => {
  const btn = typeof el === 'object' && el instanceof HTMLElement ? el : null;
  setButtonLoading(btn, true);
  try {
    if (!navigator.onLine) {
      toastWarn('You are offline — showing the last synced data.');
      return;
    }
    await data.loadFamilyState({ silent: true });
    await data.fetchLocations();
    renderChrome();
    renderCurrentView();
    maps.updateMapData();
    if (currentView === 'account') await loadSessions(true);
    toastSuccess('Family data refreshed.');
  } catch (err) {
    data.handleActionError(err, 'Refresh failed.');
  } finally {
    setButtonLoading(btn, false);
  }
}, 400);

async function reloadState() {
  await data.loadFamilyState({ silent: true });
  await data.fetchLocations();
  renderChrome();
  renderCurrentView();
  maps.updateMapData();
}

/* ================================================================= sharing */
async function startSharing() {
  const me = myMember();
  if (!state.familyState?.family) {
    openJoinFamilyModal('Create or join a family before sharing your location.');
    return;
  }
  if (me && me.status !== 'approved') {
    toastWarn('Your request is still pending. Live sharing unlocks after the host approves you.');
    return;
  }
  if (me && me.permissions?.canShareLocation === false) {
    toastError('The host has disabled location sharing for your account.');
    return;
  }
  if (state.geo.permission === 'denied') {
    openPermissionHelp();
    return;
  }
  const ok = await geo.beginSharing();
  if (!ok) {
    if (state.geo.status === 'blocked') openPermissionHelp();
    return;
  }
  updateSharingBadge();
  toastSuccess('Location sharing is live. Your family can now see you.', { title: 'Sharing started' });
  await data.fetchLocations();
  if (geo.currentPosition()) {
    const key = `speed-${Date.now()}`;
    // immediately reverse-geocode for the address card
    const meNow = myMember();
    if (meNow) {
      data.reverseGeocode(meNow.id, geo.currentPosition().latitude, geo.currentPosition().longitude).then(() => {
        if (currentView === 'overview' || currentView === 'map') renderCurrentView();
      });
    }
  }
  renderCurrentView();
  maps.updateMapData({ fit: true });
}

async function stopSharing() {
  await geo.endSharing();
  updateSharingBadge();
  toast('Location sharing stopped. Your live position was removed from the family server.', { type: 'info', title: 'Sharing stopped' });
  renderCurrentView();
  maps.updateMapData();
}

function onGeoChanged() {
  updateSharingBadge();
  maps.updateMapData();
  const liveEls = $$('[data-live="geo-status"]');
  liveEls.forEach((el) => { el.textContent = state.geo.status; });
  if (currentView === 'overview' || currentView === 'safety') {
    // update just the location card, keep map instance alive
    const slot = $('#overview-map-slot');
    const me = myMember();
    if (me && state.geo.position && state.sharing) {
      const addr = state.addresses.get(me.id);
      const key = `${state.geo.position.latitude.toFixed(4)},${state.geo.position.longitude.toFixed(4)}`;
      if (!addr || addr.key !== key) {
        data.reverseGeocode(me.id, state.geo.position.latitude, state.geo.position.longitude).then((res) => {
          if (res) renderCurrentView();
        });
      }
    }
  }
}

async function refreshAddress() {
  const me = myMember();
  const pos = state.geo.position || (me && state.locations.get(me.id));
  if (!me || !pos) {
    toastWarn('No position to look up yet.');
    return;
  }
  state.addresses.delete(me.id);
  const result = await data.reverseGeocode(me.id, pos.latitude, pos.longitude);
  if (result) toastSuccess('Address refreshed.');
  else toastWarn('Address lookup is unavailable right now. Coordinates are still visible.');
  renderCurrentView();
}

function openPermissionHelp() {
  openModal({
    title: 'Location permission needed',
    iconName: 'map-pin',
    iconTone: 'amber',
    subtitle: 'Your browser blocked location access for this site.',
    body: `<div class="stack-sm">
      <p class="small" style="color:var(--text-2)">Allow location access to share your live position with your family:</p>
      <div class="security-list">
        <div class="security-item">${icon('lock')}<span>Chrome / Edge <small>Click the lock icon in the address bar → Location → Allow → reload this page.</small></span></div>
        <div class="security-item">${icon('compass')}<span>Safari <small>Settings for this site → Location → Allow.</small></span></div>
        <div class="security-item">${icon('smartphone')}<span>Android / iOS <small>Also check that Location/GPS is enabled in system settings.</small></span></div>
        <div class="security-item">${icon('shield')}<span>Secure context <small>Browsers only allow location on HTTPS (or localhost).</small></span></div>
      </div>
      <div class="alert alert-info">${icon('info')}<div>FamilyCircle only asks for location when you press “Use my location”. High-accuracy mode uses GPS and may use more battery.</div></div>
    </div>`,
    actions: [{ label: 'Got it', value: 'ok', variant: 'btn-primary' }],
  });
}

/* ================================================================== family */
function openCreateFamilyModal() {
  openModal({
    title: 'Create a family server',
    iconName: 'server',
    iconTone: 'blue',
    subtitle: 'You will be the host and control who joins.',
    body: `<form id="create-family-form" novalidate>
      <div class="field">
        <label for="family-name">Family name</label>
        <div class="input-wrap">${icon('home')}<input class="input" id="family-name" placeholder="The Sharma Family" maxlength="60" autocomplete="off" data-autofocus required /></div>
        <p class="field-error" id="family-name-error">${icon('alert-circle')}<span></span></p>
        <p class="field-hint">Visible only to you and your approved members.</p>
      </div>
      <div class="alert alert-info">${icon('shield')}<div>A unique invite code is generated automatically. New members stay pending until you approve them.</div></div>
    </form>`,
    actions: [
      { label: 'Cancel', value: 'cancel', variant: 'btn-ghost' },
      { label: 'Create family', value: 'create', variant: 'btn-primary', icon: 'plus', id: 'create-family-btn' },
    ],
    onAction: async (value) => {
      if (value !== 'create') return true;
      const input = $('#family-name');
      const name = input?.value.trim() || '';
      if (name.length < 2) {
        setFieldError('family-name', 'Family name must be at least 2 characters.');
        return false;
      }
      const btn = $('#create-family-btn');
      setButtonLoading(btn, true);
      try {
        const result = await data.createFamily(name);
        realtime.subscribeFamily(result.familyId);
        toastSuccess(`“${name}” is ready. Invite code: ${result.inviteCode}`, { title: 'Family server created' });
        renderChrome();
        renderCurrentView();
        return true;
      } catch (err) {
        setButtonLoading(btn, false);
        setFieldError('family-name', err.message);
        filterModalError(err);
        return false;
      }
    },
    onRender: (root) => {
      root.querySelector('#create-family-form')?.addEventListener('submit', (e) => {
        e.preventDefault();
        root.querySelector('[data-modal-action="create"]')?.click();
      });
    },
  });
}

function openJoinFamilyModal(preface = '') {
  openModal({
    title: 'Join a family server',
    iconName: 'key',
    iconTone: 'purple',
    subtitle: 'Enter the invite code your family host shared.',
    body: `${preface ? `<div class="alert alert-warn">${icon('info')}<div>${esc(preface)}</div></div>` : ''}
      <form id="join-family-form" novalidate style="margin-top:${preface ? '14px' : '0'}">
      <div class="field">
        <label for="invite-code">Invite code</label>
        <div class="input-wrap">${icon('key')}<input class="input mono" id="invite-code" placeholder="FC-7N4K2" maxlength="9" autocomplete="off" spellcheck="false" style="letter-spacing:.12em;text-transform:uppercase" data-autofocus required /></div>
        <p class="field-error" id="invite-code-error">${icon('alert-circle')}<span></span></p>
        <p class="field-hint">Codes look like <span class="mono">FC-7N4K2</span> (case-insensitive).</p>
      </div>
      <div class="alert alert-info">${icon('clock')}<div>After you request to join, the host must approve you before you can see or share live locations.</div></div>
    </form>`,
    actions: [
      { label: 'Cancel', value: 'cancel', variant: 'btn-ghost' },
      { label: 'Request to join', value: 'join', variant: 'btn-primary', icon: 'log-in', id: 'join-family-btn' },
    ],
    onAction: async (value) => {
      if (value !== 'join') return true;
      const input = $('#invite-code');
      const code = input?.value.trim() || '';
      if (!code) {
        setFieldError('invite-code', 'Enter the invite code.');
        return false;
      }
      const btn = $('#join-family-btn');
      setButtonLoading(btn, true);
      try {
        const result = await data.joinFamily(code);
        toastSuccess(result.message || 'Request sent. The host will review it.', { title: 'Join request sent' });
        renderChrome();
        renderCurrentView();
        return true;
      } catch (err) {
        setButtonLoading(btn, false);
        setFieldError('invite-code', err.message);
        return false;
      }
    },
    onRender: (root) => {
      const input = root.querySelector('#invite-code');
      input?.addEventListener('input', () => {
        let value = input.value.toUpperCase().replace(/\s/g, '');
        if (!value.startsWith('FC-') && value.length >= 3) value = `FC-${value.replace(/^FC-?/, '')}`;
        input.value = value.slice(0, 9);
      });
      root.querySelector('#join-family-form')?.addEventListener('submit', (e) => {
        e.preventDefault();
        root.querySelector('[data-modal-action="join"]')?.click();
      });
    },
  });
}

function filterModalError(err) {
  if (err.code === 'ALREADY_HOST') {
    toastWarn('You already host a family server. Open it from the family switcher.');
  }
}

async function rotateInvite() {
  const ok = await confirmModal({
    title: 'Generate a new invite code?',
    message: 'The current code stops working immediately. Anyone you already invited will need the new code.',
    confirmLabel: 'Generate new code', tone: 'amber', iconName: 'refresh',
  });
  if (!ok) return;
  try {
    const result = await data.rotateInvite();
    await reloadState();
    toastSuccess(`New invite code: ${result.inviteCode}`);
  } catch (err) {
    data.handleActionError(err, 'Could not rotate the invite code.');
  }
}

async function switchFamily(familyId) {
  await data.selectFamily(familyId);
  realtime.subscribeFamily(familyId);
  renderChrome();
  renderCurrentView();
  toastSuccess('Family server switched.');
}

/* =============================================================== moderation */
async function approveMember(memberId) {
  if (!memberId) return;
  const btn = $(`[data-action="approve-member"][data-member="${CSS.escape(memberId)}"]`);
  setButtonLoading(btn, true);
  try {
    const result = await data.approveMember(memberId);
    await reloadState();
    toastSuccess(result.message || 'Member approved. They can now share and view locations.');
  } catch (err) {
    data.handleActionError(err, 'Could not approve member.');
  } finally {
    setButtonLoading(btn, false);
  }
}

async function revokeMember(memberId, { skipConfirm = false } = {}) {
  if (!memberId) return;
  const pendingRequest = state.familyState?.pending?.find((p) => p.id === memberId);
  const name = pendingRequest?.name || state.familyState?.members?.find((m) => m.id === memberId)?.name || 'this member';
  if (!skipConfirm) {
    const ok = await confirmModal({
      title: pendingRequest ? `Deny ${name}'s request?` : `Revoke ${name}'s access?`,
      message: pendingRequest
        ? 'They will be removed from pending requests and cannot access the family server unless they request again.'
        : 'They lose access immediately: live locations hide, WebSocket subscriptions drop and their stored coordinates are deleted.',
      confirmLabel: pendingRequest ? 'Deny request' : 'Revoke access',
      tone: 'danger', iconName: 'user-x',
    });
    if (!ok) return;
  }
  try {
    await data.revokeMember(memberId);
    await reloadState();
    toastSuccess(pendingRequest ? 'Request denied.' : 'Access revoked and stored location removed.');
  } catch (err) {
    data.handleActionError(err, 'Could not revoke access.');
  }
}

async function removeMember(memberId) {
  const ok = await confirmModal({
    title: 'Remove this member permanently?',
    message: 'This deletes their membership record from the family server. They can re-join later only with a valid invite code and your approval.',
    confirmLabel: 'Remove member', tone: 'danger', iconName: 'trash',
  });
  if (!ok) return;
  try {
    await data.removeMember(memberId);
    await reloadState();
    toastSuccess('Member removed from the family server.');
  } catch (err) {
    data.handleActionError(err, 'Could not remove member.');
  }
}

function openMemberPermissionsModal(memberId) {
  const member = state.familyState?.members?.find((m) => m.id === memberId);
  if (!member) return;
  const p = member.permissions || {};
  openModal({
    title: `Access for ${member.name}`,
    iconName: 'key',
    iconTone: 'blue',
    subtitle: 'Choose exactly what this member can see and share.',
    body: `<div class="stack-sm">
      <label class="switch">
        <input type="checkbox" id="m-perm-view" ${p.canViewMembers ? 'checked' : ''} />
        <span class="switch-track"></span>
        <span class="switch-label">Can view member list <small>See other approved members and their locations</small></span>
      </label>
      <label class="switch">
        <input type="checkbox" id="m-perm-share" ${p.canShareLocation ? 'checked' : ''} />
        <span class="switch-track"></span>
        <span class="switch-label">Can share location <small>Allow this member to broadcast their position</small></span>
      </label>
      <label class="switch">
        <input type="checkbox" id="m-perm-host" ${p.canViewHost ? 'checked' : ''} ${state.familyState?.family?.settings?.hostVisible ? '' : 'disabled'} />
        <span class="switch-track"></span>
        <span class="switch-label">Can see host location <small>${state.familyState?.family?.settings?.hostVisible ? 'Host sharing is on' : 'Turn on “Host shares location” first'}</small></span>
      </label>
      <div class="field" style="margin-top:6px">
        <label for="m-display-name">Display name <span class="label-hint">optional</span></label>
        <input class="input" id="m-display-name" value="${esc(member.displayName || member.name)}" maxlength="40" />
      </div>
    </div>`,
    actions: [
      { label: 'Cancel', value: 'cancel', variant: 'btn-ghost' },
      { label: 'Save access', value: 'save', variant: 'btn-primary', icon: 'check', id: 'save-member-perms' },
    ],
    onAction: async (value) => {
      if (value !== 'save') return true;
      const btn = $('#save-member-perms');
      setButtonLoading(btn, true);
      try {
        await data.updateMember(memberId, {
          permissions: {
            canViewMembers: $('#m-perm-view').checked,
            canShareLocation: $('#m-perm-share').checked,
            canViewHost: $('#m-perm-host').checked,
          },
          displayName: $('#m-display-name').value.trim() || member.displayName,
        });
        await reloadState();
        toastSuccess('Member access updated.');
        return true;
      } catch (err) {
        setButtonLoading(btn, false);
        toastError(err.message);
        return false;
      }
    },
  });
}

function openMemberDetails(memberId) {
  const member = state.familyState?.members?.find((m) => m.id === memberId);
  if (!member) return;
  const loc = state.locations.get(member.id) || member.location;
  const addr = state.addresses.get(member.id)?.data;
  const isHost = state.familyState?.canManage;
  openModal({
    title: member.name,
    iconName: member.isHost ? 'crown' : 'user',
    iconTone: member.isHost ? 'amber' : 'blue',
    wide: true,
    body: `<div class="stack-sm">
      <div class="row" style="gap:14px">
        ${avatar(member, 'avatar-lg')}
        <div class="grow">
          <div class="row" style="gap:6px">${statusBadge(member.status)}${member.isHost ? '<span class="badge badge-host">Host</span>' : ''}${member.isSelf ? '<span class="badge badge-green">You</span>' : ''}</div>
          <p class="tiny muted" style="margin-top:4px">Last seen ${esc(relativeTime(member.lastSeen))} · ${member.online ? 'online' : 'offline'}</p>
        </div>
      </div>
      <div class="kv">
        <div class="kv-row"><dt>Role</dt><dd>${member.isHost ? 'Host' : 'Member'}</dd></div>
        <div class="kv-row"><dt>Joined</dt><dd>${esc(fullDate(member.approvedAt || member.createdAt))}</dd></div>
        <div class="kv-row"><dt>Location</dt><dd>${loc ? esc(formatAccuracy(loc.accuracy)) : esc(describeHiddenReason(member.hiddenReason))}</dd></div>
        <div class="kv-row"><dt>Coordinates</dt><dd class="mono tiny">${loc ? `${esc(formatCoord(loc.latitude, 'lat'))} · ${esc(formatCoord(loc.longitude, 'lng'))}` : 'hidden'}</dd></div>
        <div class="kv-row"><dt>Updated</dt><dd>${loc ? esc(relativeTime(loc.updatedAt)) : '—'}</dd></div>
        <div class="kv-row"><dt>Sharing</dt><dd>${member.permissions?.canShareLocation ? '<span class="badge badge-green">On</span>' : '<span class="badge badge-gray">Off</span>'}</dd></div>
        <div class="kv-row"><dt>Sees members</dt><dd>${member.permissions?.canViewMembers ? 'Yes' : 'No'}</dd></div>
        <div class="kv-row"><dt>Sees host</dt><dd>${member.permissions?.canViewHost ? 'Yes' : 'No'}</dd></div>
      </div>
      ${addr ? `<div class="address-block">
        <span class="addr-main">${esc(addr.name || addr.shortLabel)}</span>
        <span class="addr-sub">${esc(addr.displayName || '')}</span>
        <div class="addr-parts">
          ${addr.road ? `<span class="addr-part">${icon('road')}<span>Road</span>${esc(addr.road)}</span>` : ''}
          ${addr.neighbourhood ? `<span class="addr-part">${icon('home')}<span>Colony</span>${esc(addr.neighbourhood)}</span>` : ''}
          ${addr.city ? `<span class="addr-part">${icon('building')}<span>City</span>${esc(addr.city)}</span>` : ''}
          ${addr.postalCode ? `<span class="addr-part">${icon('mail')}<span>PIN</span>${esc(addr.postalCode)}</span>` : ''}
        </div>
      </div>` : ''}
    </div>`,
    actions: [
      ...(loc ? [{ label: 'Locate on map', value: 'locate', variant: 'btn-primary', icon: 'crosshair' }] : []),
      ...(isHost && !member.isHost && !member.isSelf ? [
        { label: 'Access', value: 'access', variant: 'btn-outline', icon: 'key' },
        { label: 'Revoke', value: 'revoke', variant: 'btn-danger', icon: 'user-x' },
      ] : []),
      { label: 'Close', value: 'close', variant: 'btn-ghost' },
    ],
    onAction: async (value) => {
      if (value === 'locate') {
        switchView('map');
        setTimeout(() => maps.focusMember(member.id), 450);
        return false;
      }
      if (value === 'access') {
        setTimeout(() => openMemberPermissionsModal(member.id), 120);
        return false;
      }
      if (value === 'revoke') {
        setTimeout(() => revokeMember(member.id), 120);
        return false;
      }
      return true;
    },
  });
  if (loc) data.reverseGeocode(member.id, loc.latitude, loc.longitude);
}

function focusMember(memberId) {
  if (!state.locations.get(memberId)) {
    toastWarn('No live location available for that member.');
    return;
  }
  if (currentView !== 'map') {
    switchView('map');
    setTimeout(() => maps.focusMember(memberId), 420);
  } else {
    maps.focusMember(memberId);
  }
}

/* ==================================================================== SOS */
function openSosModal() {
  const me = myMember();
  const canSos = state.familyState?.family && state.familyState.family.myStatus === 'approved';
  if (!canSos) {
    toastWarn('SOS is available after you join an approved family server.');
    return;
  }
  const pos = state.geo.position;
  openModal({
    title: 'Send emergency SOS?',
    iconName: 'siren',
    iconTone: 'danger',
    subtitle: `This alerts everyone in ${activeFamily()?.name || 'your family'} right now.`,
    body: `<div class="sos-modal">
      <div class="sos-rings"><span class="sos-btn-core">${icon('siren', 'icon-xl')}</span></div>
      <p class="small" style="color:var(--text-2)">Your family will see an emergency banner with your name${pos ? ' and your current location' : ''}. Only use this in a real emergency.</p>
      <div class="field" style="margin-top:14px;text-align:left">
        <label for="sos-message">Short message <span class="label-hint">optional</span></label>
        <input class="input" id="sos-message" maxlength="200" placeholder="e.g. Need help near the market" />
      </div>
      ${!pos ? `<div class="alert alert-warn" style="text-align:left">${icon('info')}<div>No location yet — press “Send location with alert” to attach coordinates (this asks for permission once).</div></div>` : ''}
      <div class="alert alert-warn" style="text-align:left">${icon('alert-triangle')}<div>Demo mode: an in-app alert is sent. No SMS is delivered unless a notification provider is configured on the server.</div></div>
    </div>`,
    actions: [
      { label: 'Cancel', value: 'cancel', variant: 'btn-ghost' },
      { label: pos ? 'Send SOS with location' : 'Get location & send', value: 'send', variant: 'btn-danger-solid', icon: 'siren', id: 'sos-send' },
    ],
    onAction: async (value) => {
      if (value !== 'send') return true;
      const btn = $('#sos-send');
      setButtonLoading(btn, true);
      try {
        let location = state.geo.position;
        if (!location) {
          const ok = await geo.startWatching({ silent: true });
          location = ok ? state.geo.position : null;
        }
        const result = await data.raiseSOS({
          latitude: location?.latitude,
          longitude: location?.longitude,
          accuracy: location?.accuracy,
          message: $('#sos-message')?.value.trim() || undefined,
        });
        await data.loadAlerts().catch(() => {});
        renderCurrentView();
        openModal({
          title: 'SOS sent to your family',
          iconName: 'check-circle',
          iconTone: 'green',
          body: `<div class="alert alert-success">${icon('check-circle')}<div>${esc(result.notification?.message || 'Your family was alerted inside the app.')}</div></div>
            <p class="tiny muted" style="margin-top:10px">If this is a real emergency, also call your local emergency number.</p>`,
          actions: [{ label: 'Understood', value: 'ok', variant: 'btn-primary' }],
        });
        return true;
      } catch (err) {
        setButtonLoading(btn, false);
        toastError(err.message);
        return false;
      }
    },
  });
}

async function resolveAlert(alertId) {
  try {
    await data.resolveAlert(alertId);
    await data.loadAlerts();
    renderCurrentView();
    toastSuccess('Alert marked as resolved.');
  } catch (err) {
    data.handleActionError(err, 'Could not resolve alert.');
  }
}

function openAlertsModal() {
  const alerts = state.alerts || [];
  openModal({
    title: 'Safety alerts',
    iconName: 'bell',
    iconTone: alerts.length ? 'danger' : 'blue',
    body: alerts.length
      ? `<div class="list">${alerts.map((a) => `<div class="list-row">
          <span class="stat-icon red">${icon('siren')}</span>
          <div class="grow"><strong>${esc(a.memberName)}${a.mine ? ' (you)' : ''}</strong>
          <span>${esc(relativeTime(a.createdAt))}${a.message ? ` · ${esc(a.message)}` : ''}</span></div>
          ${state.familyState?.canManage ? `<button class="btn btn-sm btn-outline" data-action="resolve-alert" data-alert="${esc(a.id)}" data-modal-close-inline>${icon('check')} Resolve</button>` : ''}
        </div>`).join('')}</div>`
      : `<div class="empty"><span class="empty-icon">${icon('shield-check', 'icon-lg')}</span><h3>No active alerts</h3><p>Your family has no open SOS alerts right now.</p></div>`,
    actions: [{ label: 'Close', value: 'close', variant: 'btn-ghost' }],
  });
}

/* ================================================================ contacts */
async function loadContacts() {
  try {
    const result = await data.loadContacts();
    contactsCache = result.contacts || [];
    contactsError = null;
  } catch (err) {
    contactsError = err.message;
  }
  if (currentView === 'safety') renderCurrentView();
}

function openAddContactModal() {
  openModal({
    title: 'Add a trusted contact',
    iconName: 'phone',
    iconTone: 'green',
    subtitle: 'Someone outside the family server you can reach in an emergency.',
    body: `<form id="contact-form" novalidate>
      <div class="field">
        <label for="contact-name">Name</label>
        <input class="input" id="contact-name" maxlength="60" placeholder="Dr. Meera Nair" data-autofocus required />
        <p class="field-error" id="contact-name-error">${icon('alert-circle')}<span></span></p>
      </div>
      <div class="field">
        <label for="contact-phone">Phone number</label>
        <div class="input-wrap">${icon('phone')}<input class="input" id="contact-phone" type="tel" placeholder="+91 98765 43210" required /></div>
        <p class="field-error" id="contact-phone-error">${icon('alert-circle')}<span></span></p>
      </div>
      <div class="field">
        <label for="contact-relation">Relationship <span class="label-hint">optional</span></label>
        <input class="input" id="contact-relation" maxlength="40" placeholder="Neighbour / Doctor" />
      </div>
      <p class="tiny muted">${icon('lock')} Stored encrypted (AES-256-GCM) and visible only to you.</p>
    </form>`,
    actions: [
      { label: 'Cancel', value: 'cancel', variant: 'btn-ghost' },
      { label: 'Save contact', value: 'save', variant: 'btn-primary', icon: 'plus', id: 'save-contact' },
    ],
    onAction: async (value) => {
      if (value !== 'save') return true;
      const name = $('#contact-name').value.trim();
      const phone = $('#contact-phone').value.trim();
      const relation = $('#contact-relation').value.trim();
      let bad = false;
      if (name.length < 2) { setFieldError('contact-name', 'Enter a name.'); bad = true; }
      const phoneErr = clientPhoneError(phone);
      if (phoneErr) { setFieldError('contact-phone', phoneErr); bad = true; }
      if (bad) return false;
      const btn = $('#save-contact');
      setButtonLoading(btn, true);
      try {
        await data.addContact({ name, phone, relation });
        contactsCache = null;
        await loadContacts();
        toastSuccess('Trusted contact saved.');
        return true;
      } catch (err) {
        setButtonLoading(btn, false);
        toastError(err.message);
        return false;
      }
    },
  });
}

async function removeContact(id) {
  const ok = await confirmModal({
    title: 'Remove trusted contact?', message: 'They will no longer appear in your emergency contacts list.',
    confirmLabel: 'Remove', tone: 'danger', iconName: 'trash',
  });
  if (!ok) return;
  try {
    await data.deleteContact(id);
    contactsCache = null;
    await loadContacts();
    toastSuccess('Contact removed.');
  } catch (err) {
    data.handleActionError(err, 'Could not remove contact.');
  }
}

/* ================================================================= account */
/* ---------------------------------------------------------- settings popover */
/* The header's settings button opens a popover carrying the account sections, so
   profile, security and the theme are reachable without leaving the page you are
   on. It renders from the same section functions as the settings page, and every
   control inside it is a normal data-action, so delegation handles them. */
let settingsMenuOpen = false;

function renderSettingsMenu({ tab = null } = {}) {
  const pop = $('#settings-pop');
  if (!pop) return;
  const next = tab || pop.dataset.tab || 'profile';
  views.renderSettingsPanel(pop, { sessions: sessionsCache, sessionsError, tab: next });
  pop.dataset.tab = next;
}

function openSettingsMenu(tab = null) {
  const pop = $('#settings-pop');
  const trigger = $('#btn-settings-menu');
  if (!pop || !trigger) return;
  renderSettingsMenu({ tab });
  pop.hidden = false;
  settingsMenuOpen = true;
  trigger.setAttribute('aria-expanded', 'true');
  // On phones the page list is a drawer; opening the panel from "Change theme"
  // should dismiss it, or the panel would sit on top of the scrim.
  $('#sidebar')?.classList.remove('open');
  $('#btn-sidebar')?.setAttribute('aria-expanded', 'false');
  // Sessions power the Security tab. Fetch them only when that tab is opened and
  // only once, so opening the menu stays instant.
  if ((tab || pop.dataset.tab) === 'security' && sessionsCache === null && !sessionsError) loadSessions();
  document.addEventListener('keydown', onSettingsMenuKeydown);
}

function closeSettingsMenu() {
  const pop = $('#settings-pop');
  if (!pop || pop.hidden) return;
  pop.hidden = true;
  settingsMenuOpen = false;
  $('#btn-settings-menu')?.setAttribute('aria-expanded', 'false');
  document.removeEventListener('keydown', onSettingsMenuKeydown);
}

function toggleSettingsMenu() {
  if (settingsMenuOpen) closeSettingsMenu();
  else openSettingsMenu();
}

function onSettingsMenuKeydown(event) {
  if (event.key !== 'Escape') return;
  closeSettingsMenu();
  $('#btn-settings-menu')?.focus?.();
}

/* Close on a click anywhere outside the panel or its trigger. Bound once at boot
   rather than per-open, so repeated opening cannot stack listeners. */
function bindSettingsMenuDismiss() {
  // Capture phase, and only when the menu is open. The main delegated handler runs
  // in the bubble phase and re-renders the panel; by the time a bubble-phase
  // listener looked at event.target, that node had already been detached by the
  // re-render, so contains() said "outside" and the menu slammed shut on the very
  // click that opened it.
  document.addEventListener('click', (event) => {
    if (!settingsMenuOpen) return;
    const pop = $('#settings-pop');
    const trigger = $('#btn-settings-menu');
    if (pop?.contains(event.target) || trigger?.contains(event.target)) return;
    closeSettingsMenu();
  }, true);
}

async function loadSessions(showToast = false) {
  try {
    const result = await data.loadSessions();
    sessionsCache = result.sessions || [];
    sessionsError = null;
    if (showToast) toastSuccess('Sessions refreshed.');
  } catch (err) {
    sessionsError = err.message;
  }
  if (!healthCache) {
    try { healthCache = await data.loadHealth(); } catch { healthCache = null; }
  }
  if (currentView === 'account') {
    views.renderAccount($('#account-content'), { sessions: sessionsCache, sessionsError, health: healthCache });
    bindViewSpecificHandlers();
  }
  // The popover shows the same session list; keep it honest while it is open.
  if (settingsMenuOpen) renderSettingsMenu();
}

async function revokeSession(sessionId) {
  try {
    const result = await data.revokeSession(sessionId);
    if (result.signedOutHere) {
      toastSuccess('Signed out from this device.');
      geo.stopWatch();
      realtime.disconnect();
      setState({ me: null, familyState: null });
      showAuth();
      return;
    }
    sessionsCache = null;
    await loadSessions();
    toastSuccess(result.message || 'Device signed out.');
  } catch (err) {
    data.handleActionError(err, 'Could not sign out that device.');
  }
}

async function revokeOtherSessions() {
  const ok = await confirmModal({
    title: 'Sign out all other devices?',
    message: 'Every other browser and phone session will be invalidated immediately. This device stays signed in.',
    confirmLabel: 'Sign out others', tone: 'danger', iconName: 'log-out',
  });
  if (!ok) return;
  try {
    const result = await data.revokeOtherSessions();
    sessionsCache = null;
    await loadSessions();
    toastSuccess(result.message || 'Other devices signed out.');
  } catch (err) {
    data.handleActionError(err);
  }
}

async function clearLocal() {
  const ok = await confirmModal({
    title: 'Clear local session?',
    message: 'Removes the session cookie from this browser and deletes the server session. You will need to sign in again.',
    confirmLabel: 'Clear session', tone: 'danger', iconName: 'trash',
  });
  if (!ok) return;
  geo.stopWatch();
  realtime.disconnect();
  await data.clearLocalSession();
  setState({ me: null, familyState: null });
  showAuth();
  toastSuccess('Local session cleared.');
}

function openEditProfileModal() {
  const user = state.me?.user;
  openModal({
    title: 'Edit profile',
    iconName: 'user',
    iconTone: 'blue',
    body: `<form id="profile-form" novalidate>
      <div class="field">
        <label for="profile-name">Full name</label>
        <div class="input-wrap">${icon('user')}<input class="input" id="profile-name" value="${esc(user?.name || '')}" maxlength="80" data-autofocus required /></div>
        <p class="field-error" id="profile-name-error">${icon('alert-circle')}<span></span></p>
      </div>
      <div class="field">
        <label for="profile-phone">Phone number <span class="label-hint">account ID — cannot change</span></label>
        <div class="input-wrap">${icon('phone')}<input class="input" id="profile-phone" value="${esc(user?.phone || '')}" disabled /></div>
      </div>
    </form>`,
    actions: [
      { label: 'Cancel', value: 'cancel', variant: 'btn-ghost' },
      { label: 'Save changes', value: 'save', variant: 'btn-primary', icon: 'check', id: 'save-profile' },
    ],
    onAction: async (value) => {
      if (value !== 'save') return true;
      const name = $('#profile-name').value.trim();
      if (name.length < 2) { setFieldError('profile-name', 'Enter your full name.'); return false; }
      const btn = $('#save-profile');
      setButtonLoading(btn, true);
      try {
        await data.updateProfile(name);
        const me = await data.loadMe();
        await reloadState();
        renderChrome();
        if (currentView === 'account') renderCurrentView();
        toastSuccess('Profile updated.');
        return true;
      } catch (err) {
        setButtonLoading(btn, false);
        toastError(err.message);
        return false;
      }
    },
  });
}

async function onChangePassword(event) {
  event.preventDefault();
  const form = event.target;
  clearFieldErrors(form);
  const currentPassword = $('#pw-current').value;
  const newPassword = $('#pw-new').value;
  const confirmPassword = $('#pw-confirm').value;
  let bad = false;
  if (!currentPassword) { setFieldError('pw-current', 'Enter your current password.'); bad = true; }
  const pwErr = clientPasswordError(newPassword);
  if (pwErr) { setFieldError('pw-new', pwErr); bad = true; }
  if (newPassword !== confirmPassword) { setFieldError('pw-confirm', 'Passwords do not match.'); bad = true; }
  if (bad) return;
  const btn = $('#pw-submit');
  setButtonLoading(btn, true);
  try {
    const result = await data.changePassword({ currentPassword, newPassword, confirmPassword });
    form.reset();
    sessionsCache = null;
    await loadSessions();
    toastSuccess(result.message || 'Password updated.');
  } catch (err) {
    const fields = err.fieldErrors;
    if (fields?.currentPassword) setFieldError('pw-current', fields.currentPassword);
    if (fields?.newPassword) setFieldError('pw-new', fields.newPassword);
    toastError(err.message);
  } finally {
    setButtonLoading(btn, false);
  }
}

/* =================================================================== misc */
function openInstallModal() {
  if (state.installPrompt) {
    openModal({
      title: 'Install FamilyCircle',
      iconName: 'download',
      iconTone: 'blue',
      body: `<p class="small" style="color:var(--text-2)">Install FamilyCircle as an app for a full-screen experience, faster launches and home-screen access.</p>
        <div class="security-list" style="margin-top:12px">
          <div class="security-item">${icon('check-circle')}<span>Works offline for the shell <small>Your last synced family data stays visible</small></span></div>
          <div class="security-item">${icon('check-circle')}<span>No app store needed <small>Installs directly from this browser</small></span></div>
        </div>`,
      actions: [
        { label: 'Not now', value: 'cancel', variant: 'btn-ghost' },
        { label: 'Install now', value: 'install', variant: 'btn-primary', icon: 'download' },
      ],
      onAction: async (value) => {
        if (value !== 'install') return true;
        const outcome = await installPWA();
        if (outcome === 'accepted') toastSuccess('FamilyCircle installed.');
        return true;
      },
    });
    return;
  }
  const standalone = (typeof window.matchMedia === 'function'
    ? window.matchMedia('(display-mode: standalone)').matches
    : false) || window.navigator.standalone;
  openModal({
    title: standalone ? 'FamilyCircle is installed' : 'Install FamilyCircle',
    iconName: 'download',
    iconTone: 'blue',
    body: standalone
      ? `<div class="alert alert-success">${icon('check-circle')}<div>You are running the installed app. Everything is up to date.</div></div>`
      : `<div class="stack-sm">
          <p class="small" style="color:var(--text-2)">Your browser did not offer an automatic install prompt. You can still install FamilyCircle manually:</p>
          <div class="security-list">
            <div class="security-item">${icon('monitor')}<span>Chrome / Edge (desktop) <small>Open the ⋮ menu → Apps → Install this site as an app.</small></span></div>
            <div class="security-item">${icon('smartphone')}<span>Android Chrome <small>⋮ menu → Add to Home screen → Install.</small></span></div>
            <div class="security-item">${icon('compass')}<span>iPhone Safari <small>Share button → Add to Home Screen.</small></span></div>
          </div>
          <div class="alert alert-info">${icon('info')}<div>Automatic install needs HTTPS and a valid web app manifest — both are included in this build.</div></div>
        </div>`,
    actions: [{ label: 'Got it', value: 'ok', variant: 'btn-primary' }],
  });
}

function openSecurityModal() {
  openModal({
    title: 'Security details',
    iconName: 'shield-check',
    iconTone: 'green',
    wide: true,
    body: `<div class="stack-sm">
      <div class="security-list">
        <div class="security-item">${icon('lock')}<span>Password hashing <small>scrypt N=32768, per-user 16-byte salt, 64-byte digest. Optional Argon2id verification and PBKDF2-SHA512 supported.</small></span></div>
        <div class="security-item">${icon('key')}<span>Session tokens <small>32 random bytes, stored server-side only as HMAC-SHA256 hashes. Cookie is HttpOnly, SameSite, Secure in production.</small></span></div>
        <div class="security-item">${icon('shield')}<span>CSRF <small>Double-submit token bound to the session, required on every state-changing request.</small></span></div>
        <div class="security-item">${icon('database')}<span>Location encryption <small>Latitude/longitude are AES-256-GCM encrypted before storage; only decrypted for authorized viewers.</small></span></div>
        <div class="security-item">${icon('users')}<span>Authorization <small>Every request re-checks the logged-in account and family membership. A room code alone is never enough.</small></span></div>
        <div class="security-item">${icon('wifi')}<span>Realtime <small>WebSocket upgrades require the session cookie and a trusted origin; per-viewer filtering runs on every broadcast.</small></span></div>
        <div class="security-item">${icon('clock')}<span>Sessions <small>Sliding 7-day expiry with a 30-day hard limit, revoked instantly on logout or password change.</small></span></div>
        <div class="security-item">${icon('shield-check')}<span>Privacy defaults <small>Host location hidden from members by default. Pending and revoked members never receive coordinates.</small></span></div>
      </div>
      <div class="alert alert-info">${icon('info')}<div>Browser location sharing stops when the tab is closed or the OS suspends it. Guaranteed background tracking requires the planned native app shell.</div></div>
    </div>`,
    actions: [{ label: 'Close', value: 'close', variant: 'btn-primary' }],
  });
}

function toggleFullscreen() {
  const card = document.getElementById('map-card');
  if (!card) return;
  if (!document.fullscreenElement) {
    card.requestFullscreen?.().then(() => setTimeout(() => maps.updateMapData(), 250)).catch(() => toastWarn('Fullscreen was blocked by the browser.'));
  } else {
    document.exitFullscreen?.();
  }
}

async function checkUpdates(el) {
  setButtonLoading(el, true);
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) {
      await reg.update();
      toastSuccess('Checked for updates. Reload if a new version is announced.');
    } else {
      toastWarn('Service worker is not active yet. Reload the page once.');
    }
  } catch (err) {
    toastWarn('Could not check for updates.');
  } finally {
    setButtonLoading(el, false);
  }
}

/* ============================================================== realtime UI */
let realtimeHandlersBound = false;
function installRealtimeHandlers() {
  if (realtimeHandlersBound) return;
  realtimeHandlersBound = true;

  realtime.onRealtime('status', () => {
    updateConnectionUI();
    if (currentView === 'overview') renderCurrentView();
    if (currentView === 'safety') renderCurrentView();
  });

  realtime.onRealtime('location', ({ memberId, location, member }) => {
    maps.updateMapData();
    views.updateLiveBits();
    if (currentView === 'members' || currentView === 'map') {
      // update the inline location line without re-rendering the whole view
      const el = document.querySelector(`[data-member-loc="${CSS.escape(memberId)}"]`);
      if (el) {
        const addr = state.addresses.get(memberId)?.data;
        const nameEl = el.querySelector('.loc-name');
        const timeEl = el.querySelector('.loc-time');
        if (nameEl) nameEl.innerHTML = `${icon('map-pin')} ${esc(addr?.shortLabel || `${formatCoord(location.latitude, 'lat')}, ${formatCoord(location.longitude, 'lng')}`)}`;
        if (timeEl) timeEl.innerHTML = `${esc(formatAccuracy(location.accuracy))} · updated <span data-live-ts="${esc(location.updatedAt)}">${esc(relativeTime(location.updatedAt))}</span>`;
      }
    }
    // reverse-geocode new positions (cached per member, throttled upstream)
    const existing = state.addresses.get(memberId);
    const key = `${location.latitude.toFixed(4)},${location.longitude.toFixed(4)}`;
    if (!existing || existing.key !== key) {
      data.reverseGeocode(memberId, location.latitude, location.longitude).then(() => {
        if (currentView === 'overview' || currentView === 'map') renderCurrentView();
      });
    }
  });

  realtime.onRealtime('presence', () => {
    if (currentView === 'members' || currentView === 'overview') renderCurrentView();
  });

  realtime.onRealtime('alert', (alert) => {
    if (!alert) return;
    toast(`${alert.memberName} triggered an SOS${alert.message ? `: ${alert.message}` : ''}`, { type: 'warn', title: 'Emergency alert', duration: 9000 });
    const count = $('#alert-count');
    if (count) { count.hidden = false; count.textContent = String(state.alerts.length); }
    renderCurrentView();
  });

  realtime.onRealtime('revoked', () => {
    geo.pauseSharing();
    renderChrome();
    renderCurrentView();
  });
}

/* ==================================================================== tick */
function startTick() {
  stopTick();
  tickTimer = setInterval(() => {
    views.updateLiveBits();
    if (!document.hidden && (currentView === 'overview') && state.familyState?.pauseTick !== true) {
      // live-update only the small time strings to avoid nuking the map DOM
      const greet = $('#greeting-sub');
      if (greet) greet.textContent = views.greetingSubtitle();
    }
    // refresh locations periodically as a fallback when the socket is down
    if (state.wsStatus !== 'online' && navigator.onLine && state.me) {
      data.fetchLocations();
    }
  }, 15000);
}

function stopTick() {
  clearInterval(tickTimer);
  tickTimer = null;
}

/* ==================================================================== boot */
function hydrateFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const view = params.get('view');
  if (view && ['overview', 'map', 'members', 'safety', 'permissions', 'account'].includes(view)) {
    currentView = view;
    switchView(view, { force: true });
  }
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (!window.isSecureContext) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).then((reg) => {
      reg.addEventListener('updatefound', () => {
        const worker = reg.installing;
        worker?.addEventListener('statechange', () => {
          if (worker.state === 'installed' && navigator.serviceWorker.controller) {
            toast('A new version is ready. Reload to update.', { type: 'info', title: 'Update available', duration: 8000 });
          }
        });
      });
    }).catch((err) => console.warn('[sw] registration failed', err.message));
  });
}

/* ------------------------------------------------------------- lifecycle */
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.me) {
    data.fetchLocations();
    maps.updateMapData();
    if (state.sharing && state.geo.watching && state.geo.status === 'paused') {
      geo.beginSharing();
    }
  }
});

window.addEventListener('beforeunload', () => {
  // Browsers stop geolocation automatically; we only tear down the socket.
  realtime.disconnect();
});

// re-render every minute so relative timestamps stay honest even on tabs without sockets
setInterval(() => views.updateLiveBits(), 30000);

boot().catch((err) => {
  console.error('[app] fatal', err);
  showBootError(err.message || 'Unexpected error while starting FamilyCircle.');
});
