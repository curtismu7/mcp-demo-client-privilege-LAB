# Chat drives the lab spec

**Status:** built (draft PR; owner merges)   **Owner:** curtismu7

## Goal
Make the agent chat the primary driver of this lab (final UI standard §1 criterion 21, chat-driver sweep wave 2), in the lab's own vanilla JS UI (sweep §4 step 9: no React port). Today the chat sits at the bottom of the Connection column, starts with a prefilled textarea, has no greeting and no prompts, and in Mock it still signs in, lists tools at the gateway and calls a model.

## What the chat does today (main `fde8114`)
- `POST /api/demo/chat` has one path for both modes: no token → OAuth discovery against the configured MCP URL and a sign-in link; token → MCP initialize, `tools/list` at the gateway, then an LLM call (`callLocalLlm`) that suggests tools. Nothing is called. The bubble shows the model's own `reply` text.
- In Mock that means a gateway request and a model request leave the machine (the model call carries the lane key when one is set). The banner says "only the chat model is simulated", which is not what runs (criterion 17).

## Acceptance criteria (each one a runnable check, `chat.test.js`)
1. The page opens with the chat first: `#agentChat` is the first section of the first column, before Connection.
2. Before the first turn the chat shows a greeting from the assistant that says what it can do and that the Privilege policy decides.
3. The textarea is empty (no prefilled prompt).
4. Try one chips and an All prompts list are rendered in the visitor's words; clicking a chip or a list item sends that text at once through the one `ask(text)` handler (the same one Send and Ctrl/Cmd+Enter use).
5. In Mock, `caseFor(text)` reads text to one case (`list-tools`, `balances`, `search-docs` with a query, `transfer` with an amount and a destination) or to `{ question }`. Never a default case.
6. In Mock, `POST /api/demo/chat` makes **no** outbound request: no OAuth discovery, no gateway, no model, no token (a stub MCP and model server count zero hits).
7. In Mock, a question turn runs nothing and records no run; a case turn answers from the lab's simulated door: its steps have plain-English titles (criterion 22: no method, no `a/b`, no `x(`, no `snake_case`), each tool step goes agent → gateway first (criterion 23), the refused case is refused by the simulated policy (403), and the reply is marked simulated.
8. Real: the same `ask(text)` posts the visitor's words; the server path is unchanged (sign-in link, `tools/list` at the gateway, the model chooses tools from the gateway's list). The bubble text now comes from the run (the gateway's tool count and the model's picks, filtered to tools the gateway listed); the model's free text is kept in the details as `model_note`, never shown as the answer.
9. The Mock/Real toggle, banner and 409 path still work; the banner now says what Mock really simulates.

## Unhappy paths
- Empty or whitespace text: nothing is sent.
- Text with nothing to act on ("hello", "delete my account"): an agent question, nothing sent, no run recorded.
- "Search the docs" with no topic: the agent asks what to search for.
- "Move money" with no amount, or no destination: the agent asks.
- Text that names two cases ("show my balances and search the docs for fees"): the agent asks which first.
- Long typed text (400+ characters) wraps in the bubble; no sideways scroll at 375.
- A failed `/api/demo/chat` call shows an error bubble; the composer stays usable.

## Out of scope
- The Connection walkthrough (Sign In, refusals, Refresh Now, Direct tool call, Raw RPC): by this lab's documented design it talks to the configured MCP URL in both modes. Flagged to the owner as a criterion 17 question; not changed here.
- Calling the model's chosen tool in Real (Real stays "suggest only", as today).
- Porting to the React `agent-run` kit; the final-UI conversion.

## Protected / must not break
- CIMD sign-in, the movie reel, refusals probe, run observability (rule 27), JSON panes (rule 24), vendored files and their pins, the talk track panel, Mock/Real switching and the 409 path.

## Owner decisions defaulted (conservative)
1. Real is not gated by `caseFor`: a real door (PingOne admin, OpenSearch) has tools the Mock catalogue does not, so the model keeps reading the visitor's words in Real, as on main.
2. Real stays suggest-only (no `tools/call` from the chat); the reply text is now the run's facts, not the model's prose.
3. Mock's Connection walkthrough keeps reaching the configured gateway (lab design); only the chat is made network-free.

## Verification plan
- `node --test` (Air via `air-test`, local fallback stated), failing-on-main output recorded for the new tests.
- `scripts/check-ui-standard.sh`.
- Playwright on a spare port with an isolated HOME, Mock only: 1600x950 and 375 wide, light and dark, a long typed text, console errors, sideways scroll.
- Independent review of the diff; draft PR; the owner merges.
