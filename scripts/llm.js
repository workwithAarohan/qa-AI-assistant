/**
 * llm.js — Local Ollama provider
 *
 * Returns the response shape expected by existing callers:
 *   { response: { text: () => string } }
 * so existing planning and execution callers remain compatible.
 *
 * Setup:
 *   1. Install Ollama: https://ollama.com
 *   2. Pull the model: ollama pull qwen2.5-coder:3b
 *   3. Ollama runs automatically on http://localhost:11434
 *   No tokens, no API keys, no rate limits.
 *
 * .env keys:
 *   OLLAMA_HOST      — optional, default: http://localhost:11434
 *   OLLAMA_MODEL     — optional, default: qwen2.5-coder:3b
 */

import dotenv from 'dotenv';
dotenv.config();

// ── Ollama setup ───────────────────────────────────────────────────────────────
// Ollama exposes an OpenAI-compatible endpoint — same shape, no auth required.
const OLLAMA_HOST  = (process.env.OLLAMA_HOST  || 'http://localhost:11434').replace(/\/$/, '');
const OLLAMA_MODEL = process.env.OLLAMA_MODEL  || 'qwen2.5-coder:3b';
const OLLAMA_URL   = `${OLLAMA_HOST}/v1/chat/completions`;

// ── Error helpers ──────────────────────────────────────────────────────────────
function isOllamaUnavailable(err) {
  const msg = String(err?.message || '').toLowerCase();
  // Ollama not running, model not pulled, or connection refused
  return msg.includes('econnrefused')
    || msg.includes('fetch failed')
    || msg.includes('failed to fetch')
    || msg.includes('model not found')
    || msg.includes('enotfound')
    || (err?.status === 404);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── Ollama caller ──────────────────────────────────────────────────────────────
// Uses Ollama's OpenAI-compatible /v1/chat/completions endpoint.
// Returns the shape used by existing LLM callers.
async function callOllama(prompt, { timeoutMs = Number(process.env.OLLAMA_TIMEOUT_MS) || 60_000 } = {}) {
  const res = await fetch(OLLAMA_URL, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model:       OLLAMA_MODEL,
      messages:    [{ role: 'user', content: prompt }],
      temperature: 0.1,   // low temp — we always want deterministic JSON back
      stream:      false,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err  = new Error(`Ollama HTTP ${res.status}: ${body.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }

  const json    = await res.json();
  const content = json?.choices?.[0]?.message?.content ?? '';

  if (!content) {
    throw new Error(`Ollama returned empty content (model: ${OLLAMA_MODEL})`);
  }

  return {
    response: { text: () => content },
    _via:     'ollama',
    _model:   OLLAMA_MODEL,
  };
}

async function callOllamaStream(prompt, { onDelta = () => {}, timeoutMs = Number(process.env.OLLAMA_TIMEOUT_MS) || 60_000 } = {}) {
  const res = await fetch(OLLAMA_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.1,
      stream: true,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const error = new Error(`Ollama HTTP ${res.status}: ${body.slice(0, 300)}`);
    error.status = res.status;
    throw error;
  }
  const reader = res.body?.getReader();
  if (!reader) throw new Error('Ollama did not provide a streaming response body.');
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  const consumeLine = line => {
    const payload = line.trim().replace(/^data:\s*/, '');
    if (!payload || payload === '[DONE]') return;
    const json = JSON.parse(payload);
    const delta = json?.choices?.[0]?.delta?.content || '';
    if (!delta) return;
    content += delta;
    onDelta(delta);
  };
  while (true) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) consumeLine(line);
    if (done) {
      if (buffer.trim()) consumeLine(buffer);
      break;
    }
  }
  if (!content) throw new Error(`Ollama returned empty streamed content (model: ${OLLAMA_MODEL})`);
  return {
    response: { text: () => content },
    _via: 'ollama',
    _model: OLLAMA_MODEL,
  };
}

// ── Main export ────────────────────────────────────────────────────────────────
export async function generate(prompt, opts = {}) {
  return generateOllama(prompt, opts);
}

// Explicit local-only entrypoint retained for callers that require Ollama.
export async function generateOllama(prompt, opts = {}) {
  const maxTries = opts.maxAttempts ?? 1;
  const base = opts.baseDelayMs ?? 500;
  for (let attempt = 1; attempt <= maxTries; attempt += 1) {
    try {
      const result = await callOllama(prompt, { timeoutMs: opts.timeoutMs });
      console.log(`[LLM] ✓ Response via Ollama ${OLLAMA_MODEL}`);
      return result;
    } catch (error) {
      if (isOllamaUnavailable(error) || attempt === maxTries) throw error;
      await sleep(Math.pow(2, attempt - 1) * base);
    }
  }
  throw new Error('Ollama did not return a response.');
}

export async function generateStream(prompt, opts = {}) {
  const onDelta = typeof opts.onDelta === 'function' ? opts.onDelta : () => {};
  return callOllamaStream(prompt, { onDelta, timeoutMs: opts.timeoutMs });
}

export default { generate, generateOllama, generateStream };
