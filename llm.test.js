import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLlmRequest, readLlmReply, llmPath, llmDefaults } from './llm.js';

const msgs = [{ role: 'user', content: 'hi' }];

test('default Ollama URL keeps the native /api/chat request and no auth header', () => {
  const r = buildLlmRequest({ llmUrl: 'http://127.0.0.1:11434', llmModel: 'llama3.2:1b' }, msgs);
  assert.equal(r.url, 'http://127.0.0.1:11434/api/chat');
  assert.equal(r.init.headers.Authorization, undefined);
  assert.deepEqual(JSON.parse(r.init.body), { model: 'llama3.2:1b', stream: false, messages: msgs });
});

test('a Privilege lane URL is called OpenAI-compatibly with the bearer key', () => {
  const r = buildLlmRequest({ llmUrl: 'https://gw.example/llm/custom/v1/', llmModel: 'llama.cpp' }, msgs, 'sk-test');
  assert.equal(r.url, 'https://gw.example/llm/custom/v1/chat/completions');
  assert.equal(r.init.headers.Authorization, 'Bearer sk-test');
  assert.equal(JSON.parse(r.init.body).model, 'llama.cpp');
});

test('a lane URL without /v1 gets /v1 added', () => {
  const r = buildLlmRequest({ llmUrl: 'https://gw.example/llm/custom', llmModel: 'm' }, msgs);
  assert.equal(r.url, 'https://gw.example/llm/custom/v1/chat/completions');
});

test('readLlmReply reads Ollama, OpenAI-compatible and legacy shapes, and never throws', () => {
  assert.equal(readLlmReply({ message: { content: 'a' } }), 'a');
  assert.equal(readLlmReply({ choices: [{ message: { content: 'b' } }] }), 'b');
  assert.equal(readLlmReply({ response: 'c' }), 'c');
  assert.equal(readLlmReply({}), '');
  assert.equal(readLlmReply(null), '');
});

test('llmPath names the governed path and flags the direct one', () => {
  assert.match(llmPath('https://gw.example/llm/custom/v1'), /PRIVILEGE/);
  assert.match(llmPath('http://127.0.0.1:11434'), /NOT governed/);
});

// Real chat reply (spec docs/specs/2026-12-05-chat-agent-driver.md): the run's facts; the model only picks, from the gateway's list.
test('realReply states what the gateway listed and what the model picked, never the model\'s prose', async () => {
  const { realReply, pickedTools } = await import('./llm.js');
  const tools = [{ name: 'get_balance' }, { name: 'search_docs' }];
  assert.deepEqual(pickedTools(tools, [{ name: 'get_balance' }, 'search_docs', { name: 'invented_tool' }, null, 7]), ['get_balance', 'search_docs']);
  assert.equal(realReply(tools, ['get_balance'], true), 'The gateway lists 2 tools you can use. The model picked get_balance for this request. Nothing was called.');
  assert.match(realReply(tools, [], true), /picked none of them/);
  assert.match(realReply(tools, [], false), /no usable pick/);
  assert.match(realReply([{ name: 'x' }], [], false), /lists 1 tool you/);
});

test('llmDefaults: Polaris settings win over the hosted lane, with the Polaris model', () => {
  const env = {
    POLARIS_LLM_BASE_URL: 'https://gw.example/llm/custom/v1/', POLARIS_LLM_VIRTUAL_KEY: 'pol-key', POLARIS_LLM_MODEL: 'anthropic.Polaris.Model.Smart.High',
    HOSTED_LLM_GATEWAY_URL: 'https://gw.example', HOSTED_LLM_VIRTUAL_KEY: 'hosted-key',
  };
  assert.deepEqual(llmDefaults(env), { apiKey: 'pol-key', llmUrl: 'https://gw.example/llm/custom/v1', llmModel: 'anthropic.Polaris.Model.Smart.High', source: 'polaris' });
  const noModel = llmDefaults({ ...env, POLARIS_LLM_MODEL: '' });
  assert.equal(noModel.llmModel, 'anthropic.Polaris.Model.Smart.Medium');
  // The default URL then builds the gateway's chat completions route.
  assert.equal(buildLlmRequest({ llmUrl: noModel.llmUrl, llmModel: noModel.llmModel }, msgs, noModel.apiKey).url, 'https://gw.example/llm/custom/v1/chat/completions');
});

test('llmDefaults: without Polaris the hosted lane and Ollama defaults are unchanged; LLM_API_KEY still wins', () => {
  assert.deepEqual(llmDefaults({ HOSTED_LLM_GATEWAY_URL: 'https://gw.example/', HOSTED_LLM_VIRTUAL_KEY: 'hosted-key' }),
    { apiKey: 'hosted-key', llmUrl: 'https://gw.example/llm/custom/v1', llmModel: 'llama3.2:1b', source: 'hosted' });
  assert.deepEqual(llmDefaults({}), { apiKey: '', llmUrl: 'http://127.0.0.1:11434', llmModel: 'llama3.2:1b', source: 'local' });
  const explicit = llmDefaults({ LLM_API_KEY: 'mine', POLARIS_LLM_BASE_URL: 'https://gw.example/llm/custom/v1', POLARIS_LLM_VIRTUAL_KEY: 'pol-key', HOSTED_LLM_GATEWAY_URL: 'https://gw.example' });
  assert.equal(explicit.apiKey, 'mine');
  assert.equal(explicit.source, 'hosted');
  // Only one of the two Polaris settings is not Polaris.
  assert.equal(llmDefaults({ POLARIS_LLM_BASE_URL: 'https://gw.example/llm/custom/v1' }).source, 'local');
});
