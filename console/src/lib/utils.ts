import { clsx, type ClassValue } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

// The theme's own sizes, so that a size given by a caller replaces the component's and
// is not taken for a colour.
const merge = extendTailwindMerge({
  extend: { theme: { spacing: ['hit', 'hit-sm'], text: ['2xs', 'xs', 'sm', 'base', 'lg', 'xl', '2xl', '3xl'], radius: ['xs', 'sm', 'md', 'lg', 'xl', '2xl'], shadow: ['xs', 'sm', 'pop', 'dialog'] } },
});

export function cn(...inputs: ClassValue[]): string {
  return merge(clsx(inputs));
}

export interface DesktopUpdateBridgeState {
  status?: 'available' | 'installing' | 'error' | string;
  version?: string;
  message?: string;
}

interface TychoDesktopWindow {
  __TYCHO_DESKTOP__?: unknown;
  __TYCHO_DESKTOP_VERSION__?: unknown;
  __TYCHO_DESKTOP_UPDATE_STATE__?: DesktopUpdateBridgeState | null;
  __TYCHO_DESKTOP_CHECK_UPDATE__?: () => void;
  __TYCHO_DESKTOP_INSTALL_UPDATE__?: () => void;
}

export function isTychoDesktop(): boolean {
  return typeof window !== 'undefined' && (window as unknown as TychoDesktopWindow).__TYCHO_DESKTOP__ === true;
}

export function tychoDesktopVersion(): string | null {
  if (typeof window === 'undefined') return null;
  const raw = (window as unknown as TychoDesktopWindow).__TYCHO_DESKTOP_VERSION__;
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
}

export function tychoDesktopUpdateState(): DesktopUpdateBridgeState | null {
  if (typeof window === 'undefined') return null;
  return (window as unknown as TychoDesktopWindow).__TYCHO_DESKTOP_UPDATE_STATE__ ?? null;
}

export function triggerTychoDesktopUpdate(action: 'check' | 'install'): void {
  if (typeof window === 'undefined') return;
  const win = window as unknown as TychoDesktopWindow;
  if (action === 'install') {
    if (typeof win.__TYCHO_DESKTOP_INSTALL_UPDATE__ === 'function') {
      win.__TYCHO_DESKTOP_INSTALL_UPDATE__();
    } else {
      window.location.assign('tycho-desktop://install-update');
    }
    return;
  }
  if (typeof win.__TYCHO_DESKTOP_CHECK_UPDATE__ === 'function') {
    win.__TYCHO_DESKTOP_CHECK_UPDATE__();
  } else {
    window.location.assign('tycho-desktop://check-update');
  }
}

export function openExternalUrl(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer');
}
