import fs from 'fs';
import path from 'path';

const STOP_WORDS = new Set(['about', 'after', 'again', 'also', 'does', 'from', 'have', 'help', 'into', 'that', 'this', 'what', 'when', 'where', 'which', 'with', 'your']);

function tokens(value) {
  return [...new Set(String(value || '').toLowerCase().match(/[a-z0-9_-]{3,}/g) || [])]
    .filter(token => !STOP_WORDS.has(token));
}

function titleCase(value) {
  return String(value || '').replace(/[-_]/g, ' ').replace(/\b\w/g, character => character.toUpperCase());
}

function sectionsFromMarkdown(content, source) {
  const lines = String(content || '').split(/\r?\n/);
  const sections = [];
  let heading = source.label;
  let body = [];
  const flush = () => {
    const text = body.join('\n').trim();
    if (text) sections.push({
      id: `${source.id}:${sections.length + 1}`,
      heading,
      text,
      source,
    });
    body = [];
  };
  for (const line of lines) {
    const match = line.match(/^#{1,3}\s+(.+)$/);
    if (match) {
      flush();
      heading = match[1].trim();
    } else {
      body.push(line);
    }
  }
  flush();
  return sections;
}

function scoreSection(section, queryTokens, workspace) {
  const heading = section.heading.toLowerCase();
  const text = section.text.toLowerCase();
  const sourceLabel = String(section.source.label || '').toLowerCase();
  let score = 0;
  for (const token of queryTokens) {
    if (heading.includes(token)) score += 5;
    if (sourceLabel.includes(token)) {
      score += 4;
      if (heading === 'description') score += 4;
    }
    if (text.includes(token)) score += 1;
  }
  if (section.source.type === 'aegis_help') score += 2;
  if (score > 0 && workspace && `${heading} ${text}`.includes(String(workspace).replace(/_/g, ' '))) score += 1;
  return score;
}

function starterQuestions(workspace) {
  return {
    overview: ['What needs attention?', 'How should I start testing this application?'],
    test_assets: ['Help me choose a smoke suite.', 'What does Needs Preparation mean?'],
    test_design: ['What requirements are unclear?', 'When should I promote a proposed case?'],
    executions: ['Why did this fail?', 'What should QA verify after a heal?'],
    quality_insights: ['Which failures are recurring?', 'Which assets are stale?'],
  }[workspace] || ['How does AEGIS organize testing?', 'What should I do next?'];
}

function workspaceAction(workspace) {
  const labels = {
    overview: 'Open Overview',
    test_assets: 'Open Test Library',
    test_design: 'Open Test Design',
    executions: 'Open Executions',
    quality_insights: 'Open Quality Insights',
  };
  return labels[workspace]
    ? { id: 'navigate_workspace', label: labels[workspace], payload: { workspace }, mutation: false }
    : null;
}

function recommendation(workspace, evidence) {
  if (workspace === 'overview' && evidence?.attentionItems?.length) return 'Open the highest-priority attention item and review its evidence before starting more coverage.';
  if (workspace === 'test_assets') return 'Choose the smallest reusable set that covers the intended risk, then use Review & run.';
  if (workspace === 'test_design') return 'Confirm the title, goal, and expected outcomes before asking AEGIS to propose cases.';
  if (workspace === 'executions') return 'Inspect the failed step and recorded evidence before rerunning or approving repaired steps.';
  if (workspace === 'quality_insights') return 'Use recurring failures and stale assets to decide the next focused maintenance task.';
  return 'Use the workspace action that matches the testing task you are trying to complete.';
}

export function createHelpService({ root, repository, qualityService, loadDocs }) {
  const manualDir = path.join(root, 'knowledge', 'aegis');

  function manualSections() {
    if (!fs.existsSync(manualDir)) return [];
    return fs.readdirSync(manualDir)
      .filter(name => name.endsWith('.md'))
      .sort()
      .flatMap(name => sectionsFromMarkdown(fs.readFileSync(path.join(manualDir, name), 'utf8'), {
        id: `aegis:${name}`,
        type: 'aegis_help',
        label: `AEGIS Help: ${titleCase(path.basename(name, '.md'))}`,
      }));
  }

  function applicationSections(app) {
    return (loadDocs?.(app.docsDir) || []).flatMap(doc => sectionsFromMarkdown(doc.content, {
      id: `app:${app.id}:${doc.name}`,
      type: 'application_knowledge',
      label: `${app.name}: ${titleCase(doc.name)}`,
    }));
  }

  function currentEvidence(appId, context) {
    if (context?.workspace === 'overview') return qualityService?.overview(appId) || null;
    if (context?.workspace === 'quality_insights') return qualityService?.insights(appId, context.range || '30d') || null;
    if (context?.entityType === 'execution' && context.entityId) return repository.getRun(appId, context.entityId);
    if (context?.entityType === 'plan' && context.entityId) return repository.getPlan(appId, context.entityId);
    if (context?.entityType === 'test_asset' && context.entityId) return repository.getTestCase(appId, context.entityId);
    if (context?.entityType === 'design' && context.entityId) return repository.getSession(appId, context.entityId);
    return null;
  }

  function shouldHandle(text, context = {}) {
    const normalized = String(text || '').toLowerCase();
    if (context.workspace === 'quality_insights' && /\b(insight|trend|recurring|stale|coverage|failure)\b/i.test(normalized)) return true;
    return /\b(aegis|help|manual|workflow|how do|how can|what is|what does|tell me about|needs preparation|verified|draft|test asset|test design|quality insight|application|module)\b/i.test(normalized);
  }

  function answer({ app, text, context = {} }) {
    const queryTokens = tokens(text);
    const appSections = applicationSections(app);
    const candidates = [...manualSections(), ...appSections]
      .map(section => ({ ...section, score: scoreSection(section, queryTokens, context.workspace) }))
      .filter(section => section.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
    const evidence = currentEvidence(app.id, context);
    const primary = candidates[0];
    const applicationOverviewRequested = new RegExp(`\\b(?:tell me about|what is|describe)\\b[\\s\\S]*\\b(?:${app.name}|application|app)\\b`, 'i').test(text);
    const moduleDescriptions = appSections.filter(section => section.heading.toLowerCase() === 'description');
    const plainAnswer = applicationOverviewRequested && moduleDescriptions.length
      ? `${app.name} includes ${moduleDescriptions.map(section => `${section.source.label.replace(`${app.name}: `, '')}: ${section.text.replace(/\s+/g, ' ').slice(0, 160)}`).join(' ')}`
      : primary
      ? `${primary.heading}: ${primary.text.replace(/\s+/g, ' ').slice(0, 520)}`
      : `AEGIS keeps reusable coverage, new-feature design, execution evidence, and quality insights separate so each decision can be traced to the active application.`;
    const sourceSections = applicationOverviewRequested ? moduleDescriptions.slice(0, 6) : candidates;
    const sources = sourceSections.map(section => ({
      id: section.id,
      type: section.source.type,
      label: section.source.label,
      section: section.heading,
    }));
    if (evidence) sources.push({
      id: `evidence:${context.entityType || context.workspace}:${context.entityId || app.id}`,
      type: 'current_evidence',
      label: 'Current Evidence',
      section: context.entityType ? titleCase(context.entityType) : titleCase(context.workspace),
    });
    const action = workspaceAction(context.workspace);
    return {
      text: `${plainAnswer}\n\n**Recommended next step:** ${recommendation(context.workspace, evidence)}`,
      intent: 'GUIDANCE',
      sources,
      suggestedQuestions: starterQuestions(context.workspace),
      actions: action ? [action] : [],
      technicalDetails: evidence ? JSON.stringify(evidence, null, 2) : null,
    };
  }

  return { answer, shouldHandle };
}

export { sectionsFromMarkdown, scoreSection };
