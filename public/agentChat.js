// The agent chat (final UI standard §1 criterion 21; spec docs/specs/2026-12-05-chat-agent-driver.md). A greeting before
// the first turn, Try one chips, a grouped All prompts list and a type box. Send, Ctrl/Cmd+Enter, a chip and a list item
// all call the one ask(text) the page passes in. caseFor() reads text to a case the lab's Mock can run, or to a question
// back that runs nothing; the server imports it for Mock (server.js), so the page and the server read text the same way.
// Nothing here calls the network. Text goes in as text, never as markup.

export const GREETING =
  "Hi, I'm this MCP client's assistant. Ask me for the tools you may use, your account balances, a search of the help docs " +
  'or a move of money between your accounts. Every tool call goes through the Privilege gateway, and its policy decides what I may do. ' +
  'In Mock the lab simulates the gateway and its answers; in Real I sign you in at the door you configure, the model picks a tool ' +
  "from the gateway's list, and nothing is called from the chat.";

// The prompts, in the visitor's words, grouped for the All prompts list. `case` is what caseFor reads each one to.
export const PROMPTS = [
  { group: 'Tools', text: 'List the tools I can use', case: 'list-tools' },
  { group: 'Tools', text: 'Which tools are hidden from me?', case: 'list-tools' },
  { group: 'Your accounts', text: 'Show my account balances', case: 'balances' },
  { group: 'Help docs', text: 'Search the docs for overdraft fees', case: 'search-docs' },
  { group: 'Help docs', text: 'Search the docs for wire transfer limits', case: 'search-docs' },
  { group: 'Moving money', text: 'Move $500 to savings', case: 'transfer' }
];
export const TRY_ONE = ['List the tools I can use', 'Show my account balances', 'Search the docs for overdraft fees', 'Move $500 to savings'];

const OFFER = '"List the tools I can use", "Show my account balances", "Search the docs for …" or "Move $500 to savings"';
const norm = (s) => String(s ?? '').trim().replace(/\s+/g, ' ');

// "search the docs for X", "find X in the help docs", "look up X in the documentation".
const DOCS = '(?:the |our |your |my )?(?:help )?(?:docs?|documentation|help|articles?|faq|guides?)';
const SEARCH_FOR = new RegExp(`\\b(?:search|look (?:up|for|through)|find)\\b(?: (?:in|through))? ${DOCS}\\b(?: (?:for|about|on))?(.*)$`, 'i');
const SEARCH_IN = new RegExp(`\\b(?:search(?: for)?|look (?:up|for)|find)\\b (.+?) in ${DOCS}\\b(.*)$`, 'i');
const TOOLS = /\btools?\b|\bwhat can (?:you|i) (?:do|use)\b|\bcapabilit/i;
const BALANCES = /\bbalances?\b|\bhow much (?:money )?(?:do i have|is in|have i got)\b/i;
const TRANSFER = /\b(?:move|transfer|send|wire|pay)\b/i;
const AMOUNT = /\$\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?|\b(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?\s?(?:dollars|usd)\b/i;
const DEST = /\bto (?:my |the |our )?([a-z][a-z-]{1,30})\b/i;
const cleanQuery = (q) => norm(q).replace(/^["'“”‘’]+|["'“”‘’.?!]+$/g, '').replace(/^["'“”‘’]+/, '').trim().slice(0, 120);

const MAX_TEXT = 500; // longer text is read by its first 500 characters, so a pasted wall of text stays fast

function amountOf(text) {
  const m = text.match(AMOUNT);
  if (!m) return null;
  const whole = (m[1] || m[3]).replace(/,/g, '');
  const cents = m[2] || m[4];
  return Number(cents ? `${whole}.${cents}` : whole);
}

// A transfer is a money verb followed by an amount or a destination. "Send me my balances" and "wire transfer limits"
// name no money to move, so they are not one. The amount and the "to" are read after the verb ("I want to move ...").
function transferOf(text) {
  const at = text.search(TRANSFER);
  if (at < 0) return null;
  const after = text.slice(at);
  const amount = amountOf(after);
  const to = (after.match(DEST) || [])[1];
  if (!amount && !to) return null;
  return { amount, to: to ? to.toLowerCase() : null };
}
const namesAnotherCase = (s) => TOOLS.test(s) || BALANCES.test(s) || Boolean(transferOf(s));

/** The case a text names, with the argument the engine needs, or the agent's question when it names none, two or a half. */
export function caseFor(text) {
  const t = norm(text).slice(0, MAX_TEXT);
  if (!/[a-z]/i.test(t)) return { question: `I didn't catch a request there, so nothing ran. I can run ${OFFER}. Which one?` };
  const exact = PROMPTS.find((p) => p.text.toLowerCase() === t.toLowerCase());
  if (exact) {
    if (exact.case === 'search-docs') return { case: exact.case, args: { query: cleanQuery(t.match(SEARCH_FOR)[1]) } };
    if (exact.case === 'transfer') return { case: exact.case, args: transferOf(t) };
    return { case: exact.case };
  }

  // A docs search takes the rest of the text as its query, so "wire transfer limits" is not read as a transfer. A query
  // that goes on to ask for something else ("fees and show my balances") is two requests, in either order.
  const found = [];
  let rest = t;
  const sIn = t.match(SEARCH_IN);
  const sFor = sIn ? null : t.match(SEARCH_FOR);
  if (sIn || sFor) {
    const m = sIn || sFor;
    rest = `${t.slice(0, m.index)} ${sIn ? m[2] : ''}`;
    let query = cleanQuery(m[1]);
    const parts = query.split(/\s+(?:and|then)\s+/i);
    if (parts.length > 1 && parts.slice(1).some(namesAnotherCase)) {
      rest = `${rest} ${parts.slice(1).join(' ')}`;
      query = cleanQuery(parts[0]);
    }
    found.push({ case: 'search-docs', args: { query } });
  }
  if (TOOLS.test(rest)) found.push({ case: 'list-tools' });
  if (BALANCES.test(rest)) found.push({ case: 'balances' });
  const transfer = transferOf(rest);
  if (transfer) found.push({ case: 'transfer', args: transfer });

  if (found.length > 1) return { question: 'That asks for more than one thing. I do one at a time, so nothing ran: which one first?' };
  if (found.length === 0) return { question: `I can't act on that, so nothing ran. I can run ${OFFER}. Which one?` };
  const [only] = found;
  if (only.case === 'search-docs' && !only.args.query) return { question: 'What should I search the docs for? Nothing ran yet.' };
  if (only.case === 'transfer') {
    if (!only.args.amount) return { question: 'How much should I move, and to which account? Nothing ran yet.' };
    if (!only.args.to) return { question: `Which account should the $${only.args.amount} go to? Nothing ran yet.` };
  }
  return only;
}

function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else node.setAttribute(k, v);
  }
  for (const kid of kids) if (kid) node.append(kid);
  return node;
}

/**
 * Mount the chat. `els` = { messages, prompt, sendBtn, chips, list }; `ask(text)` is the one handler.
 * Returns { greet } so Reset and Restart can put the greeting back after they clear the messages.
 */
export function mountAgentChat(els, ask) {
  function greet() {
    const who = el('div', { class: 'bubble-who', text: 'Assistant' });
    els.messages.append(el('div', { class: 'bubble assistant greeting' }, who, el('div', { text: GREETING })));
  }
  function sendTyped() {
    const text = norm(els.prompt.value);
    if (!text) return;
    els.prompt.value = '';
    ask(text);
  }
  const promptButton = (text, cls) => {
    const b = el('button', { type: 'button', class: cls, text });
    b.addEventListener('click', () => ask(text));
    return b;
  };

  els.chips.replaceChildren(...TRY_ONE.map((t) => promptButton(t, 'chat-chip')));
  const groups = [...new Set(PROMPTS.map((p) => p.group))];
  els.list.replaceChildren(...groups.map((g) => el('div', { class: 'prompt-group' },
    el('p', { class: 'prompt-group__title', text: g }),
    el('ul', { class: 'prompt-group__list' }, ...PROMPTS.filter((p) => p.group === g).map((p) => el('li', {}, promptButton(p.text, 'prompt-item')))))));

  els.sendBtn.addEventListener('click', sendTyped);
  els.prompt.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      sendTyped();
    }
  });
  greet();
  return { greet };
}

const TONE = { ok: 'ok', bad: 'bad', info: 'plain', wait: 'warn' };

/** The reply to one Mock turn: its text, a Simulated chip, and each step's plain title with the call under it. */
export function mockReply(data) {
  const body = el('div', { class: 'bubble assistant' });
  const head = el('div', { class: 'bubble-who' }, el('span', { text: 'Assistant' }), el('span', { class: 'flow-chip flow-chip--warn', text: 'Simulated' }));
  body.append(head, el('div', { text: data.reply || data.question || '' }));
  if (Array.isArray(data.steps) && data.steps.length) {
    const list = el('ol', { class: 'turn-steps', 'aria-label': 'What happened' });
    for (const s of data.steps) {
      list.append(el('li', {}, el('div', { class: 'turn-step' },
        el('span', { class: 'turn-step__title', text: s.title }),
        el('span', { class: `flow-chip flow-chip--${TONE[s.tone] || 'plain'}`, text: s.status }),
        el('code', { class: 'turn-step__call', text: s.call }))));
    }
    body.append(list);
  }
  return body;
}
