export function resolveApplicationUrl(value, baseUrl) {
  const application = new URL(baseUrl);
  const raw = String(value || '').trim();
  if (!raw) throw new Error('A navigation URL is required.');
  const resolved = /^https?:\/\//i.test(raw)
    ? new URL(raw)
    : new URL(raw.startsWith('/') ? raw : `/${raw}`, application.origin);
  if (resolved.origin !== application.origin) {
    throw new Error(`Navigation outside the active application is not allowed: ${resolved.origin}`);
  }
  return resolved.toString();
}
