// MODEL-01 acceptance test (Enterprise Architecture Blueprint §13): with Ollama unavailable, every
// model caller gets the same clear, typed error from the one gateway (no raw "fetch failed"), a
// cancelled request stays a cancellation, and the chat's friendly-message mapping still matches.
import '../test/helpers/isolatedAppData.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

// A port with nothing listening: take a free one, then close it.
const closedPort = await new Promise((resolve) => {
  const probe = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});
process.env.OLLAMA_URL = `http://127.0.0.1:${closedPort}`;

const { fetchInference, ollamaEndpoint, OLLAMA_UNAVAILABLE } =
  await import('../src/services/inferenceTransport.js');
const ollama = await import('../src/services/ollamaService.js');
const { completeJSON } = await import('../src/ai/llmClient.js');
const { decideNextStep } = await import('../src/agent/agentBrain.js');

const unavailable = (error) => {
  assert.equal(error.code, OLLAMA_UNAVAILABLE);
  assert.equal(error.status, 503);
  assert.match(
    error.message,
    /^Cannot reach Ollama at http:\/\/127\.0\.0\.1:\d+\. Is it running\? Start Ollama, then try again\.$/,
  );
  // The chat route maps this wording to its recoverable "start Ollama" notice (routes/chat.js).
  assert.match(error.message, /Cannot reach Ollama|fetch failed/i);
  return true;
};

test('the gateway builds every endpoint from the one configured local address', () => {
  assert.equal(ollamaEndpoint('/api/chat'), `http://127.0.0.1:${closedPort}/api/chat`);
  assert.equal(ollamaEndpoint('/api/tags'), `http://127.0.0.1:${closedPort}/api/tags`);
});

test('an unreachable runtime is one typed error for inference, discovery and embeddings', async () => {
  const chat = { model: 'qwen2.5:7b', messages: [{ role: 'user', content: 'hi' }], stream: false };
  await assert.rejects(
    fetchInference(ollamaEndpoint('/api/chat'), { method: 'POST', body: JSON.stringify(chat) }),
    unavailable,
  );
  await assert.rejects(ollama.listInstalledModels(), unavailable);
  await assert.rejects(ollama.embed(['a sentence to embed']), unavailable);
});

test('feature modules pass the gateway error through unchanged', async () => {
  await assert.rejects(
    completeJSON({
      model: 'qwen2.5:7b',
      system: 'Return JSON.',
      prompt: '{}',
      signal: AbortSignal.timeout(10_000),
    }),
    unavailable,
  );
  await assert.rejects(
    decideNextStep({ model: 'qwen2.5:7b', goal: 'open notepad', steps: [] }),
    (error) => unavailable(error) && !/\(Cannot reach/.test(error.message),
  );
});

test('a cancelled request stays a cancellation, not an outage', async () => {
  const controller = new AbortController();
  controller.abort(new DOMException('Stopped by the user', 'AbortError'));
  await assert.rejects(
    fetchInference(ollamaEndpoint('/api/chat'), {
      method: 'POST',
      signal: controller.signal,
      body: JSON.stringify({ model: 'qwen2.5:7b', messages: [] }),
    }),
    (error) => error.name === 'AbortError' && error.code !== OLLAMA_UNAVAILABLE,
  );
});

test('requests to any other host are still refused before leaving the machine', async () => {
  await assert.rejects(
    fetchInference('http://example.com/api/chat', { method: 'POST', body: '{"model":"x"}' }),
    { code: 'LOCAL_MODEL_ENDPOINT_REQUIRED' },
  );
});
