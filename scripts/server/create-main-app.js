import express from 'express';
import path from 'path';
import { loadApps, getApp } from '../applications/registry.js';
import { loadModulesForApp } from '../applications/module-catalog.js';
import { listMemory, repairMemory, deleteFromMemory } from '../memory.js';
import { getRunners } from '../runners/runner-orchestrator.js';
import mockApiRouter from '../mock-api.js';
import { createUiTestingRouter } from '../ui-testing/routes.js';

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "connect-src 'self' ws:",
  "script-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://fonts.gstatic.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://fonts.gstatic.com",
  'font-src https://fonts.gstatic.com data:',
  "img-src 'self' data:",
].join('; ');

export function createMainApp({ root, uiTestRepository = null, featureSessionService = null, qualityService = null }) {
  const app = express();
  const noStore = (res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
  };
  app.use(express.json());
  app.use((_, res, next) => {
    res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    next();
  });

  app.get('/', (_, res) => {
    noStore(res);
    res.sendFile(path.join(root, 'public', 'index.html'));
  });
  app.use('/assets', express.static(path.join(root, 'public', 'assets'), { setHeaders: noStore }));
  app.use(express.static(path.join(root, 'public')));
  app.get('/testapp', (_, res) => res.sendFile(path.join(root, 'public', 'testapp.html')));
  app.get('/dashboard', (_, res) => res.sendFile(path.join(root, 'public', 'dashboard.html')));
  app.get('/projects', (_, res) => res.sendFile(path.join(root, 'public', 'projects.html')));
  app.get('/profile', (_, res) => res.sendFile(path.join(root, 'public', 'profile.html')));
  app.get('/team', (_, res) => res.sendFile(path.join(root, 'public', 'team-access.html')));

  app.get('/api/apps', (_, res) => res.json(loadApps()));
  app.get('/api/modules/:appId', (req, res) => {
    try { res.json(loadModulesForApp(getApp(req.params.appId))); }
    catch (error) { res.status(500).json({ error: error.message }); }
  });
  app.get('/api/memory', (req, res) => {
    try { res.json({ plans: listMemory(req.query.appId || null) }); }
    catch (error) { res.status(500).json({ error: error.message }); }
  });
  app.delete('/api/memory/:mod/:scen', (req, res) => {
    try {
      const appId = req.query.appId || loadApps()[0]?.id || 'testapp';
      const key = `${req.params.mod}__${req.params.scen}`;
      const deleted = deleteFromMemory(appId, req.params.mod, req.params.scen);
      res.json({ deleted, key, appId });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });
  app.post('/api/memory/repair', (req, res) => {
    try { res.json(repairMemory(req.query.appId || null)); }
    catch (error) { res.status(500).json({ error: error.message }); }
  });

  app.use('/api/dataapp', mockApiRouter);
  app.get('/dataapp/tables', (_, res) => res.sendFile(path.join(root, 'public', 'dataapp-tables.html')));
  app.get('/dataapp/validation', (_, res) => res.sendFile(path.join(root, 'public', 'dataapp-validation.html')));
  app.get('/api/runners', (_, res) => res.json(getRunners()));
  if (qualityService) {
    app.get('/api/apps/:appId/quality-overview', (req, res) => {
      try {
        if (getApp(req.params.appId)?.id !== req.params.appId) return res.status(404).json({ error: 'Application not found.' });
        res.json(qualityService.overview(req.params.appId));
      } catch (error) {
        res.status(500).json({ error: error.message });
      }
    });
    app.get('/api/apps/:appId/quality-insights', (req, res) => {
      try {
        if (getApp(req.params.appId)?.id !== req.params.appId) return res.status(404).json({ error: 'Application not found.' });
        res.json(qualityService.insights(req.params.appId, req.query.range || '30d'));
      } catch (error) {
        res.status(500).json({ error: error.message });
      }
    });
  }
  if (uiTestRepository && featureSessionService) {
    app.use('/api/apps/:appId/ui-testing', createUiTestingRouter({ repository: uiTestRepository, featureSessionService }));
  }

  return app;
}
