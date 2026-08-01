import crypto from 'crypto';
import { readArtifactText } from './artifact-service.js';

export const ANALYSIS_SCHEMA_VERSION = 3;

const MAX_EXCERPT_CHARS = 1600;
const MAX_LIST_ITEMS = 40;
const MAX_SAMPLE_VALUES = 3;
const MAX_SAMPLE_ROWS = 12;

function cleanLine(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function bounded(values, limit = MAX_LIST_ITEMS) {
  return [...new Set(values.map(cleanLine).filter(Boolean))].slice(0, limit);
}

function excerpt(text) {
  return cleanLine(text).slice(0, MAX_EXCERPT_CHARS);
}

function evidenceId(artifactId, kind, index) {
  return `${artifactId || 'description'}:${kind}:${index + 1}`;
}

function isolateSourceUrls(text) {
  return String(text || '').replace(/https?:\/\/[^\s`]+/gi, value => {
    try {
      const parsed = new URL(value);
      return `${parsed.pathname}${parsed.search}${parsed.hash}` || '/';
    } catch {
      return value;
    }
  });
}

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const input = String(text || '').replace(/^\uFEFF/, '');

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (quoted) {
      if (char === '"' && input[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === ',') {
      row.push(field.trim());
      field = '';
    } else if (char === '\n') {
      row.push(field.trim());
      rows.push(row);
      row = [];
      field = '';
    } else if (char !== '\r') {
      field += char;
    }
  }
  if (field.length || row.length) {
    row.push(field.trim());
    rows.push(row);
  }

  const nonEmpty = rows.filter(candidate => candidate.some(Boolean));
  const columns = nonEmpty[0] || [];
  const records = nonEmpty.slice(1);
  const malformedRows = records.filter(candidate => candidate.length !== columns.length).length;
  const sampleRows = records
    .filter(candidate => candidate.length === columns.length)
    .slice(0, MAX_SAMPLE_ROWS)
    .map(candidate => Object.fromEntries(columns.map((column, columnIndex) => [
      column || `Column ${columnIndex + 1}`,
      candidate[columnIndex] || '',
    ])));
  const sampleValues = Object.fromEntries(columns.map((column, columnIndex) => [
    column || `Column ${columnIndex + 1}`,
    bounded(records.map(candidate => candidate[columnIndex]), MAX_SAMPLE_VALUES),
  ]));
  return { columns, rowCount: records.length, malformedRows, sampleRows, sampleValues };
}

function headingDetails(line) {
  const match = String(line || '').match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
  return match ? { level: match[1].length, title: cleanLine(match[2]) } : null;
}

function requirementSection(title) {
  return /^(?:acceptance criteria|(?:functional )?requirements?|expected behavio(?:u)?r)$/i.test(cleanLine(title));
}

function supportingSection(title) {
  const normalized = cleanLine(title);
  if (/^initial state$/i.test(normalized)) return 'precondition';
  if (/^(?:test design )?constraints?$/i.test(normalized)) return 'constraint';
  if (/^out of scope$/i.test(normalized)) return 'out_of_scope';
  return null;
}

function looksLikeBehaviorCriterion(value) {
  const text = cleanLine(value);
  return /\b(?:should|must|shall|displays?|allows?|opens?|creates?|shows?|remains?|replaces?|resets?|clears?|contains?|adds?|prevents?|selects?|submitt?ing|visible|available|required|saved|recorded)\b/i.test(text);
}

function extractRoutes(text) {
  const routes = [];
  const source = String(text || '');
  for (const match of source.matchAll(/(?:https?:\/\/[^\s`|)]+|(?:^|[\s`(])\/[a-z0-9][a-z0-9/_?=&.#-]*)/gim)) {
    const candidate = cleanLine(match[0]).replace(/^[`(\s]+|[`),.;\s]+$/g, '');
    if (!candidate) continue;
    try {
      const parsed = candidate.startsWith('http') ? new URL(candidate) : null;
      routes.push(parsed ? `${parsed.pathname}${parsed.search}${parsed.hash}` : candidate);
    } catch {}
  }
  return bounded(routes, 12);
}

function extractSelectorTable(lines, artifactId) {
  const selectors = [];
  const selectorDefinitions = [];
  for (const line of lines) {
    if (!line.includes('|')) continue;
    const cells = line.split('|').map(cell => cleanLine(cell).replace(/^`|`$/g, '')).filter(Boolean);
    if (cells.length < 2 || cells.every(cell => /^-+$/.test(cell))) continue;
    const selector = cells.find(cell => /^(?:#|\.|\[)[^\s]+/.test(cell));
    if (selector) {
      selectors.push(selector);
      selectorDefinitions.push({
        selector,
        label: cells.find(cell => cell !== selector) || selector,
        evidenceId: evidenceId(artifactId, 'selector', selectorDefinitions.length),
      });
    }
  }
  return {
    selectors: bounded(selectors, 40),
    selectorDefinitions: selectorDefinitions.slice(0, 40),
  };
}

function markdownStructure(text, artifactId = 'markdown') {
  const lines = String(text || '').split(/\r?\n/);
  const headings = bounded(lines.map(line => headingDetails(line)?.title).filter(Boolean));
  const criteria = [];
  const facts = [];
  const sectionStack = [];
  let activeRequirementLevel = null;
  let activeSupportingLevel = null;
  let activeSupportingKind = null;

  for (const line of lines) {
    const heading = headingDetails(line);
    if (heading) {
      sectionStack.splice(heading.level - 1);
      sectionStack[heading.level - 1] = heading.title;
      if (requirementSection(heading.title)) {
        activeRequirementLevel = heading.level;
        activeSupportingLevel = null;
        activeSupportingKind = null;
      } else if (activeRequirementLevel !== null && heading.level <= activeRequirementLevel) {
        activeRequirementLevel = null;
      }
      const supportingKind = supportingSection(heading.title);
      if (supportingKind) {
        activeSupportingLevel = heading.level;
        activeSupportingKind = supportingKind;
      } else if (activeSupportingLevel !== null && heading.level <= activeSupportingLevel) {
        activeSupportingLevel = null;
        activeSupportingKind = null;
      }
      continue;
    }

    const item = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.+)$/)?.[1];
    if (!item) continue;
    const value = cleanLine(item);
    if (activeRequirementLevel === null && !activeSupportingKind) continue;
    const kind = activeRequirementLevel !== null ? 'requirement' : activeSupportingKind;
    if (!kind) continue;
    if (kind === 'requirement') criteria.push(value);
    facts.push({
      id: evidenceId(artifactId, kind, facts.length),
      kind,
      section: sectionStack.filter(Boolean).join(' > '),
      text: value,
    });
  }

  const routes = extractRoutes(text);
  const selectorTable = extractSelectorTable(lines, artifactId);
  const structuralFacts = [
    ...routes.map((route, index) => ({
      id: evidenceId(artifactId, 'route', index),
      kind: 'route',
      route,
      text: `Documented application route: ${route}`,
    })),
    ...selectorTable.selectorDefinitions.map(definition => ({
      id: definition.evidenceId,
      kind: 'selector',
      selector: definition.selector,
      text: `${definition.label}: ${definition.selector}`,
    })),
  ];
  return {
    headings,
    acceptanceCriteria: bounded(criteria),
    facts: [...facts, ...structuralFacts].slice(0, MAX_LIST_ITEMS * 2),
    routes,
    selectors: selectorTable.selectors,
    selectorDefinitions: selectorTable.selectorDefinitions,
  };
}

function jsonStructure(text) {
  const value = JSON.parse(text);
  const records = Array.isArray(value) ? value : [value];
  const objectRecords = records.filter(item => item && typeof item === 'object' && !Array.isArray(item));
  const fields = bounded(objectRecords.flatMap(item => Object.keys(item)));
  const sampleValues = Object.fromEntries(fields.slice(0, 10).map(field => [
    field,
    bounded(objectRecords.map(item => {
      const valueAtField = item[field];
      return valueAtField && typeof valueAtField === 'object' ? JSON.stringify(valueAtField) : valueAtField;
    }), MAX_SAMPLE_VALUES),
  ]));
  return {
    rootType: Array.isArray(value) ? 'array' : typeof value,
    recordCount: Array.isArray(value) ? value.length : 1,
    fields,
    sampleValues,
  };
}

function documentStructure(text) {
  const lines = String(text || '').split(/\r?\n/).map(cleanLine).filter(Boolean);
  const headings = bounded(lines.filter(line =>
    line.length <= 90
    && !/[.!?]$/.test(line)
    && (/^[A-Z][A-Za-z0-9 /&_-]+$/.test(line) || /^\d+(?:\.\d+)*\s+\S/.test(line))
  ));
  const statements = bounded(lines
    .map(line => line.match(/^(?:[-*+]|\d+[.)])\s+(.+)$/)?.[1] || line)
    .filter(looksLikeBehaviorCriterion)
    .filter(Boolean));
  return {
    headings,
    requirementStatements: statements,
    routes: extractRoutes(text),
    excerpt: excerpt(text),
  };
}

export function summarizeArtifact(artifact, text) {
  const extension = String(artifact.extension || '').toLowerCase();
  const groundedText = isolateSourceUrls(text);
  const base = {
    artifactId: artifact.id,
    name: artifact.name,
    kind: extension.replace(/^\./, '') || 'text',
    extractionStatus: artifact.extractionStatus,
    warnings: [],
  };
  try {
    if (extension === '.md') return { ...base, ...markdownStructure(groundedText, artifact.id), excerpt: excerpt(groundedText) };
    if (extension === '.csv') {
      const csv = parseCsv(groundedText);
      return {
        ...base,
        ...csv,
        facts: csv.sampleRows.map((row, index) => ({
          id: evidenceId(artifact.id, 'row', index),
          kind: 'test_data',
          text: JSON.stringify(row),
          row,
        })),
        warnings: csv.malformedRows ? [`${csv.malformedRows} row${csv.malformedRows === 1 ? '' : 's'} do not match the header width.`] : [],
      };
    }
    if (extension === '.json') {
      const json = jsonStructure(groundedText);
      return {
        ...base,
        ...json,
        facts: [{
          id: evidenceId(artifact.id, 'json', 0),
          kind: 'test_data',
          text: `JSON contains ${json.recordCount} ${json.rootType === 'array' ? 'records' : 'record'} with fields: ${json.fields.join(', ')}.`,
        }],
        excerpt: excerpt(groundedText),
      };
    }
    const document = documentStructure(groundedText);
    const documentFacts = document.requirementStatements.length
      ? document.requirementStatements
      : document.excerpt ? [document.excerpt] : [];
    return {
      ...base,
      ...document,
      facts: documentFacts.map((statement, index) => ({
        id: evidenceId(artifact.id, 'requirement', index),
        kind: 'requirement',
        text: statement,
      })),
    };
  } catch (error) {
    return { ...base, excerpt: excerpt(groundedText), warnings: [`Structured extraction was limited: ${error.message}`] };
  }
}

export function buildSourceAnalysis(repository, appId, session) {
  const artifacts = repository.listArtifacts(appId, session.id);
  const ready = artifacts.filter(artifact => artifact.extractionStatus === 'ready');
  const sourceSummaries = ready.map(artifact =>
    summarizeArtifact(artifact, readArtifactText(repository, appId, artifact))
  );
  if (!sourceSummaries.length) {
    const conversation = (session.conversation || [])
      .filter(message => message.role === 'user')
      .slice(-10)
      .map(message => message.text)
      .join(' ');
    const description = [session.title, session.goal, conversation].map(cleanLine).filter(Boolean).join(' ');
    const structure = documentStructure(description);
    const descriptionFacts = structure.requirementStatements.length
      ? structure.requirementStatements
      : description ? [description] : [];
    sourceSummaries.push({
      artifactId: null,
      name: 'Session description',
      kind: 'text',
      extractionStatus: 'ready',
      ...structure,
      facts: descriptionFacts.map((text, index) => ({
        id: evidenceId(null, 'requirement', index),
        kind: 'requirement',
        text,
      })),
      warnings: artifacts.some(artifact => artifact.extractionStatus === 'failed')
        ? ['Uploaded files that failed extraction were excluded.']
        : [],
    });
  }

  const inputHash = crypto.createHash('sha256').update(JSON.stringify({
    title: session.title,
    goal: session.goal,
    featureTarget: session.featureTarget,
    artifacts: artifacts.map(artifact => [artifact.id, artifact.sha256, artifact.extractionStatus]),
    conversation: (session.conversation || [])
      .filter(message => message.role === 'user')
      .slice(-20)
      .map(message => [message.role, message.text]),
  })).digest('hex');
  const facts = sourceSummaries.flatMap(summary => summary.facts || []);
  const conflicts = [];
  for (const summary of sourceSummaries.filter(item => item.sampleRows?.length)) {
    const keyColumn = summary.columns?.find(column => /^(?:case|id|scenario)$/i.test(column));
    if (!keyColumn) continue;
    const byKey = new Map();
    for (const row of summary.sampleRows) {
      const key = cleanLine(row[keyColumn]);
      if (!key) continue;
      const serialized = JSON.stringify(row);
      if (byKey.has(key) && byKey.get(key) !== serialized) {
        conflicts.push({
          id: evidenceId(summary.artifactId, 'conflict', conflicts.length),
          sourceId: summary.artifactId,
          key,
          text: `CSV case "${key}" has contradictory row definitions.`,
        });
      }
      byKey.set(key, serialized);
    }
  }
  return { schemaVersion: ANALYSIS_SCHEMA_VERSION, sourceSummaries, facts, conflicts, inputHash };
}

export function sourceSummaryForPrompt(summary) {
  const details = [];
  if (summary.facts?.length) details.push(`Evidence facts: ${JSON.stringify(summary.facts)}`);
  if (summary.headings?.length) details.push(`Headings: ${summary.headings.join(' | ')}`);
  if (summary.acceptanceCriteria?.length) details.push(`Acceptance criteria: ${summary.acceptanceCriteria.join(' | ')}`);
  if (summary.requirementStatements?.length) details.push(`Requirement statements: ${summary.requirementStatements.join(' | ')}`);
  if (summary.routes?.length) details.push(`Application routes: ${summary.routes.join(', ')}`);
  if (summary.selectors?.length) details.push(`Documented selectors: ${summary.selectors.join(', ')}`);
  if (summary.columns?.length) details.push(`CSV columns: ${summary.columns.join(', ')}`);
  if (Number.isFinite(summary.rowCount)) details.push(`CSV rows: ${summary.rowCount}`);
  if (summary.sampleRows?.length) details.push(`Sample rows (preserve each row as one test-data record): ${JSON.stringify(summary.sampleRows)}`);
  if (summary.fields?.length) details.push(`JSON fields: ${summary.fields.join(', ')}`);
  if (summary.excerpt) details.push(`Excerpt: ${summary.excerpt}`);
  if (summary.warnings?.length) details.push(`Warnings: ${summary.warnings.join(' | ')}`);
  return `## Source: ${summary.name}\n${details.join('\n') || 'No structured details were extracted.'}`;
}
