/* Only presentation preferences; Keycloak owns authentication and form submission. */
(() => {
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  let mode = 'system';
  try {
    const saved = localStorage.getItem('aegis.theme');
    if (saved === 'light' || saved === 'dark') mode = saved;
  } catch { /* Appearance still works when storage is unavailable. */ }
  const apply = () => {
    document.documentElement.dataset.theme = mode === 'system'
      ? (media.matches ? 'dark' : 'light') : mode;
  };
  apply();
  media.addEventListener('change', () => { if (mode === 'system') apply(); });
  document.addEventListener('DOMContentLoaded', () => {
    const select = document.getElementById('aegis-appearance');
    if (!select) return;
    select.value = mode;
    select.closest('.aegis-appearance').hidden = false;
    select.addEventListener('change', () => {
      mode = select.value;
      apply();
      try { localStorage.setItem('aegis.theme', mode); } catch { /* Optional storage. */ }
    });
  });
})();
