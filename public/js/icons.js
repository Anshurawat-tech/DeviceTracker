/** Tiny helper for the inline SVG sprite defined in index.html. */
export function icon(name, cls = '') {
  return `<svg class="icon${cls ? ` ${cls}` : ''}" aria-hidden="true" focusable="false"><use href="#i-${name}"></use></svg>`;
}
export const ICON_NAMES = [
  'shield', 'shield-check', 'map-pin', 'map', 'users', 'user', 'user-plus', 'user-check', 'user-x',
  'activity', 'settings', 'bell', 'log-out', 'log-in', 'menu', 'x', 'check', 'check-circle',
  'chevron-right', 'chevron-down', 'search', 'copy', 'refresh', 'crosshair', 'layers', 'building',
  'satellite', 'alert-triangle', 'alert-circle', 'phone', 'lock', 'eye', 'eye-off', 'download',
  'plus', 'trash', 'clock', 'wifi', 'wifi-off', 'navigation', 'compass', 'info', 'key', 'smartphone',
  'monitor', 'share', 'globe', 'home', 'siren', 'message', 'arrow-left', 'edit', 'crown', 'server',
  'database', 'zap', 'maximize', 'heart', 'rotate', 'pause', 'play', 'external', 'road', 'mail',
  'terminal', 'loader', 'palette', 'sun', 'moon',
];
