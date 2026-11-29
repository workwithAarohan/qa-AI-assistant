import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';

const MAX_SECTIONS = 5;
const MAX_SECTION_CHARS = 3600;
const MAX_TOTAL_CHARS = 14_000;
const STOP_WORDS = new Set(['about', 'after', 'again', 'also', 'does', 'from', 'have', 'help', 'into', 'that', 'this', 'what', 'when', 'where', 'which', 'with', 'your']);

function tokens(value) {
  return [...new Set(String(value || '').toLowerCase().match(/[a-z0-9_-]{3,}/g) || [])]
    .filter(token => !STOP_WORDS.has(token));
}

function splitSections(content, name) {
  const sections = [];
  let heading = name;
  let lines = [];
  const flush = () => {
    const text = lines.join('\n').trim();
    if (text) sections.push({ heading, text });
    lines = [];
  };
  for (const line of String(content || '').split(/\r?\n/)) {
    const match = line.match(/^#{1,3}\s+(.+)$/);
    if (match) {
      flush();
      heading = match[1].trim();
    } else {
      lines.push(line);
    }
  }
  flush();
  return sections;
}

function relevance(section, fileName, queryTokens) {
  const heading = section.heading.toLowerCase();
  const content = section.text.toLowerCase();
  const file = fileName.toLowerCase();
  let score = 0;
  for (const token of queryTokens) {
    if (heading.includes(token)) score += 5;
    if (file.includes(token)) score += 3;
    if (content.includes(token)) score += 1;
  }
  return score;
}

export async function gatherApplicationKnowledge(app, owner) {
  const empty = { sources: [], facts: [], contentHash: crypto.createHash('sha256').update('').digest('hex') };
  if (!app?.docsDir) return empty;

  let files;
  try {
    files = (await fs.readdir(app.docsDir, { withFileTypes: true }))
      .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
      .map(entry => entry.name)
      .sort();
  } catch (error) {
    if (error.code === 'ENOENT') return empty;
    throw error;
  }

  const userContext = (owner?.conversation || [])
    .filter(message => message.role === 'user')
    .slice(-10)
    .map(message => message.text);
  const query = [owner?.title, owner?.goal, owner?.featureTarget?.name, owner?.featureTarget?.id,
    ...userContext].join(' ');
  const queryTokens = tokens(query);
  if (!queryTokens.length) return empty;

  const documents = await Promise.all(files.map(async name => ({
    name,
    content: await fs.readFile(path.join(app.docsDir, name), 'utf8'),
  })));
  const candidates = documents.flatMap(document => splitSections(document.content, document.name)
    .map((section, index) => ({
      ...section,
      name: document.name,
      index,
      score: relevance(section, document.name, queryTokens),
    })))
    .filter(section => section.score > 0)
    .sort((left, right) => right.score - left.score || left.name.localeCompare(right.name) || left.index - right.index);

  let remaining = MAX_TOTAL_CHARS;
  const selected = [];
  for (const section of candidates) {
    if (selected.length >= MAX_SECTIONS || remaining <= 0) break;
    const excerpt = section.text.slice(0, Math.min(MAX_SECTION_CHARS, remaining)).trim();
    if (!excerpt) continue;
    selected.push({ ...section, excerpt });
    remaining -= excerpt.length;
  }
  if (!selected.length) return empty;

  const sources = selected.map(section => ({
    id: `knowledge:${section.name.replace(/[^a-z0-9_-]+/gi, '_')}:${section.index + 1}`,
    name: section.name,
    heading: section.heading,
    excerpt: section.excerpt,
    score: section.score,
  }));
  const facts = sources.map(source => ({
    id: source.id,
    kind: 'knowledge',
    text: `${source.heading}: ${source.excerpt}`,
    sourceName: source.name,
  }));
  const contentHash = crypto.createHash('sha256')
    .update(JSON.stringify(sources.map(({ id, excerpt }) => [id, excerpt])))
    .digest('hex');
  return { sources, facts, contentHash };
}
