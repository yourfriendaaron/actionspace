# A general framework for agent-to-user interactions

Question: should A2UI become the one framework for arbitrary agent-driven UI
and user responses in actionspace, replacing `ApprovalCard`? Bead `as-68dj`.
Reader notes: `notes-a2ui.md`, `notes-alternatives.md`,
`notes-production.md`. Grades: A controlled or large n, B one team or small
n, C anecdote, V vendor guidance.

## What the options are

| Option | Who writes the UI | Fits Carbon | Notes |
|---|---|---|---|
| A2UI 1.0 | The model writes `<a2ui>` Express or `<a2ui-json>` blocks in its text, which the SDK compiles and validates. Server code can also build the messages with no model step. | Yes. A custom catalog maps components to Carbon through `@a2ui/react` (React 18 or 19). | Wire protocol 1.0 (2026-11-11). `@a2ui/react` 0.15.0 and `@a2ui/agent` 0.1.0, both checked on npm. Macros are Python only. Apache-2.0, 17.8k stars. (V, B) |
| MCP Apps (SEP-1865) | The server ships HTML at a `ui://` URI, rendered in a sandboxed iframe. | No, the iframe brings its own styling. | Stable since 2026-01. Rendered by external hosts: Claude, ChatGPT, VS Code, Cursor. (V) |
| AG-UI 1.0 | No one: it is a streamed event transport. Frontend tools render as React. | Yes | It has interrupt and resume but no supersede. It carries A2UI. (V) |
| AI SDK or assistant-ui tool UI | The model calls a typed tool, and the app renders its own React for that tool. | Yes | Approval states are built in. assistant-ui is pre-1.0. (V) |
| Our own typed interaction tools | The model calls `ask_choice(option refs)` or similar, and the app renders the result. | Yes | The cheapest layer. Every packaged option above reduces to it or to A2UI. **Inference** |

These are layers, not rivals. Google's own posts describe A2UI riding on
AG-UI and running inside an MCP App (V).

## What the evidence says

1. **A model writing UI markup in a tool loop is unreliable.** In A2UI issue
   #1045 (open, opened and read in full), gemini-2.5-flash with A2UI's prompt
   beside its tool made a proper call 1 time in 3. Of the rest, about 20% were
   malformed calls and about 40% were inline tagged text. Forcing tool mode
   gave 3/3 but broke plain answers. Dropping the injected prompt gave 15/15
   (B, small n). This matches our own MCP-27 probe: a structured format on the
   answer broke the tool loop in every run (B). Google's 1.0 post itself calls
   direct JSON generation "slow and error-prone" (V, against its own
   interest). Strive moved from one JSON document per turn to one typed tool
   per component (B). CloudThinker moved the other way, over token cost
   (B). Neither reports rates.
2. **Approval safety comes from a card rendered by the host from ground
   truth.** In VAC (n=293), a confirmation card summarised from the agent's
   text gave 72% attack success, against 78% with no gate at all. A card built
   from ground truth gave 0% (B). Agent narration on the card brings the
   attack back (B). Loopjacking showed state swapped after approval in Agno
   and LangGraph (B). This is exactly what `ApprovalCard` does today.
3. **A2UI has no confirm or supersede mechanism.** The spec has `action`
   events, bound inputs and two-way function calls. It has nothing for a
   stale, superseded or replayed surface. Issue #2932 (open, read) lists "tool
   approval" and "confirm / cancel" among the one-shot surfaces whose state a
   replay loses. Issue #2347 asks what a client must do with several surfaces
   at once (B).
4. **A2UI's security boundary is the catalog, not the protocol.** The wire
   carries no code. But the validator tolerates unknown components without
   config, URL checks are scheme-only, and issue #4045 (open, read) names
   Image, Video, markdown and `openUrl` as exfiltration paths.
   CVE-2026-10032 (CVSS 9.3) was `openUrl` taking an unchecked model string.
   A custom catalog inherits none of the built-in fixes (B).
5. **Maturity.** The protocol is 1.0, but every renderer and SDK is 0.x with
   near-weekly releases. The TypeScript agent SDK has about 9.5k downloads a
   week, against about 107k for Python. Every named adopter (Atlassian,
   Alation, Bloomberg, ByteDance) traces to one Google post, and each is a
   confirm or follow-up card. No usage figures are published (single source,
   V).

Gaps: no measured head-to-head of model-authored UI against typed tools, no
evidence of A2UI with Claude or Carbon, and the 1.0 renderer's default for
unknown components is not traced.

## Conclusion

**Inference.** Adopt A2UI as the *wire format and renderer*: one Carbon
catalog, one surface protocol for every kind of interaction, ready for native
clients and for AG-UI or MCP Apps hosts later. Do not adopt it as a
*generation protocol*: the model never writes `<a2ui>` text. That
separation is the design.

- **The model picks, the server composes.** The agent gets typed interaction
  tools: ask a choice among refs, ask a date, ask for fields, propose an act
  with editable fields. They are capability tools under MCP-27 and MCP-28, so
  the model names records only by ref. The server turns each call into A2UI
  messages, filling the values from the app's own records. These are our
  TypeScript equivalent of A2UI's Python macros. The tool loop stays prose,
  and findings 1 and 2 hold.
- **`ApprovalCard` becomes a catalog component, not a separate path.** A
  staged act is one A2UI surface the server builds from the staged row. Its
  two-step confirm, supersession and "confirm fails on a newer staging" stay
  server rules, because A2UI has none (finding 3).
- **The catalog is the security boundary.** No free URL, image or markdown
  component takes a model string. Unknown components are refused. Every
  component and function in the catalog gets a refusal test (finding 4).
- **Pin the renderer and own the composer.** Pin `@a2ui/react` exactly. Write
  the server composer against the 1.0 wire schema rather than depending on
  `@a2ui/agent` 0.1 (finding 5).

## Outside check

The likeliest failure is the model emitting UI text, or broken calls, instead
of calling the interaction tools inside a tool loop. The cheapest outside
check is the existing model probe (`contracts/guides/agent.md`), run against
the real model with the interaction tools offered. Pass: every probe run
ends in a valid tool call or a prose answer, with no tagged text and no
unknown tool. A second check is a test per catalog component that feeds
model-shaped strings (a `javascript:` URL, an off-host image, markdown) and
expects a refusal.

## Call

**Proceed** with A2UI as the framework that supersedes `ApprovalCard`,
shaped as above: a wire format and Carbon renderer that the server composes
from typed interaction tools. A2UI Express as the model's output format is
the fallback for a client that has no tools, and it waits on the probe.
