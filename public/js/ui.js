/** UI primitives: escaping, formatting, toasts, modals, clipboard, validation. */
import { icon } from './icons.js';

/* --------------------------------------------------------------- escaping */
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

/* -------------------------------------------------------------- formatting */
export function relativeTime(input) {
  if (!input) return 'never';
  const then = new Date(input).getTime();
  if (Number.isNaN(then)) return 'unknown';
  const diff = Math.max(0, Date.now() - then);
  const sec = Math.round(diff / 1000);
  if (sec < 10) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} min ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr} hr${hr === 1 ? '' : 's'} ago`;
  const days = Math.round(hr / 24);
  if (days < 7) return `${days} day${days === 1 ? '' : 's'} ago`;
  return new Date(input).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

export function clockTime(input) {
  if (!input) return '—';
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function fullDate(input) {
  if (!input) return '—';
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function formatCoord(value, axis) {
  if (typeof value !== 'number' || Number.isNaN(value)) return '—';
  const hemi = axis === 'lat' ? (value >= 0 ? 'N' : 'S') : (value >= 0 ? 'E' : 'W');
  return `${Math.abs(value).toFixed(5)}° ${hemi}`;
}

export function formatAccuracy(accuracy) {
  if (accuracy === null || accuracy === undefined || Number.isNaN(Number(accuracy))) return 'unknown';
  const n = Number(accuracy);
  if (n < 1000) return `±${Math.round(n)} m`;
  return `±${(n / 1000).toFixed(1)} km`;
}

/**
 * Distance in the unit a person would say out loud.
 *
 * Metres below a kilometre, because "0.4 km" is not how anyone describes the
 * walk to the next building; one decimal above it, because a route summary is
 * read at a glance and "1.7 km" beats "1743 m".
 */
export function formatDistance(metres) {
  // `null` must be missing, not zero: Number(null) is 0, so a route whose
  // distance failed to load would render as a confident "0 m".
  if (metres === null || metres === undefined) return '—';
  const n = Number(metres);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1000) return `${Math.round(n)} m`;
  return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)} km`;
}

/**
 * Duration, rounded the way a journey is actually described.
 *
 * Under an hour it is whole minutes; over an hour it splits, because "1 h 40"
 * with no unit on the second number reads as one hundred and forty.
 */
export function formatDuration(seconds) {
  if (seconds === null || seconds === undefined) return '—';
  const n = Number(seconds);
  if (!Number.isFinite(n) || n < 0) return '—';
  const mins = Math.round(n / 60);
  if (mins < 1) return 'under a minute';
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const rest = mins % 60;
  return rest ? `${h} h ${rest} min` : `${h} h`;
}

export function formatAge(seconds) {
  if (seconds === null || seconds === undefined) return 'unknown';
  if (seconds < 10) return 'live now';
  if (seconds < 60) return `${Math.round(seconds)}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  return `${Math.round(seconds / 3600)} hrs ago`;
}

export function firstName(name) {
  return String(name || '').trim().split(/\s+/)[0] || 'there';
}

export function initials(name) {
  return String(name || '?')
    .trim().split(/\s+/).slice(0, 2)
    .map((p) => p[0]?.toUpperCase() || '')
    .join('') || '?';
}

export function toneFor(seed) {
  const s = String(seed || '');
  let hash = 0;
  for (let i = 0; i < s.length; i += 1) hash = (hash * 31 + s.charCodeAt(i)) | 0;
  return (Math.abs(hash) % 6) + 1;
}

export function avatar(member, size = '') {
  const name = member?.name || member?.displayName || '?';
  return `<span class="avatar ${size}" data-tone="${toneFor(member?.id || name)}" aria-hidden="true">${esc(initials(name))}</span>`;
}

export function greetingFor(date = new Date()) {
  const h = date.getHours();
  if (h < 5) return 'Still up';
  if (h < 12) return 'Good morning';
  if (h < 17) return 'Good afternoon';
  if (h < 21) return 'Good evening';
  return 'Good night';
}

export function describeHiddenReason(reason) {
  switch (reason) {
    case 'host_private': return 'Host location is private';
    case 'sharing_off': return 'Location sharing is off';
    case 'family_hidden': return 'Family visibility is off';
    case 'no_permission': return 'No permission to view';
    case 'not_approved': return 'Not approved yet';
    case 'target_not_approved': return 'Member not approved';
    default: return 'Location hidden';
  }
}

/* ------------------------------------------------------------------ toasts */
const toastRegion = () => document.getElementById('toast-region');
const toastTitles = { success: 'Done', error: 'Something went wrong', warn: 'Heads up', info: 'Notice' };
const toastIcons = { success: 'check-circle', error: 'alert-circle', warn: 'alert-triangle', info: 'info' };

export function toast(message, { type = 'info', title, duration = 4600 } = {}) {
  const region = toastRegion();
  if (!region) return;
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.setAttribute('role', type === 'error' ? 'alert' : 'status');
  el.innerHTML = `
    ${icon(toastIcons[type] || 'info')}
    <div class="toast-body">
      <strong>${esc(title || toastTitles[type] || 'Notice')}</strong>
      <span>${esc(message)}</span>
    </div>
    <button class="toast-close" type="button" aria-label="Dismiss">${icon('x')}</button>`;
  region.appendChild(el);
  const remove = () => {
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 220);
  };
  el.querySelector('.toast-close').addEventListener('click', remove);
  const timer = setTimeout(remove, duration);
  el.addEventListener('mouseenter', () => clearTimeout(timer));
  return el;
}

export const toastSuccess = (msg, opts) => toast(msg, { type: 'success', ...opts });
export const toastError = (msg, opts) => toast(msg, { type: 'error', ...opts, duration: 6000 });
export const toastWarn = (msg, opts) => toast(msg, { type: 'warn', ...opts });

/* ------------------------------------------------------------------ modals */
let openModalEl = null;
let lastFocus = null;

export function closeModal() {
  if (!openModalEl) return;
  const root = document.getElementById('modal-root');
  const el = openModalEl;
  openModalEl = null;
  el.classList.add('leaving');
  el.style.opacity = '0';
  el.style.transition = 'opacity .16s ease';
  setTimeout(() => { root.innerHTML = ''; }, 160);
  document.body.style.overflow = '';
  document.removeEventListener('keydown', onModalKeydown);
  if (lastFocus && typeof lastFocus.focus === 'function') {
    try { lastFocus.focus(); } catch { /* element gone */ }
  }
  lastFocus = null;
}

function onModalKeydown(event) {
  if (event.key === 'Escape') closeModal();
  if (event.key === 'Tab' && openModalEl) {
    const focusable = openModalEl.querySelectorAll('button:not(:disabled), [href], input:not(:disabled), select, textarea, [tabindex]:not([tabindex="-1"])');
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }
}

/**
 * Opens a modal.
 * @param {object} opts
 * @param {string} opts.title
 * @param {string} opts.body – trusted HTML (escape interpolations yourself)
 * @param {string} [opts.iconName]
 * @param {'blue'|'danger'|'green'|'amber'} [opts.iconTone]
 * @param {Array<{label:string,value:string,variant?:string,id?:string}>} [opts.actions]
 * @param {boolean} [opts.wide]
 * @param {(value:string)=>void|Promise<void>} [opts.onAction]
 * @param {(root:HTMLElement)=>void} [opts.onRender]
 */
export function openModal({ title, body, iconName = 'info', iconTone = 'blue', actions = [], wide = false, onAction, onRender, subtitle = '', dismissible = true }) {
  closeModal();
  const root = document.getElementById('modal-root');
  lastFocus = document.activeElement;
  root.innerHTML = `
    <div class="modal-root" role="presentation">
      <div class="modal-backdrop" data-modal-close></div>
      <div class="modal ${wide ? 'modal-wide' : ''}" role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <div class="modal-head">
          ${iconName ? `<span class="modal-icon ${iconTone}">${icon(iconName)}</span>` : ''}
          <div class="grow">
            <h2 id="modal-title">${esc(title)}</h2>
            ${subtitle ? `<p>${esc(subtitle)}</p>` : ''}
          </div>
          ${dismissible ? `<button class="modal-close" type="button" data-modal-close aria-label="Close dialog">${icon('x')}</button>` : ''}
        </div>
        <div class="modal-body">${body}</div>
        ${actions.length ? `<div class="modal-actions">${actions
          .map((a) => `<button class="btn ${a.variant || 'btn-outline'}" type="button" data-modal-action="${esc(a.value)}" ${a.id ? `id="${esc(a.id)}"` : ''}>${a.icon ? icon(a.icon) : ''}${esc(a.label)}</button>`)
          .join('')}</div>` : ''}
      </div>
    </div>`;
  openModalEl = root.querySelector('.modal');
  document.body.style.overflow = 'hidden';
  document.addEventListener('keydown', onModalKeydown);

  root.querySelectorAll('[data-modal-close]').forEach((el) => {
    if (dismissible) el.addEventListener('click', closeModal);
  });
  root.querySelectorAll('[data-modal-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const value = btn.getAttribute('data-modal-action');
      if (!onAction) return closeModal();
      const keepOpen = await onAction(value, btn);
      if (keepOpen !== false) closeModal();
    });
  });
  onRender?.(root, openModalEl);

  requestAnimationFrame(() => {
    const focusTarget = openModalEl?.querySelector('[data-autofocus]') || openModalEl?.querySelector('.btn-primary, .btn-danger-solid, input, button');
    focusTarget?.focus?.();
  });
  return openModalEl;
}

export function confirmModal({ title, message, confirmLabel = 'Confirm', cancelLabel = 'Cancel', tone = 'danger', iconName = 'alert-triangle', requireText = null }) {
  return new Promise((resolve) => {
    const requireBlock = requireText
      ? `<div class="field" style="margin-top:14px">
           <label for="confirm-text">Type <strong>${esc(requireText)}</strong> to continue</label>
           <input class="input" id="confirm-text" autocomplete="off" spellcheck="false" placeholder="${esc(requireText)}" />
         </div>`
      : '';
    openModal({
      title,
      subtitle: '',
      iconName,
      iconTone: tone,
      body: `<p class="small" style="color:var(--text-2)">${message}</p>${requireBlock}`,
      actions: [
        { label: cancelLabel, value: 'cancel', variant: 'btn-ghost' },
        { label: confirmLabel, value: 'confirm', variant: tone === 'danger' ? 'btn-danger-solid' : 'btn-primary' },
      ],
      onAction: (value) => {
        if (value === 'confirm' && requireText) {
          const input = document.getElementById('confirm-text');
          if (input && input.value.trim().toUpperCase() !== requireText.toUpperCase()) {
            input.setAttribute('aria-invalid', 'true');
            input.focus();
            toastWarn(`Type ${requireText} exactly to confirm.`);
            return false;
          }
        }
        resolve(value === 'confirm');
        return true;
      },
    });
    openModalEl?.addEventListener('click', (event) => {
      if (event.target.closest('.modal-backdrop')) resolve(false);
    });
    const observer = new MutationObserver(() => {
      if (!document.body.contains(openModalEl ?? document.createElement('div'))) {
        observer.disconnect();
        resolve(false);
      }
    });
    observer.observe(document.getElementById('modal-root'), { childList: true });
  });
}

/* --------------------------------------------------------------- clipboard */
export async function copyText(text, successMessage = 'Copied to clipboard') {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      if (!ok) throw new Error('copy failed');
    }
    toastSuccess(successMessage);
    return true;
  } catch {
    toastWarn(`Could not copy automatically. The code is ${text}`);
    return false;
  }
}

/* -------------------------------------------------------------- validation */
export function normalizePhoneInput(input) {
  return String(input || '').trim();
}

export function clientPhoneError(input) {
  const raw = normalizePhoneInput(input);
  if (!raw) return 'Phone number is required.';
  if (/[^\d+\-\s().]/.test(raw)) return 'Use digits, spaces, +, -, ( and ) only.';
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 10) return 'Enter a valid number with country code (10–15 digits).';
  if (digits.length > 15) return 'That number is too long (max 15 digits).';
  return null;
}

export function clientPasswordError(password) {
  if (!password) return 'Password is required.';
  if (password.length < 8) return 'Password must be at least 8 characters.';
  if (!/\p{L}/u.test(password)) return 'Password must include at least one letter.';
  if (!/\d/.test(password)) return 'Password must include at least one number.';
  if (password.length > 128) return 'Password must be 128 characters or fewer.';
  return null;
}

export function passwordStrength(password) {
  let score = 0;
  if (password.length >= 8) score += 1;
  if (password.length >= 12) score += 1;
  if (/[a-z]/.test(password) && /[A-Z]/.test(password)) score += 1;
  if (/\d/.test(password)) score += 1;
  if (/[^A-Za-z0-9]/.test(password)) score += 1;
  return Math.min(score, 5);
}

export function strengthLabel(score) {
  return ['Too short', 'Weak', 'Fair', 'Good', 'Strong', 'Excellent'][score] || '';
}

export function setFieldError(inputId, message) {
  const input = document.getElementById(inputId);
  const errorEl = document.getElementById(`${inputId}-error`);
  if (input) {
    if (message) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }
  if (errorEl) {
    const span = errorEl.querySelector('span');
    if (span) span.textContent = message || '';
    errorEl.classList.toggle('show', Boolean(message));
  }
}

export function clearFieldErrors(formEl) {
  formEl?.querySelectorAll('.field-error').forEach((el) => el.classList.remove('show'));
  formEl?.querySelectorAll('[aria-invalid]').forEach((el) => el.removeAttribute('aria-invalid'));
}

export function setButtonLoading(button, loading, labelWhenLoading) {
  if (!button) return;
  if (loading) {
    button.dataset.originalHtml = button.innerHTML;
    button.classList.add('loading');
    button.disabled = true;
    if (labelWhenLoading) button.innerHTML = labelWhenLoading;
  } else {
    button.classList.remove('loading');
    button.disabled = false;
    if (button.dataset.originalHtml) {
      button.innerHTML = button.dataset.originalHtml;
      delete button.dataset.originalHtml;
    }
  }
}

/* --------------------------------------------------------------- misc dom */
export function emptyState({ iconName = 'info', title, message, actionLabel, action, actionIcon }) {
  return `<div class="empty">
    <span class="empty-icon">${icon(iconName, 'icon-lg')}</span>
    <h3>${esc(title)}</h3>
    <p>${esc(message)}</p>
    ${actionLabel ? `<button class="btn btn-sm btn-outline" type="button" data-action="${esc(action)}">${actionIcon ? icon(actionIcon) : ''}${esc(actionLabel)}</button>` : ''}
  </div>`;
}

export function statusBadge(status) {
  const map = {
    approved: ['badge-green', 'check-circle', 'Approved'],
    pending: ['badge-amber', 'clock', 'Pending'],
    revoked: ['badge-red', 'user-x', 'Revoked'],
  };
  const [cls, ic, label] = map[status] || ['badge-gray', 'info', status || 'Unknown'];
  return `<span class="badge ${cls}">${icon(ic)}${label}</span>`;
}

export function debounce(fn, wait = 250) {
  let t;
  const wrapped = (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), wait);
  };
  wrapped.cancel = () => clearTimeout(t);
  return wrapped;
}
