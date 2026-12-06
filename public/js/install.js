/** PWA install prompt handling (shared by auth + dashboard buttons). */
import { state } from './store.js';
import { toast } from './ui.js';

export async function installPWA() {
  const prompt = state.installPrompt || window.__fcInstallPrompt || null;
  if (!prompt) {
    return 'unavailable';
  }
  try {
    prompt.prompt();
    const choice = await prompt.userChoice;
    if (choice?.outcome === 'accepted') {
      state.installPrompt = null;
      window.__fcInstallPrompt = null;
      toast('FamilyCircle is installing. Look for it on your home screen.', { type: 'success', title: 'Installing' });
      return 'accepted';
    }
    toast('Install cancelled. You can install any time from the browser menu.', { type: 'info' });
    return 'dismissed';
  } catch (err) {
    console.warn('[pwa] install failed', err);
    toast('Install was blocked by the browser. Use the browser menu instead.', { type: 'warn' });
    return 'error';
  }
}

export function isStandalone() {
  const standalone = typeof window.matchMedia === 'function'
    ? window.matchMedia('(display-mode: standalone)').matches
    : false;
  return standalone || window.navigator.standalone === true;
}
