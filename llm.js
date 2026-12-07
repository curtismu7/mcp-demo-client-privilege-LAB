// How the demo client talks to its LLM: Ollama's native /api/chat by default, an
// OpenAI-compatible call when the URL is a PingOne Agent Privilege LLM lane
// (<gateway>/llm/<provider>[/v1]). The virtual key comes from the environment, never
// from the UI config, so it cannot be echoed back to the browser.
const isLane = (url) => /\/llm\//.test(url || '');

export function llmPath(llmUrl) {
  return isLane(llmUrl) ? 'PRIVILEGE' : 'direct (NOT governed by Privilege)';
}

// The LLM defaults from the environment (spec AI-DEMO-Standalone docs/specs/2026-12-07-chat-agent-polaris.md):
// an explicit LLM_API_KEY keeps the hosted lane as before; otherwise Polaris through the Privilege gateway
// (key lab-polaris-llm-key) when both POLARIS_LLM_* settings are set; otherwise the hosted lane
// (HOSTED_LLM_*); otherwise local Ollama. The key stays in the server; the UI only sees URL and model.
export const POLARIS_DEFAULT_MODEL = 'anthropic.Polaris.Model.Smart.Medium';
export function llmDefaults(env = {}) {
  const v = (k) => String(env[k] ?? '').trim();
  const trim = (u) => u.replace(/\/+$/, '');
  if (!v('LLM_API_KEY') && v('POLARIS_LLM_BASE_URL') && v('POLARIS_LLM_VIRTUAL_KEY')) {
    return { apiKey: v('POLARIS_LLM_VIRTUAL_KEY'), llmUrl: trim(v('POLARIS_LLM_BASE_URL')), llmModel: v('POLARIS_LLM_MODEL') || POLARIS_DEFAULT_MODEL, source: 'polaris' };
  }
  const apiKey = v('LLM_API_KEY') || v('HOSTED_LLM_VIRTUAL_KEY');
  if (v('HOSTED_LLM_GATEWAY_URL')) return { apiKey, llmUrl: `${trim(v('HOSTED_LLM_GATEWAY_URL'))}/llm/custom/v1`, llmModel: 'llama3.2:1b', source: 'hosted' };
  return { apiKey, llmUrl: 'http://127.0.0.1:11434', llmModel: 'llama3.2:1b', source: 'local' };
}

export function buildLlmRequest({ llmUrl, llmModel }, messages, apiKey = '') {
  const base = String(llmUrl).replace(/\/+$/, '');
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const body = JSON.stringify({ model: llmModel, stream: false, messages });
  if (isLane(base) || /\/v1$/.test(base)) {
    const root = /\/v1$/.test(base) ? base : `${base}/v1`;
    return { url: `${root}/chat/completions`, init: { method: 'POST', headers, body } };
  }
  return { url: `${base}/api/chat`, init: { method: 'POST', headers, body } };
}

export function readLlmReply(json) {
  return json?.message?.content || json?.choices?.[0]?.message?.content || json?.response || '';
}

// The Real chat reply (spec docs/specs/2026-12-05-chat-agent-driver.md): the run's own facts. The model only picks tools,
// and only a name the gateway listed counts as a pick (a model may answer with objects or bare names).
export function pickedTools(tools, suggestions) {
  const listed = new Set((tools || []).map((t) => t.name));
  const names = (Array.isArray(suggestions) ? suggestions : []).map((s) => (typeof s === 'string' ? s : s?.name));
  return [...new Set(names.filter((n) => typeof n === 'string' && listed.has(n)))];
}

export function realReply(tools, picked, routed) {
  const n = (tools || []).length;
  const listed = `The gateway lists ${n} ${n === 1 ? 'tool' : 'tools'} you can use.`;
  if (!routed) return `${listed} The model gave no usable pick, so nothing was chosen or called.`;
  if (!picked.length) return `${listed} The model picked none of them for this request. Nothing was called.`;
  return `${listed} The model picked ${picked.join(', ')} for this request. Nothing was called.`;
}
