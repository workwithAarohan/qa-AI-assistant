import express from 'express';
import multer from 'multer';
import { getApp } from '../applications/registry.js';
import { loadAllDocs } from '../context.js';
import { findSimilarPlan, saveToMemory } from '../memory.js';
import { ingestArtifact, MAX_SESSION_FILES, MAX_UPLOAD_BYTES } from './artifact-service.js';
import { cachedPlanIsUsable } from './repository.js';
import { projectTestDesignActivity } from './test-design-activity.js';

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

export function createUiTestingRouter({ repository, featureSessionService }) {
  const router = express.Router({ mergeParams: true });
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_BYTES, files: MAX_SESSION_FILES },
  });

  function appContext(req) {
    const app = getApp(req.params.appId);
    if (!app || app.id !== req.params.appId) throw Object.assign(new Error('Application not found.'), { status: 404 });
    repository.migrateApplication(app, loadAllDocs(app.docsDir), findSimilarPlan);
    return app;
  }

  function sessionWithActivity(appId, session) {
    if (!session) return session;
    const plan = session.planId ? repository.getPlan(appId, session.planId) : null;
    const runId = session.initialAutoRun?.runId || session.runIds?.at(-1) || null;
    const run = runId ? repository.getRun(appId, runId) : null;
    return {
      ...session,
      activityTimeline: projectTestDesignActivity({ session, plan, run }),
    };
  }

  function intakeWithActivity(intake) {
    return intake ? {
      ...intake,
      activityTimeline: projectTestDesignActivity({ intake }),
    } : intake;
  }

  router.get('/library', (req, res) => {
    const app = appContext(req);
    const library = repository.getLibrary(app.id);
    library.testCases = library.testCases.map(testCase => {
      const cached = findSimilarPlan(app.id, testCase.featureId, testCase.scenarioId);
      const cacheMatches = cachedPlanIsUsable(cached, testCase.definitionHash);
      return { ...testCase, previewSteps: cacheMatches ? cached.steps : [] };
    });
    res.json(library);
  });

  router.post('/plans', (req, res) => {
    const app = appContext(req);
    res.status(201).json(repository.createPlan(app.id, req.body || {}, findSimilarPlan));
  });

  router.get('/plans/:planId', (req, res) => {
    const app = appContext(req);
    const plan = repository.getPlan(app.id, req.params.planId);
    if (!plan) return res.status(404).json({ error: 'Plan not found.' });
    res.json(plan);
  });

  router.patch('/plans/:planId/order', (req, res) => {
    const app = appContext(req);
    res.json(repository.reorderPlan(app.id, req.params.planId, req.body?.testCaseIds || []));
  });

  router.get('/sessions', (req, res) => {
    const app = appContext(req);
    res.json({
      sessions: repository.listSessions(app.id, req.query.status || null)
        .map(session => sessionWithActivity(app.id, session)),
    });
  });

  router.post('/sessions', (req, res) => {
    const app = appContext(req);
    res.status(201).json(sessionWithActivity(app.id, repository.createSession(app.id, req.body || {})));
  });

  router.post('/intakes', (req, res) => {
    const app = appContext(req);
    if (req.body?.supersedeIntakeId) {
      repository.supersedeIntake(app.id, req.body.supersedeIntakeId, 'new_intake_started');
    }
    res.status(201).json(intakeWithActivity(repository.createIntake(app.id)));
  });

  router.get('/intakes/:intakeId', (req, res) => {
    const app = appContext(req);
    const intake = repository.getIntake(app.id, req.params.intakeId);
    if (!intake) return res.status(404).json({ error: 'Test design intake not found.' });
    res.json({ ...intakeWithActivity(intake), artifacts: repository.listArtifacts(app.id, intake.id) });
  });

  router.patch('/intakes/:intakeId', (req, res) => {
    const app = appContext(req);
    const body = req.body || {};
    const allowed = new Set(['title', 'goal', 'featureId', 'featureName']);
    const unsupported = Object.keys(body).filter(key => !allowed.has(key));
    if (unsupported.length) {
      return res.status(400).json({ error: `Intake workflow state must be changed through validated commands: ${unsupported.join(', ')}` });
    }
    res.json(intakeWithActivity(repository.updateIntake(app.id, req.params.intakeId, body)));
  });

  router.delete('/intakes/:intakeId', (req, res) => {
    const app = appContext(req);
    res.json({ deleted: repository.deleteIntake(app.id, req.params.intakeId) });
  });

  router.post('/intakes/:intakeId/artifacts', upload.array('files', MAX_SESSION_FILES), asyncRoute(async (req, res) => {
    const app = appContext(req);
    const artifacts = [];
    for (const file of req.files || []) artifacts.push(await ingestArtifact({ repository, appId: app.id, sessionId: req.params.intakeId, file }));
    res.status(201).json({ artifacts });
  }));

  router.delete('/intakes/:intakeId/artifacts/:artifactId', (req, res) => {
    const app = appContext(req);
    const artifact = repository.removeArtifact(app.id, req.params.intakeId, req.params.artifactId);
    if (!artifact) return res.status(404).json({ error: 'Source document not found.' });
    res.json({ deleted: true, artifactId: artifact.id });
  });

  router.post('/intakes/:intakeId/convert', (req, res) => {
    const app = appContext(req);
    const intake = repository.getIntake(app.id, req.params.intakeId);
    if (!intake) return res.status(404).json({ error: 'Test design intake not found.' });
    if (intake.status !== 'converted' && intake.certification?.status !== 'completed') {
      return res.status(409).json({ error: 'The Test Design can be created only after certification completes successfully.' });
    }
    const session = repository.convertIntake(app.id, req.params.intakeId);
    res.status(201).json({ ...session, artifacts: repository.listArtifacts(app.id, session.id) });
  });

  router.post('/intakes/:intakeId/approve', asyncRoute(async (req, res) => {
    const app = appContext(req);
    const intake = await featureSessionService.approveIntake(app.id, req.params.intakeId, req.body || {});
    res.status(202).json({
      ...intake,
      artifacts: repository.listArtifacts(app.id, intake.id),
    });
  }));

  router.post('/intakes/:intakeId/case-confirmation', (req, res) => {
    const app = appContext(req);
    const intake = featureSessionService.confirmIntakeCases(app.id, req.params.intakeId, req.body || {});
    res.status(202).json({
      ...intake,
      artifacts: repository.listArtifacts(app.id, intake.id),
    });
  });

  router.get('/sessions/:sessionId', (req, res) => {
    const app = appContext(req);
    const session = repository.getSession(app.id, req.params.sessionId);
    if (!session) return res.status(404).json({ error: 'Feature test session not found.' });
    res.json({ ...sessionWithActivity(app.id, session), artifacts: repository.listArtifacts(app.id, session.id) });
  });

  router.patch('/sessions/:sessionId', (req, res) => {
    const app = appContext(req);
    res.json(sessionWithActivity(app.id, repository.updateSession(app.id, req.params.sessionId, req.body || {})));
  });

  router.delete('/sessions/:sessionId', (req, res) => {
    const app = appContext(req);
    res.json({ deleted: repository.deleteSession(app.id, req.params.sessionId) });
  });

  router.post('/sessions/:sessionId/artifacts', upload.array('files', MAX_SESSION_FILES), asyncRoute(async (req, res) => {
    const app = appContext(req);
    const artifacts = [];
    for (const file of req.files || []) artifacts.push(await ingestArtifact({ repository, appId: app.id, sessionId: req.params.sessionId, file }));
    res.status(201).json({ artifacts });
  }));

  router.delete('/sessions/:sessionId/artifacts/:artifactId', (req, res) => {
    const app = appContext(req);
    const artifact = repository.removeArtifact(app.id, req.params.sessionId, req.params.artifactId);
    if (!artifact) return res.status(404).json({ error: 'Source document not found.' });
    res.json({ deleted: true, artifactId: artifact.id });
  });

  router.post('/sessions/:sessionId/analyze', asyncRoute(async (req, res) => {
    const app = appContext(req);
    res.json(await featureSessionService.analyze(app.id, req.params.sessionId));
  }));

  router.put('/sessions/:sessionId/draft-cases', (req, res) => {
    const app = appContext(req);
    res.json(repository.setDraftCases(app.id, req.params.sessionId, req.body?.draftCases || []));
  });

  router.post('/sessions/:sessionId/promotions', (req, res) => {
    const app = appContext(req);
    res.status(201).json(repository.promoteDraftCases(app.id, req.params.sessionId, req.body || {}));
  });

  router.post('/sessions/:sessionId/plan', (req, res) => {
    const app = appContext(req);
    res.status(201).json(repository.createSessionPlan(app.id, req.params.sessionId, req.body || {}));
  });

  router.post('/test-cases/:testCaseId/heal-approval', (req, res) => {
    const app = appContext(req);
    const approved = repository.approveHealedSteps(app.id, req.params.testCaseId);
    if (approved.approvedHealedSteps?.length) {
      saveToMemory(app.id, {
        module: approved.featureId,
        scenario: approved.scenarioId,
        id: approved.scenarioId,
        testCaseId: approved.id,
        version: approved.version,
        definitionHash: approved.definitionHash,
        steps: approved.approvedHealedSteps,
      });
    }
    res.json(approved);
  });

  router.get('/runs', (req, res) => {
    const app = appContext(req);
    res.json({ runs: repository.listRuns(app.id, { query: req.query.query, status: req.query.status, limit: req.query.limit }) });
  });

  router.get('/runs/:runId', (req, res) => {
    const app = appContext(req);
    const run = repository.getRun(app.id, req.params.runId);
    if (!run) return res.status(404).json({ error: 'Run not found.' });
    res.json(run);
  });

  router.use((error, _req, res, _next) => {
    const status = error.status || (error instanceof multer.MulterError ? 400 : 422);
    res.status(status).json({ error: error.message || 'UI testing request failed.' });
  });

  return router;
}
