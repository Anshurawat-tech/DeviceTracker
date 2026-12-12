/** FamilyCircle frontend controller: boot, auth, routing, actions, realtime wiring. */
import { icon } from './icons.js';
import {
  state, setState, myMember, memberById, activeFamily, visibleMembers,
} from './store.js';
import {
  esc, toast, toastSuccess, toastError, toastWarn, openModal, closeModal, confirmModal, copyText,
  clientPhoneError, clientPasswordError, passwordStrength, strengthLabel, setFieldError, clearFieldErrors,
  setButtonLoading, relativeTime, fullDate, formatCoord, formatAccuracy, avatar, statusBadge,
  initials, toneFor, describeHiddenReason, debounce,
} from './ui.js';
import * as data from './data.js';
import * as geo from './geo.js';
import * as realtime from './realtime.js';
import * as maps from './maps.js';
import { bindDrawer, closeDrawer, toggleDrawer } from './drawer.js';
import {
  showRoute, clearRoute, routePanelHtml, activeRoute,
} from './route-ui.js';
import * as views from './views.js';
import { installPWA } from './install.js';
import { initTheme, setTheme, currentTheme, THEME_META, DAY_THEME, NIGHT_THEME } from './theme.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

let currentView = 'overview';
let geoUnsub = null;
let tickTimer = null;
let contactsCache = null;
/**
 * What the server says about SMS, from the trusted-contacts payload.
 *
 * The safety screen used to assert "no SMS is sent" unconditionally. That was
 * true when nothing could send one; now it is only true when the server has no
 * provider, so the copy has to come from the server.
 */
let smsCache = null;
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
  syncThemeLabels();
  // A theme changed in another tab arrives as a storage event; theme.js applies
  // it, and this keeps the labels *and* any visible switch from going stale.
  // The switches matter more than the labels: a switch showing the wrong end
  // is a control that lies, and flipping it would then apply the theme that was
  // already on.
  window.addEventListener('fc:themechange', syncThemeControls);
  bindGlobalActions();
  bindAuthTabs();
  bindAuthForms();
  registerServiceWorker();
  teardownHomeNav = initHomeNavHighlight();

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
  if (!teardownHomeNav) teardownHomeNav = initHomeNavHighlight();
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
  // showAuth() no longer focuses, so the tab switch is the only thing that
  // does — and it must not depend on which screen was on before.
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
  // Deliberately NOT focusing here. Which tab is showing is decided by the
  // caller, and showAuth() cannot know it: goToAuth() switches the tab on the
  // line after this returns. Focusing the login field from here meant every
  // entry to the auth screen -- including "Open your own circle" -- queued a
  // rAF aimed at an input that the very next call was about to hide. Two rAFs
  // then raced, the login one had been queued first, and the visible result was
  // a cursor sitting in an invisible field. switchAuthTab() already focuses the
  // right first input for the tab it selects, so this is the single owner.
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
  // Leaving the map takes the trail with it: a path that stays drawn while the
  // user reads the Members list is one that no longer has a legend, a name or an
  // obvious way to dismiss it.
  if (name !== 'map' && state.trailMemberId) {
    state.trailMemberId = null;
    maps.clearDrawnTrail();
    syncTrailPanel();
  }
  currentView = name;
  state.view = name;

  $$('.view').forEach((el) => { el.hidden = el.id !== `view-${name}`; });
  $$('.nav-item').forEach((el) => el.classList.toggle('active', el.dataset.nav === name));
  $$('.bottom-nav button').forEach((el) => el.classList.toggle('active', el.dataset.nav === name));
  // Arriving at a destination must also release the scroll lock and the scrim,
  // not just slide the panel out of view.
  closeDrawer(document);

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
      views.renderSafety($('#safety-content'), { contacts: contactsCache, contactsError, sms: smsCache });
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
/**
 * Mark the section currently on screen in the marketing nav.
 *
 * The nav is six anchors, and without this a click gives no lasting feedback:
 * the page scrolls, and the link you pressed looks exactly like the others once
 * you arrive. IntersectionObserver with a band near the top of the viewport is
 * the cheap way to do it — a scroll listener recalculating every section's
 * offset on each frame was what the nav did not need on a page that is already
 * animating.
 *
 * Only runs on the marketing page; the dashboard has no anchors to track.
 */
function initHomeNavHighlight() {
  const links = [...document.querySelectorAll('.home-nav a[href^="#"]')];
  if (!links.length || typeof window.IntersectionObserver !== 'function') return () => {};

  const targets = links
    .map((link) => {
      const id = link.getAttribute('href').slice(1);
      const section = document.getElementById(id);
      return section ? { link, section } : null;
    })
    .filter(Boolean);
  if (!targets.length) return () => {};

  const setCurrent = (active) => {
    for (const { link, section } of targets) {
      link.dataset.current = String(section === active);
    }
  };

  // rootMargin keeps the "current" band in the upper third, which is where a
  // reader's eye is; the sticky bar covers the very top, so the band starts
  // just under it.
  const observer = new IntersectionObserver((entries) => {
    const visible = entries.filter((e) => e.isIntersecting);
    if (visible.length) {
      // Topmost visible section wins when two are on screen at once.
      visible.sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
      setCurrent(visible[0].target);
      return;
    }
    // Nothing in the band: if we are above the first section, clear the mark.
    if (window.scrollY < targets[0].section.offsetTop - window.innerHeight * 0.5) {
      setCurrent(null);
    }
  }, { rootMargin: '-72px 0px -55% 0px', threshold: 0 });

  for (const { section } of targets) observer.observe(section);
  return () => observer.disconnect();
}

let teardownHomeNav = null;

function bindGlobalActions() {
  document.addEventListener('click', async (event) => {
    const navEl = event.target.closest('[data-nav]');
    if (navEl && !navEl.disabled) {
      event.preventDefault();
      // Opening Settings is a fresh visit, so it starts on the first tab rather
      // than wherever the user happened to leave it last time.
      if (navEl.dataset.nav === 'account') views.resetAccountTab();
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

  // The drawer owns its own state (see drawer.js). Binding it here means the
  // header button, the delegated action, the scrim, Esc and the swipe all agree
  // instead of each keeping its own copy of "is it open".
  bindDrawer(document, window, {
    isMobile: () => window.matchMedia('(max-width: 1023px)').matches,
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

/**
 * Keep every "current theme" label on the page honest.
 *
 * The topbar trigger, the auth-screen trigger and the Settings > Appearance row
 * all show the theme's name, and any of them can be on screen when it changes.
 * There is deliberately no single id to update: the same row is rendered in
 * more than one place, so this walks the marker attribute instead.
 */
function syncThemeLabels() {
  const label = THEME_META[currentTheme()]?.label ?? '';
  $$('[data-theme-badge]').forEach((el) => { el.textContent = label; });
}

/** Is the light theme on? One place, because three controls ask. */
function isDay() {
  return currentTheme() === DAY_THEME;
}

/** Every control that echoes the current theme, in one pass. */
function syncThemeControls() {
  const day = isDay();
  syncThemeLabels();
  // Switches in the Settings row and the sheet.
  $$('[data-action="toggle-daylight"]').forEach((el) => {
    // Duck-typed, not `instanceof HTMLInputElement`: that name is a property of
    // a particular global object, and a module evaluated in another realm (a
    // harness, an iframe, a wrapper) throws ReferenceError on it — taking the
    // rest of this function, including the icon swap below, down with it.
    if (el.type !== 'checkbox') return;
    el.checked = day;
    el.setAttribute('aria-checked', String(day));
  });
  // The header buttons: the label names the mode that is on, the icon offers
  // the mode you would get.
  //
  //   in Midnight  ->  moon  +  "Midnight"
  //   in Daylight  ->  sun   +  "Daylight"
  //
  // Both halves say the same thing, which is the only pairing that does not
  // make the button a riddle. (It was inverted once: a sun still showing while
  // in Daylight, which reads as "you are in daylight" — technically true, and
  // useless as a control.)
  $$('.theme-menu-trigger').forEach((btn) => {
    const use = btn.querySelector('use');
    if (use) use.setAttribute('href', day ? '#i-sun' : '#i-moon');
  });
}

/**
 * Put a theme on and bring every view that echoes it back in line.
 *
 * The switch lives in the header, in Settings and in a sheet, and only one of
 * them is the one that was clicked. Redrawing the page underneath each of them
 * is what keeps a stale `checked` from lying about which theme is live.
 */
function applyThemeChoice(name) {
  const applied = setTheme(name);
  const day = applied === DAY_THEME;
  // Any switch on screen can be the one that was *not* clicked.
  syncThemeControls();
  // The sheet is outside the page render, so redraw it or its icon, heading and
  // caption keep describing the theme that was on a moment ago.
  const sheet = document.querySelector('[data-sheet]');
  if (sheet) views.renderThemeSheet(sheet, { focus: true });
  // Settings shows the mode name in a row that is part of the page render.
  if (currentView === 'account') {
    views.renderAccount($('#account-content'), {
      sessions: sessionsCache, sessionsError, health: healthCache, tab: views.currentAccountTab(),
    });
  }
  toast(`${THEME_META[applied].label} ${day ? 'on — good morning' : 'on'}`, { type: 'info', duration: 1800 });
  return applied;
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
      case 'toggle-daylight': {
        // The control is a switch, so its own checked state is the instruction
        // rather than a signal to invert whatever is current. Reading the theme
        // and flipping it would desync the two the moment they disagreed — a
        // redrawn sheet with a stale `checked` would then flip the wrong way.
        // Same reasoning as syncThemeControls: read the control, do not trust
        // the global constructor's name to exist in this realm.
        const wantsDay = el.type === 'checkbox' ? el.checked : !isDay();
        return applyThemeChoice(wantsDay ? DAY_THEME : NIGHT_THEME);
      }
      case 'set-theme': {
        // Kept for the header button, which says which theme is on rather than
        // showing a switch. Anything that names a theme still works.
        const name = el.dataset.themeName;
        if (!name || name === currentTheme()) return undefined;
        return applyThemeChoice(name);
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
      case 'open-create': return openCreateFamilyModal();
      case 'open-join': return openJoinFamilyModal();
      case 'open-install': return openInstallModal();
      case 'open-security': return openSecurityModal();
      case 'open-alerts': return openAlertsModal();
      case 'approve-member': return await approveMember(el.dataset.member);
      case 'revoke-member': return await revokeMember(el.dataset.member);
      case 'remove-member': return await removeMember(el.dataset.member);
      case 'edit-permissions': return openMemberPermissionsModal(el.dataset.member);
      case 'member-details': return openMemberDetails(el.dataset.member);
      case 'focus-member': return focusMember(el.dataset.member);
      case 'show-route': return await routeToMember(el.dataset.member);
      case 'toggle-trail': return await toggleMemberTrail(el.dataset.member);
      case 'clear-route': return clearActiveRoute();
      case 'sos': return openSosModal();
      case 'resolve-alert': return await resolveAlert(el.dataset.alert);
      case 'add-contact': return openAddContactModal();
      case 'delete-contact': return await removeContact(el.dataset.contact);
      case 'edit-profile': return openEditProfileModal();
      case 'refresh-sessions': return loadSessions(true);
      /* The settings rows open thin sheets. Each one is a single job, so the
         settings screen itself stays a list rather than a wall of forms. */
      case 'open-theme-picker': return views.openSheet(views.renderThemeSheet);
      case 'open-password': return views.openSheet(views.renderPasswordSheet);
      case 'open-devices': {
        devicesSheetOpen = true;
        const opened = views.openSheet((root) => {
          views.renderDevicesSheet(root, { sessions: sessionsCache, sessionsError });
        }, { onClose: () => { devicesSheetOpen = false; } });
        if (sessionsCache === null && !sessionsError) loadSessions();
        return opened;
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
        // The header button and the page list both mean "go to Settings".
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
        toggleDrawer(document);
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
  contactsCache = null; sessionsCache = null; healthCache = null; smsCache = null;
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

/**
 * Render the active route into the panel host on the map card.
 *
 * Kept as a function because three things call it: the Directions action, the
 * Clear button, and a map mode switch (a route drawn on Leaflet does not exist
 * on MapLibre until it is re-drawn).
 */
function syncRoutePanel() {
  const host = document.getElementById('route-panel-host');
  if (!host) return;
  const route = activeRoute();
  host.innerHTML = route ? routePanelHtml(route) : '';
  host.hidden = !route;
}

/** Ask for a route to a member and show it on the map. */
async function routeToMember(memberId) {
  // Routing happens on the map, so get there first — a route summary on the
  // Dashboard would describe a line the user cannot see.
  if (currentView !== 'map') {
    switchView('map');
    await new Promise((r) => setTimeout(r, 420));
  }
  const route = await showRoute(memberId, {
    onDraw: (r) => { maps.drawRoute(r); syncRoutePanel(); },
    onClear: () => { maps.clearDrawnRoute(); syncRoutePanel(); },
  });
  if (route) syncRoutePanel();
  return route;
}

function clearActiveRoute() {
  clearRoute({ onClear: () => { maps.clearDrawnRoute(); syncRoutePanel(); } });
}

/**
 * Show or hide a member's last 24 hours.
 *
 * Toggling rather than always-on, for two reasons. A trail is a lot of ink on a
 * map that is mostly read at a glance, and a trail is the most sensitive thing
 * this app draws — it is not just where someone is, it is everywhere they went.
 * The server decides whether a viewer may see it; this only controls display.
 *
 * The trail is cleared before refetching so that switching between members can
 * never leave one person's path visible next to another person's pin.
 */
async function toggleMemberTrail(memberId) {
  if (state.trailMemberId === memberId) {
    state.trailMemberId = null;
    maps.clearDrawnTrail();
    syncTrailPanel();
    return;
  }
  if (currentView !== 'map') {
    switchView('map');
    await new Promise((r) => setTimeout(r, 420));
  }
  maps.clearDrawnTrail();
  state.trailMemberId = memberId;
  syncTrailPanel();
  let trail;
  try {
    trail = await data.loadHistory(memberId);
  } catch (err) {
    state.trailMemberId = null;
    maps.clearDrawnTrail();
    syncTrailPanel();
    toastError(err?.message || 'Could not load that journey.');
    return;
  }
  if (state.trailMemberId !== memberId) return; // user switched or closed it
  const points = trail?.points || [];
  if (!points.length) {
    state.trailMemberId = null;
    syncTrailPanel();
    toastWarn(trail?.reason === 'sharing_off'
      ? 'That member is not sharing their location, so there is no journey to show.'
      : 'No movement recorded for that member in the last 24 hours.');
    return;
  }
  maps.drawTrail(trail);
  syncTrailPanel(trail);
}

function syncTrailPanel(trail) {
  const el = $('#trail-panel');
  if (!el) return;
  if (!state.trailMemberId) {
    el.hidden = true;
    el.innerHTML = '';
    $$('[data-action="toggle-trail"]').forEach((b) => b.classList.remove('active'));
    return;
  }
  const member = memberById(state.trailMemberId);
  const name = member?.name || 'Member';
  const points = trail?.points || [];
  const bits = [];
  if (points.length) {
    bits.push(`${points.length} point${points.length === 1 ? '' : 's'}`);
    if (trail.summary?.distanceMeters) {
      const km = trail.summary.distanceMeters / 1000;
      bits.push(`${km < 10 ? km.toFixed(1) : Math.round(km)}&nbsp;km travelled`);
    }
    if (trail.truncated) bits.push('newest only');
  } else {
    bits.push('loading…');
  }
  el.hidden = false;
  el.innerHTML = `<div class="trail-head">
      <span class="trail-dot" aria-hidden="true"></span>
      <strong>${esc(name)}</strong>
      <span class="muted">last 24 hours</span>
      <button class="btn btn-sm btn-ghost trail-close" type="button" data-action="toggle-trail" data-member="${esc(state.trailMemberId)}" aria-label="Hide the journey">${icon('x')}</button>
    </div>
    <div class="trail-meta">${bits.join(' · ')}</div>`;
  $$('[data-action="toggle-trail"]').forEach((b) => {
    b.classList.toggle('active', b.dataset.member === state.trailMemberId);
  });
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
      <div class="alert alert-warn" style="text-align:left">${icon('alert-triangle')}<div>${smsCache?.configured
        ? 'Your family is alerted in the app, and approved members plus your trusted contacts get a text message.'
        : 'Your family is alerted in the app. No text message is sent because the server has no SMS provider configured.'}</div></div>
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
    smsCache = {
      configured: Boolean(result.notificationsConfigured),
      message: result.notificationsMessage || null,
    };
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
/* The devices row lives on the settings screen but its list lives in a sheet, so
   this flag lets loadSessions() refresh the sheet the user is looking at. */
let devicesSheetOpen = false;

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
  // The devices sheet shows the same list; keep it honest while it is open.
  if (devicesSheetOpen) {
    const panel = document.querySelector('[data-sheet]');
    if (panel) views.renderDevicesSheet(panel, { sessions: sessionsCache, sessionsError });
    else devicesSheetOpen = false;
  }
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
    subtitle: 'How your account and location data are protected.',
    body: `<div class="stack-sm">
      <div class="security-list">
        <div class="security-item">${icon('lock')}<span>Your password <small>Hashed with a memory-hard algorithm and a per-user salt — never stored in readable form.</small></span></div>
        <div class="security-item">${icon('key')}<span>Your sign-in <small>Kept in a secure cookie that page scripts cannot read. Revoked the moment you sign out.</small></span></div>
        <div class="security-item">${icon('database')}<span>Your location <small>Encrypted before it is saved, and only decrypted for the people your host approved.</small></span></div>
        <div class="security-item">${icon('users')}<span>Who can see it <small>Every request re-checks your membership. An invite code alone is never enough.</small></span></div>
      </div>
      <div class="alert alert-info">${icon('info')}<div>Location sharing stops when the tab is closed. Background tracking would need a native app.</div></div>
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
  // A fix that only lands on the user's *second* visit reads as a fix that did
  // not work, and that has already cost this project a round: the old worker
  // keeps serving cache-first assets, so the deployment is live while the page
  // is not. sw.js has called skipWaiting() on install for a while, but nothing
  // reloaded the tab once the new worker took over, so the first page still ran
  // the old scripts. Reloading on `controllerchange` closes that gap: one visit
  // gets the new build, not two.
  //
  // The reload is suppressed on the very first install, where there is no
  // controller being replaced and the page is already running the new assets.
  let reloading = false;
  const hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    reloading = true;
    window.location.reload();
  });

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

    // Ask for a fresh sw.js on every load rather than letting the old one sit
    // until the browser's 24-hour check. The navigation is already network-first
    // (see sw.js), so a stale shell should not survive a reload.
    navigator.serviceWorker.ready.then((reg) => reg.update()).catch(() => {});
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
