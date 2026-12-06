import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { cimdClientIdUrl, clientDocument, serverSupportsCimd, setupGuideUrl } from './cimd.js';
import { labAllowedHosts } from './safety.js';
import { createFlow, redactBody, redactValue } from './flow.js';
import { isPlaceholderMcpUrl } from './public/mcpUrlCheck.js';

// Example names only (.example); the real lab name lives in docker-compose.yml.
const LAB = 'lab.example';
const hosted = labAllowedHosts(LAB);
const loopbackOnly = labAllowedHosts('');

test('the document URL is https on the lab host and null without one', () => {
  assert.equal(cimdClientIdUrl(hosted), 'https://lab.example/client.json');
  assert.equal(cimdClientIdUrl(loopbackOnly), null);
  assert.equal(cimdClientIdUrl(labAllowedHosts('localhost')), null);
  assert.equal(cimdClientIdUrl(labAllowedHosts('127.0.0.1')), null);
});

test('the document names its own URL, one https redirect, and holds no secret', () => {
  const doc = clientDocument(hosted);
  assert.equal(doc.client_id, cimdClientIdUrl(hosted));
  assert.deepEqual(doc.redirect_uris, ['https://lab.example/auth/callback']);
  assert.equal(doc.token_endpoint_auth_method, 'none');
  assert.ok(!Object.keys(doc).some((k) => /secret|jwks|password/i.test(k)));
  assert.equal(clientDocument(loopbackOnly), null);
});

test('a server counts as CIMD-capable only with the flag true and "none" allowed', () => {
  const ok = { client_id_metadata_document_supported: true, token_endpoint_auth_methods_supported: ['client_secret_post', 'none'] };
  assert.equal(serverSupportsCimd(ok), true);
  assert.equal(serverSupportsCimd({ ...ok, client_id_metadata_document_supported: false }), false);
  assert.equal(serverSupportsCimd({ ...ok, client_id_metadata_document_supported: 'true' }), false);
  assert.equal(serverSupportsCimd({ ...ok, token_endpoint_auth_methods_supported: ['client_secret_post'] }), false);
  assert.equal(serverSupportsCimd({ client_id_metadata_document_supported: true }), false);
  assert.equal(serverSupportsCimd(null), false);
});

// End to end: the real server against an in-process stub authorization server.
const here = path.dirname(fileURLToPath(import.meta.url));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  s.on('error', reject);
});

// Stub: a 401 MCP endpoint, resource metadata, AS metadata (CIMD flag on or off) and a /register counter.
function stubAs(cimd, { acceptAll = false, bodyUris = false } = {}) {
  const calls = { register: 0 };
  const server = http.createServer((req, res) => {
    const base = `http://127.0.0.1:${server.address().port}`;
    const send = (code, body, headers = {}) => {
      res.writeHead(code, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    // The real gateway puts authorization_uri and token_uri in the 401 body as well as naming its resource metadata.
    if (req.url === '/door/mcp') return send(401, bodyUris ? { error: 'unauthorized', authorization_uri: `${base}/as/authorize`, token_uri: `${base}/as/token` } : {}, { 'www-authenticate': `Bearer resource_metadata="${base}/rm"` });
    if (req.url === '/rm') return send(200, { authorization_servers: [`${base}/as`] });
    if (req.url === '/as/.well-known/oauth-authorization-server') {
      return send(200, {
        authorization_endpoint: `${base}/as/authorize`,
        token_endpoint: `${base}/as/token`,
        registration_endpoint: `${base}/as/register`,
        token_endpoint_auth_methods_supported: ['client_secret_post', 'none'],
        ...(cimd ? { client_id_metadata_document_supported: true } : {})
      });
    }
    if (req.url.startsWith('/as/authorize')) {
      const q = new URL(req.url, base).searchParams;
      if (acceptAll) { res.writeHead(302, { location: 'https://signin.example/' }); return res.end(); }
      if (String(q.get('redirect_uri')).includes('evil')) { res.writeHead(400, { 'content-type': 'text/html' }); return res.end('<style>.x{color:red}</style><h1>redirect_uri is not registered for this client</h1>'); }
      if (String(q.get('client_id')).includes('example.com')) { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end('This client is not approved for use here. The document is not listed for this tenant.'); }
      res.writeHead(302, { location: 'https://signin.example/' }); return res.end();
    }
    if (req.url === '/as/register' && req.method === 'POST') {
      calls.register += 1;
      req.resume();
      return send(201, { client_id: 'registered-id', redirect_uris: ['http://127.0.0.1/cb'] });
    }
    return send(404, {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, calls, base: `http://127.0.0.1:${server.address().port}` })));
}

async function withApp(labHosts, fn, extraEnv = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(here, 'server.js')], {
    env: { PATH: process.env.PATH, HOST: '127.0.0.1', PORT: String(port), LAB_ALLOWED_HOSTS: labHosts, HOME: '/nonexistent', ...extraEnv },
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

// A same-origin request as the browser would send it. Behind the ingress the Host is the bare lab name
// and the origin comes from the forwarded headers; on loopback the Origin must equal the Host.
// (Node's fetch cannot set Host, so use http.request, as safety.test.js does.)
const LAB_VIA_INGRESS = { host: LAB, 'x-forwarded-host': LAB, 'x-forwarded-proto': 'https', origin: `https://${LAB}` };
const call = (port, method, p, body, viaLab = false) => new Promise((resolve, reject) => {
  const headers = viaLab ? LAB_VIA_INGRESS : { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` };
  const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
    let text = '';
    res.on('data', (d) => { text += d; });
    res.on('end', () => resolve({ status: res.statusCode, json: async () => JSON.parse(text) }));
  });
  r.on('error', reject);
  r.end(body === undefined ? undefined : JSON.stringify(body));
});

test('hosted build serves its document and a CIMD server gets it as client_id with no registration', async () => {
  const stub = await stubAs(true);
  try {
    await withApp(LAB, async (port) => {
      const doc = await call(port, 'GET', '/client.json', undefined, true);
      assert.equal(doc.status, 200);
      assert.equal((await doc.json()).client_id, 'https://lab.example/client.json');

      assert.equal((await call(port, 'POST', '/api/config', { mcpUrl: `${stub.base}/door/mcp`, clientId: '' }, true)).status, 200);
      const start = await call(port, 'POST', '/api/auth/start', undefined, true);
      assert.equal(start.status, 200);
      const body = await start.json();
      assert.equal(body.clientIdentity, 'cimd');
      assert.equal(body.clientId, 'https://lab.example/client.json');
      const authUrl = new URL(body.authUrl);
      assert.equal(authUrl.searchParams.get('client_id'), 'https://lab.example/client.json');
      assert.equal(authUrl.searchParams.get('redirect_uri'), 'https://lab.example/auth/callback');
      assert.equal(stub.calls.register, 0, 'CIMD means no registration call');
    });
  } finally {
    stub.server.close();
  }
});

test('a server without CIMD still gets dynamic registration', async () => {
  const stub = await stubAs(false);
  try {
    await withApp(LAB, async (port) => {
      await call(port, 'POST', '/api/config', { mcpUrl: `${stub.base}/door/mcp`, clientId: '' }, true);
      const body = await (await call(port, 'POST', '/api/auth/start', undefined, true)).json();
      assert.equal(body.clientIdentity, 'dcr');
      assert.equal(body.clientId, 'registered-id');
      assert.equal(stub.calls.register, 1);
    });
  } finally {
    stub.server.close();
  }
});

test('the loopback build has no public document, so it registers even with a CIMD server', async () => {
  const stub = await stubAs(true);
  try {
    await withApp('', async (port) => {
      assert.equal((await call(port, 'GET', '/client.json')).status, 404);
      await call(port, 'POST', '/api/config', { mcpUrl: `${stub.base}/door/mcp`, clientId: '' });
      const body = await (await call(port, 'POST', '/api/auth/start')).json();
      assert.equal(body.clientIdentity, 'dcr');
      assert.equal(stub.calls.register, 1);
    });
  } finally {
    stub.server.close();
  }
});

test('a Client ID you type is kept and no document or registration is used', async () => {
  const stub = await stubAs(true);
  try {
    await withApp(LAB, async (port) => {
      await call(port, 'POST', '/api/config', { mcpUrl: `${stub.base}/door/mcp`, clientId: 'typed-id' }, true);
      const body = await (await call(port, 'POST', '/api/auth/start', undefined, true)).json();
      assert.equal(body.clientIdentity, 'manual');
      assert.equal(body.clientId, 'typed-id');
      assert.equal(stub.calls.register, 0);
    });
  } finally {
    stub.server.close();
  }
});

test('the setup guide link is an https address from SETUP_GUIDE_URL, or nothing', () => {
  assert.equal(setupGuideUrl({ SETUP_GUIDE_URL: 'https://docs.example/guide' }), 'https://docs.example/guide');
  assert.equal(setupGuideUrl({ SETUP_GUIDE_URL: '  https://docs.example/guide  ' }), 'https://docs.example/guide');
  assert.equal(setupGuideUrl({}), null);
  assert.equal(setupGuideUrl({ SETUP_GUIDE_URL: '' }), null);
  assert.equal(setupGuideUrl({ SETUP_GUIDE_URL: 'http://docs.example/guide' }), null);
  assert.equal(setupGuideUrl({ SETUP_GUIDE_URL: 'javascript:alert(1)' }), null);
  assert.equal(setupGuideUrl({ SETUP_GUIDE_URL: 'not a url' }), null);
});

test('/api/info carries the setup guide link only when it is set to https', async () => {
  await withApp('', async (port) => {
    assert.equal((await (await call(port, 'GET', '/api/info')).json()).setupGuideUrl, 'https://docs.example/guide');
  }, { SETUP_GUIDE_URL: 'https://docs.example/guide' });
  await withApp('', async (port) => {
    assert.equal((await (await call(port, 'GET', '/api/info')).json()).setupGuideUrl, null);
  });
  await withApp('', async (port) => {
    assert.equal((await (await call(port, 'GET', '/api/info')).json()).setupGuideUrl, null);
  }, { SETUP_GUIDE_URL: 'javascript:alert(1)' });
});

test('the page has a hidden Setup guide link that is shown only from /api/info', async () => {
  await withApp('', async (port) => {
    const html = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/', headers: { host: `127.0.0.1:${port}` } }, (res) => {
        let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve(t));
      }).on('error', reject);
    });
    assert.match(html, /id="guide-link"[^>]*style="display:none;"[^>]*>Setup guide</);
    assert.match(html, /info\.setupGuideUrl/);
  });
});

test('/api/state tells the walkthrough how the client identified itself, and the document URL', async () => {
  const stub = await stubAs(true);
  try {
    await withApp(LAB, async (port) => {
      assert.equal((await (await call(port, 'GET', '/api/state', undefined, true)).json()).walk.identity, null);
      await call(port, 'POST', '/api/config', { mcpUrl: `${stub.base}/door/mcp`, clientId: '' }, true);
      await call(port, 'POST', '/api/auth/start', undefined, true);
      const state = await (await call(port, 'GET', '/api/state', undefined, true)).json();
      assert.deepEqual(state.walk, { discovered: true, serverCimd: true, identity: 'cimd', redirectUri: 'https://lab.example/auth/callback' });
      assert.equal(state.cimdDocumentUrl, 'https://lab.example/client.json');
    });
  } finally {
    stub.server.close();
  }
});

test('the refusal probes ask the door and report what it says; no document means 409', async () => {
  const stub = await stubAs(true);
  try {
    await withApp(LAB, async (port) => {
      await call(port, 'POST', '/api/config', { mcpUrl: `${stub.base}/door/mcp`, clientId: '' }, true);
      const res = await call(port, 'POST', '/api/cimd/refusals', undefined, true);
      assert.equal(res.status, 200);
      const { results } = await res.json();
      assert.deepEqual(results.map((r) => [r.id, r.status, r.refused]), [['wrong-redirect', 400, true], ['not-listed', 400, true]]);
      assert.match(results[0].message, /redirect_uri is not registered/);
      assert.ok(!/color:red/.test(results[0].message), 'style contents must not leak into the message');
      assert.match(results[1].message, /not listed/);
    });
    await withApp('', async (port) => {
      assert.equal((await call(port, 'POST', '/api/cimd/refusals')).status, 409);
    });
  } finally {
    stub.server.close();
  }
});

test('the page has the six numbered steps, the vertical reel, a persistent step-detail panel and the raw events folded away', async () => {
  await withApp('', async (port) => {
    const get = (p) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: p, headers: { host: `127.0.0.1:${port}` } }, (res) => {
        let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve({ status: res.statusCode, text: t }));
      }).on('error', reject);
    });
    const html = (await get('/')).text;
    assert.equal((html.match(/class="st-n"/g) || []).length, 6, 'six numbered steps');
    for (const id of ['stepper', 'reelStatus', 'reel', 'reelRun', 'reelSpeed', 'stepDetail']) assert.match(html, new RegExp(`id="${id}"`));
    assert.ok(!html.includes('id="flowChat"'), 'the per-hop narration bubbles are gone: the reel plus the step-detail panel carry the run');
    assert.match(html, /<details class="raw">\s*<summary>Raw events<\/summary>\s*<pre id="eventLog"/, 'the raw dump is folded away, not the main view');
    assert.ok(!html.includes('Live Relay'), 'the old dump heading is gone');
    assert.equal((await get('/flow.js')).status, 200);
    assert.equal((await get('/walkthrough.js')).status, 404, 'the six-card walkthrough is gone');
  });
});

test('a gateway that does NOT refuse is reported as not refused', async () => {
  const stub = await stubAs(true, { acceptAll: true });
  try {
    await withApp(LAB, async (port) => {
      await call(port, 'POST', '/api/config', { mcpUrl: `${stub.base}/door/mcp`, clientId: '' }, true);
      const { results } = await (await call(port, 'POST', '/api/cimd/refusals', undefined, true)).json();
      assert.deepEqual(results.map((r) => [r.status, r.refused]), [[302, false], [302, false]]);
    });
  } finally {
    stub.server.close();
  }
});

test('the page hides the placeholder address, explains the empty client ID, and keeps the chat model apart', async () => {
  await withApp('', async (port) => {
    const html = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/', headers: { host: `127.0.0.1:${port}` } }, (res) => {
        let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve(t));
      }).on('error', reject);
    });
    assert.ok(!/\.invalid/.test(html), 'no .invalid host text in the page');
    assert.match(html, /id="mcpUrl" placeholder="Paste the door address/);
    assert.match(html, /Not needed with CIMD/);
    assert.match(html, /<details class="chat-model">\s*<summary>Chat model \(not part of sign-in\)/);
  });
});

test('the banner says the chat is simulated in Mock and the sign-in is not, and the header has no stray logo letter', async () => {
  await withApp('', async (port) => {
    const html = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/', headers: { host: `127.0.0.1:${port}` } }, (res) => {
        let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve(t));
      }).on('error', reject);
    });
    assert.ok(!html.includes('SIMULATED, MOCK'), 'the old banner wording must be gone');
    assert.equal((html.match(/MOCK mode: the chat is simulated by this lab \(no model, no gateway call, nothing leaves this machine\)\. The Connection panel's sign-in/g) || []).length, 2, 'static markup and the script text');
    assert.ok(!html.includes('only the chat model is simulated'), 'the old Mock wording (untrue since the chat went model-free) is gone');
    assert.match(html, /REAL mode: the chat signs in and lists tools/);
    assert.ok(!html.includes('shell-logo'));
    assert.match(html, /<span class="shell-brand">MCP Privilege Demo Chat<\/span>/);
  });
});

test('a door whose 401 body already names the sign-in endpoints is still checked for CIMD support', async () => {
  const stub = await stubAs(true, { bodyUris: true });
  try {
    await withApp(LAB, async (port) => {
      await call(port, 'POST', '/api/config', { mcpUrl: `${stub.base}/door/mcp`, clientId: '' }, true);
      const res = await call(port, 'POST', '/api/auth/start', undefined, true);
      const body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
      assert.equal(body.clientIdentity, 'cimd');
      assert.equal(body.clientId, 'https://lab.example/client.json');
      assert.equal(stub.calls.register, 0);
    });
  } finally {
    stub.server.close();
  }
});

test('a door with endpoints in the 401 body but no CIMD still gets dynamic registration', async () => {
  const stub = await stubAs(false, { bodyUris: true });
  try {
    await withApp(LAB, async (port) => {
      await call(port, 'POST', '/api/config', { mcpUrl: `${stub.base}/door/mcp`, clientId: '' }, true);
      const body = await (await call(port, 'POST', '/api/auth/start', undefined, true)).json();
      assert.equal(body.clientIdentity, 'dcr');
      assert.equal(stub.calls.register, 1);
    });
  } finally {
    stub.server.close();
  }
});

test('the shipped placeholder MCP address counts as nothing to ask, a real gateway does not', () => {
  assert.equal(isPlaceholderMcpUrl('https://mcp-gateway.example.invalid/mcp/'), true);
  assert.equal(isPlaceholderMcpUrl('http://x.invalid'), true);
  assert.equal(isPlaceholderMcpUrl(''), true);
  assert.equal(isPlaceholderMcpUrl('not a url'), true);
  assert.equal(isPlaceholderMcpUrl('https://gateway.example.com/door/mcp/'), false);
  assert.equal(isPlaceholderMcpUrl('http://127.0.0.1:6970/door/mcp/'), false);
});

test('the page has one visible title that says what it does, and the auto-refresh skips the placeholder', async () => {
  await withApp('', async (port) => {
    const get = (p) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: p, headers: { host: `127.0.0.1:${port}` } }, (res) => {
        let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve(t));
      }).on('error', reject);
    });
    const html = await get('/');
    assert.equal((html.match(/<h1[\s>]/g) || []).length, 1, 'exactly one h1');
    assert.ok(!/<h1 class="visually-hidden"/.test(html), 'the title is visible');
    assert.match(html, /<h1 id="pageTitle">Sign in to a Privilege-protected MCP server with a document URL/);
    assert.match(html, /class="page-lead"/);
    const js = await get('/app.js');
    assert.match(js, /isPlaceholderMcpUrl\(els\.mcpUrl\.value\)/);
  });
});

test('the flow record numbers hops, keeps order, and upserts one hop per kind', () => {
  const f = createFlow();
  f.add({ kind: 'door', title: 'a' }); f.add({ kind: 'metadata', title: 'b' }); f.upsert('tools', { title: 'c', fact: '1 tool' });
  f.upsert('tools', { title: 'c', fact: '3 tools' });
  assert.deepEqual(f.list().map((h) => [h.n, h.kind]), [[1, 'door'], [2, 'metadata'], [3, 'tools']]);
  assert.equal(f.list()[2].fact, '3 tools', 'upsert replaces, it does not add a frame every poll');
  f.add({ kind: 'refuse-x' }); f.removeKinds(['metadata']);
  assert.deepEqual(f.list().map((h) => [h.n, h.kind]), [[1, 'door'], [2, 'tools'], [3, 'refuse-x']], 'renumbered after removal');
  f.reset(); assert.deepEqual(f.list(), []);
  const small = createFlow(2); small.add({ kind: 'a' }); small.add({ kind: 'b' }); small.add({ kind: 'c' });
  assert.deepEqual(small.list().map((h) => h.kind), ['b', 'c'], 'bounded');
});

test('Reset clears the run and the sign-in, keeps the settings, and the page has the button', async () => {
  const stub = await stubAs(true);
  try {
    await withApp(LAB, async (port) => {
      await call(port, 'POST', '/api/config', { mcpUrl: `${stub.base}/door/mcp`, clientId: '', llmModel: 'keep-me' }, true);
      await call(port, 'POST', '/api/auth/start', undefined, true);
      let st = await (await call(port, 'GET', '/api/state', undefined, true)).json();
      assert.ok(st.flow.length > 0, 'a run exists before the reset');
      assert.equal(st.config.clientId, 'https://lab.example/client.json');
      const r = await call(port, 'POST', '/api/reset', {}, true);
      assert.equal(r.status, 200);
      st = await (await call(port, 'GET', '/api/state', undefined, true)).json();
      assert.deepEqual(st.flow, []);
      assert.equal(st.oauth.authenticated, false);
      assert.deepEqual(st.tools, []);
      assert.equal(st.config.clientId, '', 'the document address the sign-in filled in is cleared');
      assert.equal(st.config.mcpUrl, `${stub.base}/door/mcp`, 'settings are kept');
      assert.equal(st.config.llmModel, 'keep-me');
      const html = await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: '/', headers: { host: `127.0.0.1:${port}` } }, (res) => {
          let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve(t));
        }).on('error', reject);
      });
      assert.match(html, /id="reelReset"[^>]*>Reset</);
    });
  } finally {
    stub.server.close();
  }
});

test('a sign-in start records the hops in order, for the chat and the reel, and the refusals add two more', async () => {
  const stub = await stubAs(true, { bodyUris: true });
  try {
    await withApp(LAB, async (port) => {
      assert.deepEqual((await (await call(port, 'GET', '/api/state', undefined, true)).json()).flow, []);
      await call(port, 'POST', '/api/config', { mcpUrl: `${stub.base}/door/mcp`, clientId: '' }, true);
      await call(port, 'POST', '/api/auth/start', undefined, true);
      let flow = (await (await call(port, 'GET', '/api/state', undefined, true)).json()).flow;
      assert.deepEqual(flow.map((h) => [h.n, h.kind, h.step, h.lane]), [[1, 'doc', 1, 'client'], [2, 'door', 3, 'client'], [3, 'resource-metadata', 3, 'gateway'], [4, 'as-metadata', 3, 'gateway'], [5, 'identity', 3, 'client'], [6, 'signin-start', 3, 'idp']]);
      assert.equal(flow[1].status, '401');
      assert.match(flow[3].say, /accepts a document URL as client ID/);
      assert.match(flow[4].say, /Nothing to register/);
      for (const h of flow) assert.ok(h.title && h.fact && h.say && h.status, `hop ${h.kind} has everything the chat and the reel draw`);
      await call(port, 'POST', '/api/cimd/refusals', undefined, true);
      flow = (await (await call(port, 'GET', '/api/state', undefined, true)).json()).flow;
      assert.deepEqual(flow.slice(6).map((h) => [h.kind, h.step, h.status, h.tone]), [['refuse-wrong-redirect', 6, 'Refused 400', 'ok'], ['refuse-not-listed', 6, 'Refused 400', 'ok']]);
      await call(port, 'POST', '/api/cimd/refusals', undefined, true);
      assert.equal((await (await call(port, 'GET', '/api/state', undefined, true)).json()).flow.length, 8, 'running the probe again replaces, it does not stack');
      await call(port, 'POST', '/api/auth/start', undefined, true);
      assert.equal((await (await call(port, 'GET', '/api/state', undefined, true)).json()).flow.length, 6, 'a new sign-in starts a new run');
    });
  } finally {
    stub.server.close();
  }
});

test('every API-call hop carries its real request and response for the pop-out box', async () => {
  const stub = await stubAs(true, { bodyUris: true });
  try {
    await withApp(LAB, async (port) => {
      await call(port, 'POST', '/api/config', { mcpUrl: `${stub.base}/door/mcp`, clientId: '' }, true);
      await call(port, 'POST', '/api/auth/start', undefined, true);
      const flow = (await (await call(port, 'GET', '/api/state', undefined, true)).json()).flow;
      const by = (k) => flow.find((h) => h.kind === k);
      const door = by('door').detail;
      assert.equal(door.request.method, 'GET'); assert.equal(door.response.status, 401);
      assert.match(door.response.headers['www-authenticate'], /resource_metadata=/);
      const rm = by('resource-metadata').detail;
      assert.match(rm.request.url, /\/rm$/); assert.deepEqual(rm.response.body.authorization_servers, [`${stub.base}/as`]);
      const as = by('as-metadata').detail;
      assert.match(as.request.url, /\/\.well-known\/oauth-authorization-server$/);
      assert.equal(as.response.body.client_id_metadata_document_supported, true, 'the .well-known response is the one the server really sent');
      assert.match(by('as-metadata').fact, /GET .*\.well-known\/oauth-authorization-server\s+→\s+200/);
      const start = by('signin-start').detail;
      assert.equal(start.request.body.client_id, 'https://lab.example/client.json');
      assert.equal(start.request.body.redirect_uri, 'https://lab.example/auth/callback');
      assert.equal(by('doc').detail.response.body.client_id, 'https://lab.example/client.json');
      for (const h of flow.filter((x) => ['door', 'resource-metadata', 'as-metadata', 'signin-start', 'doc'].includes(x.kind))) {
        assert.ok(h.detail?.request?.method && h.detail.request.url, `${h.kind} shows the request`);
      }
    });
  } finally {
    stub.server.close();
  }
});

test('tokens, codes, secrets and verifiers are redacted before anything is stored on a hop', () => {
  const r = redactBody({ access_token: 'abc', refresh_token: 'def', id_token: 'ghi', token_type: 'Bearer', expires_in: 3600, scope: 'openid', code: 'c1', code_verifier: 'v1', client_secret: 's', client_id: 'x', redirect_uri: 'https://a.example/cb', nested: { password: 'p', keep: 1 }, list: [{ refresh_token: 'z' }] });
  assert.deepEqual(r, { access_token: '[redacted]', refresh_token: '[redacted]', id_token: '[redacted]', token_type: 'Bearer', expires_in: 3600, scope: 'openid', code: '[redacted]', code_verifier: '[redacted]', client_secret: '[redacted]', client_id: 'x', redirect_uri: 'https://a.example/cb', nested: { password: '[redacted]', keep: 1 }, list: [{ refresh_token: '[redacted]' }] });
});

test('a long real token keeps a few characters at each end instead of disappearing entirely', () => {
  const long = 'eyJhbGciOiJSUzI1NiJ9.sometoken.payload-that-is-long';
  const r = redactBody({ access_token: long });
  assert.equal(r.access_token, `${long.slice(0, 6)}…${long.slice(-4)} [redacted]`);
  assert.equal(redactValue('short'), '[redacted]');
  assert.equal(redactValue(long), `${long.slice(0, 6)}…${long.slice(-4)} [redacted]`);
});

test('the page polls for tools only once signed in, so a half-typed MCP address is never tried', async () => {
  await withApp('', async (port) => {
    const js = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/app.js', headers: { host: `127.0.0.1:${port}` } }, (res) => {
        let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve(t));
      }).on('error', reject);
    });
    assert.match(js, /if \(!uiState\.authenticated\) return;/);
    assert.match(js, /isPlaceholderMcpUrl\(els\.mcpUrl\.value\)/);
  });
});
