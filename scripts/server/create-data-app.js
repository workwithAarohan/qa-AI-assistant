import express from 'express';
import path from 'path';
import mockApiRouter from '../mock-api.js';
import { CONTENT_SECURITY_POLICY } from './create-main-app.js';

export function createDataApp({ root }) {
  const app = express();
  app.use(express.json());
  app.use((_, res, next) => {
    res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    next();
  });
  app.use('/api/dataapp', mockApiRouter);
  app.get('/', (_, res) => res.sendFile(path.join(root, 'public', 'dataapp-tables.html')));
  app.get('/tables', (_, res) => res.sendFile(path.join(root, 'public', 'dataapp-tables.html')));
  app.get('/validation', (_, res) => res.sendFile(path.join(root, 'public', 'dataapp-validation.html')));
  app.use(express.static(path.join(root, 'public')));
  app.use(express.static(path.join(root, 'scripts')));
  return app;
}

