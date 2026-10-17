import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { generate } from '../../scripts/llm.js';

test('the default LLM entrypoint uses Ollama only', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), body: JSON.parse(options.body) });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'local response' } }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  try {
    const result = await generate('test prompt', { maxAttempts: 1 });
    assert.equal(result.response.text(), 'local response');
    assert.equal(result._via, 'ollama');
    assert.equal(requests.length, 1);
    assert.match(requests[0].url, /localhost:11434\/v1\/chat\/completions$/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('LLM provider module has no Gemini SDK or provider path', () => {
  const source = fs.readFileSync(new URL('../../scripts/llm.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /GoogleGenerativeAI|generateContentStream|generateContent\(|GEMINI_API_KEY|gemini-2/i);
  const agent = fs.readFileSync(new URL('../../scripts/agent.js', import.meta.url), 'utf8');
  assert.doesNotMatch(agent, /@google\/generative-ai|GoogleGenerativeAI/);
});
