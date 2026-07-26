import crypto from 'crypto';
import { readArtifactText } from './artifact-service.js';

const MAX_EXCERPT_CHARS = 900;
const MAX_LIST_ITEMS = 12;
const MAX_SAMPLE_VALUES = 3;

function cleanLine(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function bounded(values, limit = MAX_LIST_ITEMS) {
  return [...new Set(values.map(cleanLine).filter(Boolean))].slice(0, limit);
}

function excerpt(text) {
  return cleanLine(text).slice(0, MAX_EXCERPT_CHARS);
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
  const sampleValues = Object.fromEntries(columns.map((column, columnIndex) => [
    column || `Column ${columnIndex + 1}`,
    bounded(records.map(candidate => candidate[columnIndex]), MAX_SAMPLE_VALUES),
  ]));
  return { columns, rowCount: records.length, malformedRows, sampleValues };
}

function markdownStructure(text) {
  const lines = String(text || '').split(/\r?\n/);
  const headings = bounded(lines
    .map(line => line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/)?.[1])
    .filter(Boolean));
  const criteria = [];
  let relevantSection = false;
  for (const line of lines) {
    const heading = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/)?.[1];
    if (heading) {
      relevantSection = /(acceptance|criteria|requirement|expected|rule|behavior|scenario)/i.test(heading);
      continue;
    }
    if (!relevantSection) continue;
    const item = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.+)$/)?.[1];
    if (item) criteria.push(item);
  }
  return { headings, acceptanceCriteria: bounded(criteria) };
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
    .map(line => line.match(/^(?:[-*+]|\d+[.)])\s+(.+)$/)?.[1] || (/\b(?:must|shall|should|required|verify|ensure)\b/i.test(line) ? line : null))
    .filter(Boolean));
  return { headings, requirementStatements: statements, excerpt: excerpt(text) };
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
    if (extension === '.md') return { ...base, ...markdownStructure(groundedText), excerpt: excerpt(groundedText) };
    if (extension === '.csv') {
      const csv = parseCsv(groundedText);
      return {
        ...base,
        ...csv,
        warnings: csv.malformedRows ? [`${csv.malformedRows} row${csv.malformedRows === 1 ? '' : 's'} do not match the header width.`] : [],
      };
    }
    if (extension === '.json') return { ...base, ...jsonStructure(groundedText), excerpt: excerpt(groundedText) };
    return { ...base, ...documentStructure(groundedText) };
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
    sourceSummaries.push({
      artifactId: null,
      name: 'Session description',
      kind: 'text',
      extractionStatus: 'ready',
      ...documentStructure(description),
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
    conversation: (session.conversation || []).slice(-20).map(message => [message.role, message.text]),
  })).digest('hex');
  return { sourceSummaries, inputHash };
}

export function sourceSummaryForPrompt(summary) {
  const details = [];
  if (summary.headings?.length) details.push(`Headings: ${summary.headings.join(' | ')}`);
  if (summary.acceptanceCriteria?.length) details.push(`Acceptance criteria: ${summary.acceptanceCriteria.join(' | ')}`);
  if (summary.requirementStatements?.length) details.push(`Requirement statements: ${summary.requirementStatements.join(' | ')}`);
  if (summary.columns?.length) details.push(`CSV columns: ${summary.columns.join(', ')}`);
  if (Number.isFinite(summary.rowCount)) details.push(`CSV rows: ${summary.rowCount}`);
  if (summary.sampleValues && Object.keys(summary.sampleValues).length) details.push(`Sample values: ${JSON.stringify(summary.sampleValues)}`);
  if (summary.fields?.length) details.push(`JSON fields: ${summary.fields.join(', ')}`);
  if (summary.excerpt) details.push(`Excerpt: ${summary.excerpt}`);
  if (summary.warnings?.length) details.push(`Warnings: ${summary.warnings.join(' | ')}`);
  return `## Source: ${summary.name}\n${details.join('\n') || 'No structured details were extracted.'}`;
}
