// Final UI standard §1 criterion 21 (the agent is a chat, one handler for typed and picked text), 17 (Mock makes no real
// call) and 22 (plain-English step titles). Spec: docs/specs/2026-12-05-chat-agent-driver.md.
// The modules are imported inside each test, so a missing module fails only the tests that need it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(here, 'public/index.html'), 'utf8');

// ---- A tiny fake DOM (the jsonPane.test.js pattern): enough for the chat to mount, render and be clicked. ----
class FakeText {
  constructor(text) { this.nodeType = 3; this.data = String(text); }
  get textContent() { return this.data; }
}
class FakeEl {
  constructor(tag) { this.nodeType = 1; this.tagName = tag.toUpperCase(); this.attrs = new Map(); this.children = []; this.handlers = {}; this.className = ''; this.value = ''; this.hidden = false; this.disabled = false; this.scrollTop = 0; this.scrollHeight = 0; this.dataset = {}; }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  append(...nodes) { for (const n of nodes) if (n !== null && n !== undefined) this.children.push(typeof n === 'string' ? new FakeText(n) : n); }
  appendChild(n) { this.children.push(n); return n; }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); }
  fire(type, ev = {}) { for (const fn of this.handlers[type] || []) fn({ type, preventDefault() {}, ...ev }); }
  click() { this.fire('click'); }
  focus() {}
  get classList() { const el = this; return { add: (c) => { el.className = `${el.className} ${c}`.trim(); }, toggle: () => {}, contains: (c) => el.className.split(/\s+/).includes(c) }; }
  get textContent() { return this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this.children = v === '' ? [] : [new FakeText(v)]; }
  set innerHTML(_) { throw new Error('innerHTML used: text must be rendered as text'); }
  get style() { return { setProperty() {} }; }
}
globalThis.document = { createElement: (t) => new FakeEl(t), createTextNode: (t) => new FakeText(t) };
const all = (node, pred, out = []) => { if (node.nodeType === 1) { if (pred(node)) out.push(node); for (const c of node.children) all(c, pred, out); } return out; };
const buttons = (node) => all(node, (e) => e.tagName === 'BUTTON');

function chatEls() {
  return { messages: new FakeEl('div'), prompt: new FakeEl('textarea'), sendBtn: new FakeEl('button'), chips: new FakeEl('div'), list: new FakeEl('div') };
}

// ---- The page ----
test('the page opens on the chat: it is the first thing in the first column, before Connection', () => {
  const sidebar = html.slice(html.indexOf('<aside class="panel sidebar">'));
  const chatAt = sidebar.indexOf('id="agentChat"');
  const connectionAt = sidebar.indexOf('<h2>Connection</h2>');
  assert.ok(chatAt > 0, 'the chat section #agentChat is in the first column');
  assert.ok(chatAt < connectionAt, 'the chat comes before Connection');
});

test('the type box starts empty: no prefilled prompt', () => {
  const m = html.match(/<textarea id="chatPrompt"[^>]*>([\s\S]*?)<\/textarea>/);
  assert.ok(m, 'the chat textarea is there');
  assert.equal(m[1].trim(), '', 'no prefilled text');
  assert.match(html, /id="chatChips"/, 'a Try one row');
  assert.match(html, /id="chatPromptList"/, 'an All prompts list');
});

// ---- The chat: greeting, chips, list and typed text all go through one ask(text) ----
test('a greeting from the assistant is shown before the first turn, and it says the policy decides', async () => {
  const { mountAgentChat, GREETING } = await import('./public/agentChat.js');
  const els = chatEls();
  mountAgentChat(els, () => {});
  assert.match(els.messages.textContent, /assistant/i);
  assert.equal(els.messages.textContent.includes(GREETING), true);
  assert.match(GREETING, /Privilege/);
  assert.match(GREETING, /policy decides/i);
});

test('a Try one chip sends its text at once through ask(text)', async () => {
  const { mountAgentChat, TRY_ONE } = await import('./public/agentChat.js');
  const els = chatEls();
  const asked = [];
  mountAgentChat(els, (t) => asked.push(t));
  const chips = buttons(els.chips);
  assert.ok(chips.length >= 3, 'at least three chips');
  assert.deepEqual(chips.map((b) => b.textContent), TRY_ONE);
  chips[1].click();
  assert.deepEqual(asked, [TRY_ONE[1]]);
});

test('an All prompts item sends its text at once through ask(text), and the list is grouped', async () => {
  const { mountAgentChat, PROMPTS } = await import('./public/agentChat.js');
  const els = chatEls();
  const asked = [];
  mountAgentChat(els, (t) => asked.push(t));
  const items = buttons(els.list);
  assert.equal(items.length, PROMPTS.length);
  assert.ok(new Set(PROMPTS.map((p) => p.group)).size >= 3, 'grouped');
  items.at(-1).click();
  assert.deepEqual(asked, [PROMPTS.at(-1).text]);
});

test('typed text goes through the same ask(text) on Send and on Ctrl/Cmd+Enter; an empty box sends nothing', async () => {
  const { mountAgentChat } = await import('./public/agentChat.js');
  const els = chatEls();
  const asked = [];
  mountAgentChat(els, (t) => asked.push(t));
  els.prompt.value = '   ';
  els.sendBtn.click();
  assert.deepEqual(asked, []);
  els.prompt.value = '  Show my account balances ';
  els.sendBtn.click();
  assert.deepEqual(asked, ['Show my account balances']);
  assert.equal(els.prompt.value, '', 'the box clears');
  els.prompt.value = 'Search the docs for fees';
  els.prompt.fire('keydown', { key: 'Enter', metaKey: true });
  assert.deepEqual(asked, ['Show my account balances', 'Search the docs for fees']);
});

// ---- caseFor: text to one case, or a question; never a default case ----
test('caseFor reads every offered prompt to a case', async () => {
  const { caseFor, PROMPTS } = await import('./public/agentChat.js');
  for (const p of PROMPTS) {
    const r = caseFor(p.text);
    assert.equal(r.case, p.case, `${p.text} -> ${p.case}`);
  }
});

test('caseFor maps the visitor\'s own words, with the argument the engine needs', async () => {
  const { caseFor } = await import('./public/agentChat.js');
  assert.equal(caseFor('which tools can I use?').case, 'list-tools');
  assert.equal(caseFor('how much money do I have').case, 'balances');
  assert.deepEqual(caseFor('please search the docs for wire transfer limits'), { case: 'search-docs', args: { query: 'wire transfer limits' } });
  assert.deepEqual(caseFor('find "lost card" in the help docs'), { case: 'search-docs', args: { query: 'lost card' } });
  assert.deepEqual(caseFor('Transfer $1,250.50 to my checking account'), { case: 'transfer', args: { amount: 1250.5, to: 'checking' } });
});

test('caseFor asks a question for text it cannot act on, and never falls back to a case', async () => {
  const { caseFor } = await import('./public/agentChat.js');
  for (const t of ['hello', '', '???', 'delete my account', 'what is the weather', 'x'.repeat(500)]) {
    const r = caseFor(t);
    assert.ok(r.question && !r.case, `${JSON.stringify(t.slice(0, 20))} asks`);
  }
  assert.match(caseFor('search the docs').question, /what should I search/i);
  assert.match(caseFor('move money to savings').question, /how much/i);
  assert.match(caseFor('move $500').question, /which account/i);
  assert.match(caseFor('show my balances and search the docs for fees').question, /one at a time/i);
  // Review findings (2026-12-05): word order, a "to" before the verb, and "send"/"wire transfer" that are not a transfer.
  assert.match(caseFor('search the docs for fees and show my balances').question, /one at a time/i);
  assert.deepEqual(caseFor('search the docs for terms and conditions'), { case: 'search-docs', args: { query: 'terms and conditions' } });
  assert.deepEqual(caseFor('I want to move $500 to savings'), { case: 'transfer', args: { amount: 500, to: 'savings' } });
  assert.equal(caseFor('Send me my account balances').case, 'balances');
  assert.ok(caseFor('what are the wire transfer limits?').question, 'a noun is not a transfer');
  assert.ok(!/how much/i.test(caseFor('what are the wire transfer limits?').question));
  const t0 = Date.now();
  assert.ok(caseFor('find '.repeat(20000)).question);
  assert.ok(Date.now() - t0 < 200, 'long input is capped, not slow');
});

// ---- The server: Mock makes no real call; a question runs nothing; steps are plain English and pass the gateway ----
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  s.on('error', reject);
});

// Counts every request. It plays the MCP door (401 with resource metadata) and a model server.
function countingStub() {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    req.resume();
    const base = `http://127.0.0.1:${server.address().port}`;
    res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': `Bearer resource_metadata="${base}/rm"` });
    res.end('{}');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, hits, base: `http://127.0.0.1:${server.address().port}` })));
}

async function withApp(fn, extraEnv = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(here, 'server.js')], {
    cwd: here,
    env: { PATH: process.env.PATH, HOST: '127.0.0.1', PORT: String(port), LAB_ALLOWED_HOSTS: '', HOME: '/nonexistent', ...extraEnv },
    stdio: ['ignore', 'pipe', 'inherit']
  });
  try {
    await new Promise((resolve, reject) => {
      child.once('exit', (code) => reject(new Error(`server exited early: ${code}`)));
      child.stdout.on('data', (d) => { if (String(d).includes('running on')) resolve(); });
    });
    await fn(port);
  } finally {
    child.kill();
  }
}

const post = (port, p, body) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: p, headers: { 'content-type': 'application/json', host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` } }, (res) => {
    let text = '';
    res.on('data', (d) => { text += d; });
    res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode, json }); });
  });
  r.on('error', reject);
  r.end(JSON.stringify(body));
});

const CODE_LIKE = [/^(GET|POST|PUT|PATCH|DELETE)\b/, /^[a-z]+\/[a-z]/i, /\w\(/, /[a-z]_[a-z]/];

test('Mock: a chat turn sends nothing off this machine (no sign-in discovery, no gateway, no model)', async () => {
  const stub = await countingStub();
  try {
    await withApp(async (port) => {
      // A configured door, a client id and a model: on main, the Mock chat goes to the door to discover sign-in.
      const cfg = await post(port, '/api/config', { mcpUrl: `${stub.base}/door/mcp`, clientId: 'demo-client', llmUrl: stub.base, llmModel: 'stub-model' });
      assert.equal(cfg.status, 200);
      for (const prompt of ['List the tools I can use', 'Show my account balances', 'Search the docs for overdraft fees', 'Move $500 to savings', 'hello']) {
        const turn = await post(port, '/api/demo/chat', { prompt });
        assert.equal(turn.status, 200, `${prompt}: ${JSON.stringify(turn.json)}`);
        assert.ok(!turn.json.authUrl, `${prompt}: no sign-in link in Mock`);
      }
      assert.deepEqual(stub.hits, [], 'no request reached the door or the model in Mock');
    });
  } finally { stub.server.close(); }
});

test('Mock: text with nothing to act on gets a question back, runs nothing and records no run', async () => {
  await withApp(async (port) => {
    const turn = await post(port, '/api/demo/chat', { prompt: 'hello there' });
    assert.equal(turn.status, 200);
    assert.ok(turn.json.question, 'a question back');
    assert.equal(turn.json.steps, undefined, 'no steps');
    assert.equal(turn.json.obs, null, 'no run recorded');
  });
});

test('Mock: each case answers from the simulated door with plain-English steps that pass the gateway first', async () => {
  await withApp(async (port) => {
    const seen = {};
    for (const prompt of ['List the tools I can use', 'Show my account balances', 'Search the docs for overdraft fees', 'Move $500 to savings']) {
      const { json } = await post(port, '/api/demo/chat', { prompt });
      assert.equal(json.simulated, true, `${prompt}: marked simulated`);
      assert.ok(json.reply, `${prompt}: a reply`);
      assert.ok(json.obs?.id, `${prompt}: a run is recorded`);
      assert.ok(Array.isArray(json.steps) && json.steps.length >= 2);
      for (const s of json.steps) {
        assert.ok(s.title, 'every step has a title');
        for (const re of CODE_LIKE) assert.ok(!re.test(s.title), `${prompt}: "${s.title}" reads as code (${re})`);
        assert.ok(s.call, `${prompt}: "${s.title}" shows its call or says why there is none`);
      }
      assert.equal(json.steps[0].from, 'agent');
      assert.equal(json.steps[0].to, 'gateway', 'the first hop goes agent -> gateway, never agent -> tool');
      assert.ok(!json.steps.some((s) => s.from === 'agent' && s.to === 'tool'), 'no agent -> tool hop');
      seen[json.case] = json;
    }
    assert.equal(seen.transfer.status, 403, 'the simulated policy refuses moving money');
    assert.match(seen.transfer.reply, /refused/i);
    assert.ok(!/moved \$500|done/i.test(seen.transfer.reply.replace(/nothing was moved/i, '')), 'a refusal never reads as done');
    assert.equal(seen.balances.status, 200);
    assert.match(seen['search-docs'].reply, /overdraft/i);
    assert.equal(seen['list-tools'].tools, undefined, 'Mock never overwrites the real tool list');
    // The run record says the gateway refused the transfer: the refusal is on the gateway layer, and no resource row exists.
    const rec = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: `/api/run-record?runId=${seen.transfer.obs.id}`, headers: { host: `127.0.0.1:${port}` } }, (res) => {
        let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve(JSON.parse(t)));
      }).on('error', reject);
    });
    const rows = (layer) => rec.record.rows.filter((r) => r.layer === layer);
    assert.ok(rows('gateway').some((r) => r.outcome === 'refused'), 'the gateway layer holds the refusal');
    assert.ok(!rows('resource').some((r) => r.outcome === 'refused'), 'the tool server never refused: it was never reached');
  });
});

test('Real: the chat still takes the real path (sign-in discovery at the configured door)', async () => {
  const stub = await countingStub();
  try {
    await withApp(async (port) => {
      await post(port, '/api/config', { mcpUrl: `${stub.base}/door/mcp`, clientId: 'demo-client', llmUrl: `${stub.base}/llm/custom/v1`, llmModel: 'stub-model' });
      const mode = await post(port, '/api/mode', { source: 'real' });
      assert.equal(mode.status, 200, JSON.stringify(mode.json));
      await post(port, '/api/demo/chat', { prompt: 'hello there' });
      assert.ok(stub.hits.length > 0, 'Real reaches the configured door');
    }, { LLM_API_KEY: 'test-only-not-a-key' });
  } finally { stub.server.close(); }
});
