/**
 * Theme: "Midnight" (dark, the default), "Soft" (blue / purple / white) and
 * "Bloom" (pink / magenta / white).
 *
 * The visual work is done entirely in CSS — [data-theme] on <html> swaps the
 * token block in app.css, so no rule in the app needs to know which theme is
 * running. This module only owns the three things CSS cannot: remembering the
 * choice, applying it, and keeping other tabs in step.
 *
 * The choice is applied before first paint by a tiny inline script in
 * index.html (see THEME_BOOT there). That script and this module share the same
 * storage key, so a soft-theme user never sees a flash of dark. This module is
 * the source of truth after boot; the inline script is deliberately a duplicate
 * because it must run before the module graph loads.
 */

export const THEME_KEY = 'fc_theme';
/** Order matters: this is the order the picker shows them in. */
export const THEMES = ['midnight', 'soft', 'bloom'];
export const DEFAULT_THEME = 'midnight';

/** Human labels, used by the settings UI so wording lives in one place. */
export const THEME_META = {
  midnight: {
    label: 'Midnight',
    hint: 'Black and grey with a wine accent. The original.',
    swatch: ['#0a0a0b', '#26262a', '#8e2c48'],
  },
  soft: {
    label: 'Soft',
    hint: 'Blue, purple and white. Easier in daylight.',
    swatch: ['#f7f7ff', '#cdcde8', '#6d4aff'],
  },
  bloom: {
    label: 'Bloom',
    hint: 'Pink, magenta and white. Warm, and bright without shouting.',
    swatch: ['#fff7fa', '#f2dbe6', '#e91e63'],
  },
};

/**
 * Browser chrome per theme: the address-bar tint and the iOS status-bar style.
 * An installed PWA draws its status bar from these, and "black-translucent"
 * means *light* icons — correct on Midnight, invisible on Soft.
 */
const CHROME = {
  midnight: { color: '#0a0a0b', statusBar: 'black-translucent' },
  soft: { color: '#f7f7ff', statusBar: 'default' },
  bloom: { color: '#fff7fa', statusBar: 'default' },
};

function storage() {
  try {
    return window.localStorage;
  } catch {
    // Private mode / blocked storage: fall back to the default rather than
    // throwing during boot.
    return null;
  }
}

export function isTheme(value) {
  return THEMES.includes(value);
}

/**
 * The stored theme, or null when the user has never chosen one. Null is
 * meaningful: it means "follow the default", which lets Midnight stay the
 * default even for a device whose OS prefers light.
 */
export function storedTheme() {
  const store = storage();
  if (!store) return null;
  const value = store.getItem(THEME_KEY);
  return isTheme(value) ? value : null;
}

export function currentTheme() {
  const attr = document.documentElement.getAttribute('data-theme');
  return isTheme(attr) ? attr : storedTheme() || DEFAULT_THEME;
}

/**
 * Apply a theme to the document and (unless told not to) persist it.
 * Returns the theme that is now live.
 */
export function applyTheme(name, { persist = true } = {}) {
  const theme = isTheme(name) ? name : DEFAULT_THEME;
  const root = document.documentElement;

  if (theme === DEFAULT_THEME) {
    // Midnight is the default token block in :root, so it needs no attribute.
    // Leaving it off keeps the markup honest about which theme is the base.
    root.removeAttribute('data-theme');
  } else {
    root.setAttribute('data-theme', theme);
  }
  root.dataset.themeName = theme;

  const chrome = CHROME[theme];
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', chrome.color);
  const statusBar = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
  if (statusBar) statusBar.setAttribute('content', chrome.statusBar);

  if (persist) {
    const store = storage();
    if (store) store.setItem(THEME_KEY, theme);
  }
  return theme;
}

export function setTheme(name) {
  const theme = applyTheme(name);
  // Notify this tab. The storage event below only fires in *other* tabs, so
  // anything that cached a computed theme colour (the canvas ripple reads its
  // colours from CSS) would otherwise keep painting the old theme's palette
  // until a reload.
  window.dispatchEvent(new CustomEvent('fc:themechange', { detail: { theme } }));
  // Tell other tabs. storage events fire only in *other* tabs, so the tab that
  // made the change applies it itself above and notifies the rest here.
  try {
    const store = storage();
    if (store) store.setItem(`${THEME_KEY}_sync`, `${theme}:${Date.now()}`);
  } catch {
    /* non-fatal */
  }
  return theme;
}

/**
 * Advance to the next theme. Used by the marketing topbar's single control and
 * the header toggle: with three themes a two-way flip silently stops reaching
 * the third, so walk the list and wrap.
 */
export function toggleTheme() {
  const index = THEMES.indexOf(currentTheme());
  return setTheme(THEMES[(index + 1) % THEMES.length]);
}

/** Wire cross-tab sync and re-apply storage changes made elsewhere. */
export function initTheme() {
  applyTheme(currentTheme(), { persist: false });

  window.addEventListener('storage', (event) => {
    if (event.key === THEME_KEY && isTheme(event.newValue)) {
      applyTheme(event.newValue, { persist: false });
      window.dispatchEvent(new CustomEvent('fc:themechange', { detail: { theme: event.newValue } }));
    }
  });

  // A theme change repaints everything, so anything that measured the old
  // layout (map size) has to re-measure.
  window.addEventListener('fc:themechange', () => {
    window.dispatchEvent(new Event('resize'));
  });

  return currentTheme();
}
