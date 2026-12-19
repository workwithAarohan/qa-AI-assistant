const RETURN_TO = 'aegis.returnTo';

export function rememberReturn() {
  try {
    sessionStorage.setItem(RETURN_TO, location.pathname + location.search + location.hash);
  } catch {}
}

export function takeReturnTarget(): string | null {
  try {
    const target = sessionStorage.getItem(RETURN_TO);
    sessionStorage.removeItem(RETURN_TO);
    if (!target || !target.startsWith('/') || target.startsWith('//') || /[\\\u0000-\u001f]/.test(target)) return null;
    const url = new URL(target, location.origin);
    if (url.origin !== location.origin) return null;
    if (url.pathname !== '/console' && !url.pathname.startsWith('/console/') && !url.pathname.startsWith('/workspace/')) return null;
    return url.pathname + url.search + url.hash;
  } catch { return null; }
}
