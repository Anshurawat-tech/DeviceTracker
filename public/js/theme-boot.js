/**
 * Theme before first paint.
 *
 * This is deliberately NOT a module and deliberately a separate file. It has to
 * execute before the stylesheets resolve, or a light-theme user sees a flash of
 * dark on every cold load — so it is a classic blocking <script src> in <head>,
 * above the stylesheet links.
 *
 * It duplicates a little of js/theme.js on purpose: the module graph loads far
 * too late to prevent the flash. Keep THEME_KEY and the chrome map in sync with
 * theme.js. The duplication is asserted by tests/theme-boot.test.mjs.
 *
 * History: this used to be an inline <script> in index.html. The production CSP
 * is `script-src 'self'` with no 'unsafe-inline', so that script was blocked and
 * never ran — Soft and Bloom both flashed Midnight on every load. A file needs
 * no CSP exception at all.
 */
(function () {
  'use strict';

  var KEY = 'fc_theme';

  // Every non-default theme, and the colour its browser chrome should be.
  // Midnight is the base token block in :root, so it deliberately has no entry
  // and no attribute.
  var CHROME = {
    soft: { color: '#f7f7ff', statusBar: 'default' },
    bloom: { color: '#fff7fa', statusBar: 'default' },
  };

  try {
    var theme = window.localStorage.getItem(KEY);
    if (!theme || !CHROME[theme]) return;

    var root = document.documentElement;
    root.setAttribute('data-theme', theme);
    root.dataset.themeName = theme;

    var chrome = CHROME[theme];
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', chrome.color);

    // black-translucent draws light status-bar icons, which is invisible on a
    // pale page. theme.js rewrites this on change; it has to be right on load
    // too, or an installed PWA shows a blank bar until the first toggle.
    var bar = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
    if (bar) bar.setAttribute('content', chrome.statusBar);
  } catch (e) {
    /* storage blocked (private mode) — stay on the default */
  }
})();
