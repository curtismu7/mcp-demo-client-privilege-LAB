// Mock's chat turn (spec docs/specs/2026-12-05-chat-agent-driver.md; final UI standard §1 criteria 17, 21, 22, 23).
// The text is read by the page's own caseFor (public/agentChat.js) to one case, or to a question that runs nothing.
// A case runs against a door, a policy and a banking tool server that this file simulates: no model, no gateway,
// no sign-in, no token, nothing leaves this machine. Every step has a plain-English title and the call it stands for.
import { caseFor } from './public/agentChat.js';

export const MOCK_DOOR = 'https://gateway.example.invalid/banking/mcp/';

// The simulated tool server, and the simulated policy for this visitor: it may read, it may not move money.
const TOOLS = [
  { name: 'get_account_balances', description: 'Read the balances of your accounts', allowed: true },
  { name: 'get_recent_transactions', description: 'Read your recent transactions', allowed: true },
  { name: 'search_docs', description: "Search the bank's help documents", allowed: true },
  { name: 'transfer_funds', description: 'Move money between your accounts', allowed: false }
];
const ACCOUNTS = [
  { name: 'Checking', last4: '4821', balance: 2450.18 },
  { name: 'Savings', last4: '9033', balance: 12900 }
];
const DOCS = [
  'Overdraft fees and how to avoid them',
  'Wire transfer limits and cut-off times',
  'Reset your online banking password',
  'Report a lost or stolen card',
  'Open a savings account'
];
const STOP = new Set(['the', 'and', 'for', 'about', 'how', 'what', 'with', 'your', 'my', 'are', 'does']);

const money = (n) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const callLine = (method, tool, args) => `POST ${MOCK_DOOR}  ${method}${tool ? `  ${tool}` : ''}${args ? `  ${JSON.stringify(args)}` : ''}  (simulated)`;
const POLICY_INSIDE = 'No API call: the simulated policy runs inside the lab';

function searchDocs(query) {
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w)).map((w) => w.replace(/s$/, ''));
  return DOCS.filter((d) => words.some((w) => d.toLowerCase().includes(w)));
}

// An allowed tools/call: agent -> gateway, the policy allows it, gateway -> tool, the tool answers, gateway -> agent.
function allowedCall(tool, args, ask, answer) {
  return [
    { title: ask, from: 'agent', to: 'gateway', call: callLine('tools/call', tool, args), status: 'Sent', tone: 'info' },
    { title: 'The policy allows it', from: 'gateway', to: 'gateway', call: POLICY_INSIDE, status: 'Allowed', tone: 'ok' },
    { title: 'Pass the call to the banking tools', from: 'gateway', to: 'tool', call: `POST <banking tool server>  tools/call  ${tool}  (simulated)`, status: 'Sent', tone: 'info' },
    { title: answer, from: 'tool', to: 'gateway', call: 'Answer to the call above: 200  (simulated)', status: '200', tone: 'ok' },
    { title: 'The gateway passes the answer back', from: 'gateway', to: 'agent', call: 'Answer to the first call: 200  (simulated)', status: '200', tone: 'ok' }
  ];
}

function runCase({ case: id, args }) {
  if (id === 'list-tools') {
    const listed = TOOLS.filter((t) => t.allowed);
    const hidden = TOOLS.filter((t) => !t.allowed);
    return {
      tool: null, arguments: {}, status: 200,
      reply: `The gateway lists ${listed.length} tools you can use: ${listed.map((t) => t.name).join(', ')}. The server has ${TOOLS.length}; the policy hides ${hidden.map((t) => t.name).join(', ')} from you.`,
      steps: [
        { title: 'Ask the gateway which tools I can use', from: 'agent', to: 'gateway', call: callLine('tools/list'), status: 'Sent', tone: 'info' },
        { title: 'The gateway reads the tool list', from: 'gateway', to: 'tool', call: 'POST <banking tool server>  tools/list  (simulated)', status: 'Sent', tone: 'info' },
        { title: 'The policy filters the list', from: 'gateway', to: 'gateway', call: POLICY_INSIDE, status: `${hidden.length} hidden`, tone: 'info' },
        { title: `The gateway answers with ${listed.length} tools`, from: 'gateway', to: 'agent', call: 'Answer to the first call: 200  (simulated)', status: '200', tone: 'ok' }
      ]
    };
  }
  if (id === 'balances') {
    return {
      tool: 'get_account_balances', arguments: {}, status: 200,
      reply: `Your balances: ${ACCOUNTS.map((a) => `${a.name} ending ${a.last4}: ${money(a.balance)}`).join('. ')}.`,
      steps: allowedCall('get_account_balances', {}, 'Ask the gateway to read my balances', `The banking tools answer with ${ACCOUNTS.length} accounts`)
    };
  }
  if (id === 'search-docs') {
    const hits = searchDocs(args.query);
    return {
      tool: 'search_docs', arguments: { query: args.query }, status: 200,
      reply: hits.length
        ? `I found ${hits.length} ${hits.length === 1 ? 'document' : 'documents'} for "${args.query}": ${hits.join('; ')}.`
        : `No help document matched "${args.query}".`,
      steps: allowedCall('search_docs', { query: args.query }, 'Ask the gateway to search the help docs', `The search answers with ${hits.length} ${hits.length === 1 ? 'match' : 'matches'}`)
    };
  }
  // transfer: the simulated policy does not let this visitor move money. The gateway refuses; the tool is never reached.
  const a = { amount: args.amount, to: args.to };
  return {
    tool: 'transfer_funds', arguments: a, status: 403,
    reply: `The gateway refused (403): its policy does not let me move money for you. Nothing was moved.`,
    steps: [
      { title: `Ask the gateway to move ${money(args.amount)} to ${args.to}`, from: 'agent', to: 'gateway', call: callLine('tools/call', 'transfer_funds', a), status: 'Sent', tone: 'info' },
      { title: 'The policy refuses it', from: 'gateway', to: 'gateway', call: POLICY_INSIDE, status: 'Refused', tone: 'bad' },
      { title: 'The gateway answers with a refusal', from: 'gateway', to: 'agent', call: 'Answer to the first call: 403 Forbidden  (simulated)', status: '403', tone: 'bad' }
    ]
  };
}

/** One Mock turn: `{ question }` (nothing ran) or `{ case, reply, steps, tool, arguments, status }` from the simulated door. */
export function mockTurn(text) {
  const read = caseFor(text);
  if (read.question) return { question: read.question };
  return { case: read.case, ...runCase(read) };
}
