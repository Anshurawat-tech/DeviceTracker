/**
 * Theme: one site in two lights.
 *
 *   midnight — near-black surfaces, warm type, wine accent. The default.
 *   daylight — warm paper surfaces, graphite type, the same wine accent
 *              deepened until it carries text on paper.
 *
 * This used to be a three-way picker: Midnight plus Soft (blue/purple) and
 * Bloom (pink). Those were two more products wearing the same layout, not two
 * lights on the same one, and choosing between them was a design decision
 * pushed onto the user. A day/night switch is a preference; a palette gallery
 * is homework.
 *
 * The visual work is done entirely in CSS — [data-theme] on <html> swaps the
 * token block in app.css, so no rule in the app needs to know which theme is
 * running. This module only owns the three things CSS cannot: remembering the
 * choice, applying it, and keeping other tabs in step.
 *
 * The choice is applied before first paint by a blocking script in <head>
 * (js/theme-boot.js). That script and this module share the same storage key,
 * so a daylight user never sees a flash of dark. This module is the source of
 * truth after boot; the boot script is deliberately a duplicate because it must
 * run before the module graph loads.
 */

export const THEME_KEY = 'fc_theme';
/** Day and night. Two, in this order, because a switch has two ends. */
export const THEMES = ['midnight', 'daylight'];
export const DEFAULT_THEME = 'midnight';

/** Human labels, used by the settings UI so wording lives in one place. */
export const THEME_META = {
  midnight: {
    label: 'Midnight',
    hint: 'Dark surfaces with a wine accent. Easier at night.',
    swatch: ['#0a0a0b', '#26262a', '#8e2c48'],
  },
  daylight: {
    label: 'Daylight',
    hint: 'Warm paper with the same wine accent. Easier in the sun.',
    swatch: ['#f7f3ec', '#e4d9c8', '#a02c46'],
  },
};

/**
 * The theme a day/night switch maps to. The switch has two ends; this is which
 * theme each end means, so no view has to hard-code the pair.
 */
export const DAY_THEME = 'daylight';
export const NIGHT_THEME = 'midnight';

/**
 * Browser chrome per theme: the address-bar tint and the iOS status-bar style.
 * An installed PWA draws its status bar from these, and "black-translucent"
 * means *light* icons — correct on Midnight, invisible on Daylight.
 */
const CHROME = {
  midnight: { color: '#0a0a0b', statusBar: 'black-translucent' },
  daylight: { color: '#f7f3ec', statusBar: 'default' },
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
