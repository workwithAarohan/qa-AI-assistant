import { Injectable, signal } from '@angular/core';
export type ThemeMode = 'light' | 'dark' | 'system';
@Injectable({ providedIn: 'root' })
export class ThemeService {
  readonly mode = signal<ThemeMode>('system');
  private readonly media = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
  constructor() {
    let saved: string | null = null;
    try {
      saved = localStorage.getItem('aegis.theme');
    } catch {}
    this.set(saved === 'light' || saved === 'dark' ? saved : 'system');
    this.media?.addEventListener('change', () => {
      if (this.mode() === 'system') this.apply();
    });
  }
  set(value: string) {
    if (!['light', 'dark', 'system'].includes(value)) return;
    this.mode.set(value as ThemeMode);
    this.apply();
    try {
      localStorage.setItem('aegis.theme', value);
    } catch {}
    // Sent only to the workspace host; the backend passes this presentation hint to OIDC.
    try {
      document.cookie = `aegis_appearance=${value}; Path=/; Max-Age=31536000; SameSite=Lax${location.protocol === 'https:' ? '; Secure' : ''}`;
    } catch {}
  }
  private apply() {
    document.documentElement.dataset['theme'] =
      this.mode() === 'system' ? (this.media?.matches ? 'dark' : 'light') : this.mode();
  }
}
