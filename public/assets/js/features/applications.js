export function applicationDisplay(app = {}) {
  return {
    id: app.id || '',
    name: app.name || 'App',
    icon: app.icon || 'A',
    color: app.color || '4F46E5',
  };
}

