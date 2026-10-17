import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export const MAX_SESSION_FILES = Number(process.env.UI_TEST_MAX_SESSION_FILES || 10);
export const MAX_UPLOAD_BYTES = Number(process.env.UI_TEST_MAX_UPLOAD_BYTES || 10 * 1024 * 1024);

const SUPPORTED_EXTENSIONS = new Set(['.pdf', '.docx', '.md', '.txt', '.csv', '.json']);
const TEXT_EXTENSIONS = new Set(['.md', '.txt', '.csv', '.json']);
const ALLOWED_MIME_TYPES = {
  '.pdf': new Set(['application/pdf']),
  '.docx': new Set(['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/octet-stream']),
  '.md': new Set(['text/markdown', 'text/plain', 'application/octet-stream']),
  '.txt': new Set(['text/plain', 'application/octet-stream']),
  '.csv': new Set(['text/csv', 'text/plain', 'application/vnd.ms-excel', 'application/octet-stream']),
  '.json': new Set(['application/json', 'text/json', 'text/plain', 'application/octet-stream']),
};

export function sanitizeUploadName(name) {
  const base = path.basename(String(name || 'artifact'));
  return base.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '') || 'artifact';
}

export function validateUpload(file) {
  if (!file?.buffer?.length) throw new Error('Uploaded file is empty.');
  if (file.buffer.length > MAX_UPLOAD_BYTES) throw new Error(`Files must be ${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024)} MB or smaller.`);
  const extension = path.extname(file.originalname || '').toLowerCase();
  if (!SUPPORTED_EXTENSIONS.has(extension)) throw new Error('Supported files: PDF, DOCX, Markdown, TXT, CSV, and JSON.');
  const mimeType = String(file.mimetype || 'application/octet-stream').toLowerCase();
  if (!ALLOWED_MIME_TYPES[extension].has(mimeType)) throw new Error(`The file type ${mimeType} does not match ${extension}.`);
  return extension;
}

async function extractText(file, extension) {
  if (extension === '.pdf') return String((await pdfParse(file.buffer)).text || '');
  if (extension === '.docx') return String((await mammoth.extractRawText({ buffer: file.buffer })).value || '');
  if (extension === '.pdf') {
    const { default: pdfParse } = await import('pdf-parse/lib/pdf-parse.js');
    return String((await pdfParse(file.buffer)).text || '');
  }
  if (extension === '.docx') {
    const { default: mammoth } = await import('mammoth');
    return String((await mammoth.extractRawText({ buffer: file.buffer })).value || '');
  }
  if (TEXT_EXTENSIONS.has(extension)) {
    const text = file.buffer.toString('utf8').replace(/\u0000/g, '');
    if (extension === '.json') {
      try { return JSON.stringify(JSON.parse(text), null, 2); } catch { throw new Error('The JSON document is not valid JSON.'); }
    }
    return text;
  }
  throw new Error('Unsupported document format.');
}

export async function ingestArtifact({ repository, appId, sessionId, file }) {
  const session = repository.getSession(appId, sessionId);
  const intake = session ? null : repository.getIntake?.(appId, sessionId);
  const owner = session || intake;
  if (!owner) throw new Error('Test design context not found.');
  if (intake) repository.assertIntakeMutable?.(appId, sessionId);
  const existing = repository.listArtifacts(appId, sessionId);
  if (existing.length >= MAX_SESSION_FILES) throw new Error(`A session can contain at most ${MAX_SESSION_FILES} files.`);

  const extension = validateUpload(file);
  const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');
  const duplicate = existing.find(artifact => artifact.sha256 === sha256);
  if (duplicate) return { ...duplicate, duplicate: true };

  const id = crypto.randomUUID();
  const name = sanitizeUploadName(file.originalname);
  const storageDir = path.join(repository.appDir(appId), 'artifacts', sessionId, id);
  fs.mkdirSync(storageDir, { recursive: true });
  const rawPath = path.join(storageDir, name);
  const textPath = path.join(storageDir, 'content.txt');
  fs.writeFileSync(rawPath, file.buffer);

  let extractedText = '';
  let extractionStatus = 'ready';
  let extractionError = null;
  try {
    extractedText = (await extractText(file, extension)).trim();
    if (!extractedText) throw new Error('No readable text was found in this document.');
    fs.writeFileSync(textPath, extractedText, 'utf8');
  } catch (error) {
    extractionStatus = 'failed';
    extractionError = error.message;
  }

  const artifact = {
    id,
    appId,
    sessionId,
    name,
    extension,
    mimeType: file.mimetype || 'application/octet-stream',
    size: file.buffer.length,
    sha256,
    storagePath: path.relative(repository.appDir(appId), rawPath),
    extractedTextPath: extractionStatus === 'ready' ? path.relative(repository.appDir(appId), textPath) : null,
    extractedCharacters: extractedText.length,
    extractionStatus,
    extractionError,
    createdAt: new Date().toISOString(),
  };
  return repository.addArtifact(appId, sessionId, artifact);
}

export function readArtifactText(repository, appId, artifact) {
  if (!artifact?.extractedTextPath) return '';
  const base = path.resolve(repository.appDir(appId));
  const file = path.resolve(base, artifact.extractedTextPath);
  if (!file.startsWith(`${base}${path.sep}`) || !fs.existsSync(file)) return '';
  return fs.readFileSync(file, 'utf8');
}
