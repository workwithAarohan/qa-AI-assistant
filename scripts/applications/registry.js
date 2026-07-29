import fs from 'fs';
import path from 'path';

const fallbackApp = () => ({
  id: 'testapp',
  name: process.env.APP_NAME || 'TestApp',
  description: 'Primary application',
  baseUrl: process.env.BASE_URL || 'http://localhost:4000/testapp',
  docsDir: process.env.DOCS_DIR || './docs',
  testEnvironment: { adapter: 'isolated-browser' },
  color: '4F46E5',
  icon: 'T',
});

export function loadApps(configPath = path.join(process.cwd(), 'apps.json')) {
  try {
    if (fs.existsSync(configPath)) {
      const apps = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (Array.isArray(apps) && apps.length) return apps;
    }
  } catch {}
  return [fallbackApp()];
}

export function getApp(id, apps = loadApps()) {
  return apps.find(app => app.id === id) || apps[0];
}
