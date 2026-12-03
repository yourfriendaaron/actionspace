/**
 * The assistant's turn and the acts it can take. No transport, scope, audit
 * or global connection here: the capability hands in the transaction, the
 * model port, and `run`, which reaches each act through its own capability.
 */
import { composeStagedAct, Conflict, plainText, QUESTION_MAX, DomainError, Gone, InternalError, InvalidInput, ModelCallFailed, NotFound, wrapExternal } from "../../index.js";
import type { A2uiServerMessage, InteractionResult, ModelReply, ReportedSpend, StagedActView } from "../../index.js";
import { admit, FENCE_TURNS } from "./admission.js";
import type { Admission } from "./admission.js";
import { ACT_KINDS, ModelProposal, TAGS } from "./model.js";
import type { AssistantModelPort, AssistRequest } from "./model.js";
import { inboxTransaction } from "./persistence.js";
import type { Act, ActRef, Contact, Done, InboxTransaction, Message } from "./persistence.js";
import type { Recipient } from "./persistence.js";

/** How many messages a turn displays. */
export const INBOX_PAGE = 20;
/** How much of a body reaches the model. */
export const BODY_PROMPT_MAX = 4000;
const SUBJECT_MAX = 300;
const FROM_MAX = 320;
/** `SEC-08a`: every wrapper seals the whole vocabulary, so no field can forge another's tag. */
const VOCABULARY = Object.values(TAGS);

export type { Done } from "./persistence.js";

/** One line of a confirmation: exactly what would change, and to whom. */
export type Change =
  | { kind: "archive"; message_id: string; from: string; subject: string }
  | {
      kind: "forward";
      message_id: string;
      from: string;
      subject: string;
      to: { contact_id: string; name: string; address: string } | { address: string };
    };

export interface Card {
  message_id: string;
  received_at: string;
  from: string;
  subject: string;
}

export interface TurnResult {
  turn: number;
  /** The model's reply, wrapped: it is ingested external text, not the app's word. */
  reply: string;
  /** What this turn displayed, and so what the next acts may name. */
  inbox: Card[];
  done: Done[];
  /** The staged acts, and their surface: a `StagedAct` composed from the app's own records (`DSN-30`). */
  confirmation: { confirmation_id: string; changes: Change[]; surface: A2uiServerMessage[] } | null;
  /** The question the model asked the person instead of guessing, and its surface; the turn waits on the answer. */
  interaction: { interaction_id: string; surface: Record<string, unknown>[] } | null;
  /** Each proposal refused, by its place: the acts in order, then the ask. */
  refused: { position: number; kind: Act["kind"] | "ask_choice"; reason: RefusedReason }[];
  /** Confirmations from earlier turns that this message closed unconfirmed. */
  lapsed: number;
}

export async function startConversation(db: unknown, ownerSub: string): Promise<{ conversation_id: string }> {
  return inboxTransaction(db).startConversation({ owner_sub: ownerSub });
}

export async function runTurn(args: {
  db: unknown;
  owner_sub: string;
  conversation_id: string;
  text: string;
  model: AssistantModelPort;
  spend: (spend: ReportedSpend) => void;
  run: (act: Act) => Promise<Done>;
  /** Where the app offers its agent `ask_choice`: closing the conversation's open question, and asking a new one. */
  interaction?: TurnInteraction;
  /**
   * A turn the person's answer resumed. It carries no words of theirs, so
   * no act it proposes runs on its own: each waits on a confirmation (`SEC-21b`).
   */
  answered?: { question: string; result: InteractionResult };
}): Promise<TurnResult> {
  const inbox = inboxTransaction(args.db);
  const opened = await inbox.openTurn({ conversation_id: args.conversation_id, owner_sub: args.owner_sub });
  if (opened === undefined) throw new NotFound("mail.conversation", args.conversation_id);
  const { turn } = opened;
  // `SEC-21b`: a staged act lapses on the user's next message.
  const lapsed = await inbox.lapseOpenConfirmations({ conversation_id: args.conversation_id });
  // `MCP-35`: so does an open question, which no answer can now resume.
  await args.interaction?.supersede();

  // `SEC-21a`: the record is written from the app's own read, before the model sees anything.
  const page = await inbox.inboxPage({ owner_sub: args.owner_sub, limit: INBOX_PAGE });
  await inbox.recordDisplayed({ conversation_id: args.conversation_id, turn, message_ids: page.map((m) => m.id) });
  const directory = await inbox.directory();

  let reply: ModelReply<unknown>;
  try {
    reply = await args.model({
      task: "assist",
      request: args.text,
      inbox: JSON.stringify(page.map((m) => ({
        ...card(m),
        body: wrapExternal(TAGS.body, m.body.slice(0, BODY_PROMPT_MAX), { vocabulary: VOCABULARY }),
      }))),
      external_tags: VOCABULARY,
      directory: directory.map(({ contact_id, name, role }) => ({ contact_id, name, role })),
      acts: ACT_KINDS,
      ...(args.interaction === undefined ? {} : { asks: ["ask_choice"] }),
      ...(args.answered === undefined
        ? {}
        : { answered: { question: wrapExternal(TAGS.reply, args.answered.question, { vocabulary: VOCABULARY }), result: args.answered.result } }),
    } satisfies AssistRequest);
  } catch (error) {
    // `CAP-18`: a call the provider charged for is reported even when it failed.
    if (error instanceof ModelCallFailed && error.spend !== undefined) args.spend(error.spend);
    throw error;
  }
  args.spend(reply.spend);
  const parsed = ModelProposal.safeParse(reply.output);
  if (!parsed.success) throw new InternalError("The model's reply is outside the proposal shape.");

  const displayed = new Map<string, Message>();
  const since = await inbox.displayedSince({ conversation_id: args.conversation_id, from_turn: turn - FENCE_TURNS + 1 });
  for (const message of await inbox.findMessages({ owner_sub: args.owner_sub, ids: [...since] })) {
    displayed.set(message.id, message);
  }

  const userText = args.answered === undefined ? args.text : "";
  const admissions: Admission[] = parsed.data.acts.map((proposed) =>
    admit(proposed, { displayed, directory, user_text: userText }));
  const done: Done[] = [];
  const staged: Act[] = [];
  const refused: TurnResult["refused"] = [];
  for (const [position, admission] of admissions.entries()) {
    if (admission.verdict === "run") done.push(await args.run(admission.act));
    else if (admission.verdict === "confirm") staged.push(admission.act);
    else refused.push({ position, kind: parsed.data.acts[position]!.kind, reason: admission.why });
  }

  let confirmation: TurnResult["confirmation"] = null;
  if (staged.length > 0) {
    const { confirmation_id } = await inbox.stageConfirmation({
      conversation_id: args.conversation_id, owner_sub: args.owner_sub, turn, acts: staged,
    });
    const changes = staged.map((act) => change(act, displayed, directory));
    confirmation = { confirmation_id, changes, surface: await showStaged(args.interaction, stagedView(confirmation_id, staged, displayed, directory), staged, directory) };
  }

  // `SEC-21a`: an ask offers only messages this conversation displayed, like any act's target.
  // A refused ask fails the proposal, never the turn the model call was charged for.
  let interaction: TurnResult["interaction"] = null;
  const ask = parsed.data.ask;
  if (ask !== undefined) {
    const refuseAsk = (reason: RefusedReason) => refused.push({ position: parsed.data.acts.length, kind: "ask_choice", reason });
    if (args.interaction === undefined) refuseAsk("ask_not_offered");
    else if (!ASK_QUESTION.safeParse(ask.question).success) refuseAsk("question_not_plain");
    else if (!ask.options.every((id) => displayed.has(id))) refuseAsk("message_not_recorded");
    else interaction = await args.interaction.ask({ question: ask.question, options: ask.options, multiple: ask.multiple });
  }

  return {
    turn,
    reply: wrapExternal(TAGS.reply, parsed.data.reply, { vocabulary: VOCABULARY }),
    inbox: page.map(card),
    done,
    confirmation,
    interaction,
    refused,
    lapsed,
  };
}

/** Why a proposal was refused: an act's target or recipient, or an ask the turn could not put to the person. */
export type RefusedReason = "message_not_recorded" | "recipient_not_recorded" | "question_not_plain" | "ask_not_offered";

/** The question `ask_choice` takes: plain text, read before the call so a bad one is refused by name. */
const ASK_QUESTION = plainText(QUESTION_MAX);

/** What a turn asks with: the app's `ask_choice` capability and its interaction store, for this conversation. */
export interface TurnInteraction {
  supersede(): Promise<void>;
  /** The staged acts' surface, with the fields the app lets the person adjust (`MCP-36`). */
  showStaged(args: { view: StagedActView; acts: readonly Act[]; directory: readonly Contact[] }): Promise<A2uiServerMessage[]>;
  ask(input: { question: string; options: readonly string[]; multiple: boolean }): Promise<{ interaction_id: string; surface: Record<string, unknown>[] }>;
}

const plainLine = (text: string): string => text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 300) || "(no subject)";

const showStaged = async (interaction: TurnInteraction | undefined, view: StagedActView, acts: readonly Act[], directory: readonly Contact[]): Promise<A2uiServerMessage[]> =>
  interaction === undefined ? composeStagedAct(view) : interaction.showStaged({ view, acts, directory });

/** The staged acts as one `StagedAct`: every word the app's, each line from the record (`DSN-30`). */
function stagedView(confirmationId: string, acts: readonly Act[], displayed: ReadonlyMap<string, Message>, directory: readonly Contact[]): StagedActView {
  const forwards = acts.filter((act) => act.kind === "forward").length;
  const archives = acts.length - forwards;
  const count = (n: number, kind: string) => `${kind} ${String(n)} message${n === 1 ? "" : "s"}`;
  const title = forwards === 0 ? count(archives, "Archive") : archives === 0 ? count(forwards, "Forward") : `Carry out ${String(acts.length)} acts`;
  return {
    staged_id: confirmationId,
    title,
    consequence: forwards === 0
      ? "The messages leave the inbox and stay in the mailbox."
      : "A forwarded copy leaves from your address and cannot be recalled.",
    approve_label: "Confirm",
    deny_label: "Not now",
    irreversible: forwards > 0,
    state: "pending",
    preview: acts.map((act) => {
      const subject = plainLine(displayed.get(act.message_id)?.subject ?? "");
      if (act.kind === "archive") return `Archive: ${subject}`;
      if ("address" in act.to) return `Forward: ${subject}, to ${act.to.address}`;
      const contactId = act.to.contact_id;
      const name = directory.find((entry) => entry.contact_id === contactId)?.name ?? contactId;
      return `Forward: ${subject}, to ${plainLine(name)}`;
    }),
  };
}

/**
 * `MCP-36`: stages a confirmation's acts again with the person's edit. The
 * held confirmation must be open and the caller's; each act the edit moved
 * is admitted again on the app's records (`SEC-21a`), with no words of the
 * person's, so it waits on a confirmation; an act it left alone keeps its
 * admission, but its message and contact must still be on those records,
 * else `422`, as is an edit whose acts are not the confirmation's by kind
 * and message. The old confirmation is superseded in one conditional
 * statement, and the new one is previewed from the records.
 */
export async function restageConfirmation(args: {
  db: unknown;
  owner_sub: string;
  conversation_id: string;
  confirmation_id: string;
  acts: readonly Act[];
  interaction: TurnInteraction;
}): Promise<NonNullable<TurnResult["confirmation"]>> {
  const inbox = inboxTransaction(args.db);
  const held = await openConfirmation(inbox, args);
  const moved = (act: Act, position: number) => act.kind !== held.acts[position]?.kind || act.message_id !== held.acts[position].message_id;
  if (args.acts.length !== held.acts.length || args.acts.some(moved)) {
    throw new InvalidInput([{ path: "acts", code: "acts_not_listed", message: "This edit names acts the confirmation does not list. Nothing was staged." }]);
  }
  const displayed = new Map<string, Message>();
  const since = await inbox.displayedSince({ conversation_id: args.conversation_id, from_turn: held.turn - FENCE_TURNS + 1 });
  for (const message of await inbox.findMessages({ owner_sub: args.owner_sub, ids: [...since] })) displayed.set(message.id, message);
  const directory = await inbox.directory();
  const acts = args.acts.map((act, position): Act => {
    const refusal = (why: "message_not_recorded" | "recipient_not_recorded") =>
      new InvalidInput([{ path: `acts.${String(position)}`, code: why, message: "The staged acts name a record the app does not hold for this conversation." }]);
    const before = held.acts[position]!;
    if (sameAct(before, act)) {
      // An act the edit left alone keeps its admission, but is held to the records it is previewed from.
      if (!displayed.has(before.message_id)) throw refusal("message_not_recorded");
      if (before.kind === "forward" && "contact_id" in before.to) {
        const contactId = before.to.contact_id;
        if (!directory.some((entry) => entry.contact_id === contactId)) throw refusal("recipient_not_recorded");
      }
      return before;
    }
    const admission = admit(act, { displayed, directory, user_text: "" });
    if (admission.verdict === "refuse") throw refusal(admission.why);
    return admission.act;
  });
  if (!(await inbox.supersedeConfirmation({ confirmation_id: held.confirmation_id }))) {
    throw new Gone("This confirmation is no longer open. Nothing was changed.");
  }
  const { confirmation_id } = await inbox.stageConfirmation({
    conversation_id: args.conversation_id, owner_sub: args.owner_sub, turn: held.turn, acts,
  });
  return {
    confirmation_id,
    changes: acts.map((act) => change(act, displayed, directory)),
    surface: await args.interaction.showStaged({ view: stagedView(confirmation_id, acts, displayed, directory), acts, directory }),
  };
}

/** The caller's open confirmation in the conversation, or the refusal its state gives. */
async function openConfirmation(inbox: InboxTransaction, args: { owner_sub: string; conversation_id: string; confirmation_id: string }) {
  const held = await inbox.findConfirmation({ confirmation_id: args.confirmation_id, owner_sub: args.owner_sub });
  if (held === undefined || held.conversation_id !== args.conversation_id) {
    throw new NotFound("mail.confirmation", args.confirmation_id);
  }
  if (held.state === "lapsed") {
    throw new Gone("This confirmation lapsed when the conversation moved on. Nothing was changed.");
  }
  if (held.state === "superseded") {
    throw new Gone("A newer version of these acts replaced this confirmation. Nothing was changed.");
  }
  if (held.state === "confirmed") throw new Conflict("already_confirmed", "This confirmation was already given.");
  return held;
}

/**
 * Runs a staged confirmation's acts while it is open. Each act carries its
 * place in the confirmation, and its capability records its result in its own
 * unit, so a confirmation retried after a failure replays the acts that ran
 * and runs only the rest.
 */
export async function confirmStaged(args: {
  db: unknown;
  owner_sub: string;
  conversation_id: string;
  confirmation_id: string;
  run: (act: Act, ref: ActRef) => Promise<Done>;
}): Promise<{ confirmation_id: string; done: Done[] }> {
  const inbox = inboxTransaction(args.db);
  const held = await openConfirmation(inbox, args);
  if (!(await inbox.closeConfirmation({ confirmation_id: held.confirmation_id }))) {
    throw new Conflict("already_confirmed", "This confirmation was already given.");
  }
  const done: Done[] = [];
  for (const [position, act] of held.acts.entries()) {
    done.push(await args.run(act, { confirmation_id: held.confirmation_id, position }));
  }
  return { confirmation_id: held.confirmation_id, done };
}

/**
 * For an act of a confirmation: the result it recorded when it ran before,
 * or `undefined` when it is still to run. The act must be the one listed at
 * that position of the caller's open confirmation.
 */
/**
 * Two acts are the same act compared field-wise by kind (the message, and
 * the recipient by its contact id or its address), never by key order: a
 * store that holds an act as `jsonb` hands its keys back in any order.
 */
function sameAct(held: Act | undefined, act: Act): boolean {
  if (held === undefined || held.kind !== act.kind || held.message_id !== act.message_id) return false;
  if (held.kind === "archive" || act.kind === "archive") return true;
  const toOf = (to: Recipient): string => ("contact_id" in to ? `contact_id:${to.contact_id}` : `address:${to.address}`);
  return toOf(held.to) === toOf(act.to);
}

async function priorRun(inbox: InboxTransaction, ownerSub: string, ref: ActRef | undefined, act: Act): Promise<Done | undefined> {
  if (ref === undefined) return undefined;
  const held = await inbox.findConfirmation({ confirmation_id: ref.confirmation_id, owner_sub: ownerSub });
  if (held === undefined) throw new NotFound("mail.confirmation", ref.confirmation_id);
  if (held.state !== "open") throw new Conflict("confirmation_not_open", "That confirmation is no longer open.");
  if (!sameAct(held.acts[ref.position], act)) {
    throw new Conflict("act_not_listed", "The confirmation lists a different act at that position.");
  }
  return inbox.actDone(ref);
}

async function recordRun(inbox: InboxTransaction, ref: ActRef | undefined, done: Done): Promise<void> {
  if (ref === undefined) return;
  if (!(await inbox.recordActDone({ ...ref, done }))) {
    throw new Conflict("act_already_done", "That act of the confirmation already ran.");
  }
}

export async function archiveOne(
  db: unknown,
  ownerSub: string,
  input: { message_id: string; confirmation?: ActRef | undefined },
): Promise<{ done: Done & { kind: "archive" }; replayed: boolean }> {
  const inbox = inboxTransaction(db);
  const act: Act = { kind: "archive", message_id: input.message_id };
  const prior = await priorRun(inbox, ownerSub, input.confirmation, act);
  if (prior?.kind === "archive") return { done: prior, replayed: true };
  const outcome = await inbox.archive({ owner_sub: ownerSub, message_id: input.message_id });
  if (outcome === "not_found") throw new NotFound("mail.message", input.message_id);
  const done = { kind: "archive" as const, message_id: input.message_id, state: "archived" as const };
  await recordRun(inbox, input.confirmation, done);
  return { done, replayed: false };
}

/** Queues the outgoing copy; the capability stages the send for after commit. */
export async function queueForward(
  db: unknown,
  ownerSub: string,
  input: { message_id: string; to: { contact_id: string } | { address: string }; confirmation?: ActRef | undefined },
): Promise<{ done: Done & { kind: "forward" }; replayed: boolean }> {
  const inbox = inboxTransaction(db);
  const prior = await priorRun(inbox, ownerSub, input.confirmation, { kind: "forward", message_id: input.message_id, to: input.to });
  // A replay returns the forward that was queued; nothing is queued or sent again.
  if (prior?.kind === "forward") return { done: prior, replayed: true };
  const message = await inbox.findMessage({ owner_sub: ownerSub, message_id: input.message_id });
  if (message === undefined) throw new NotFound("mail.message", input.message_id);
  let toAddress: string;
  if ("contact_id" in input.to) {
    const contactId = input.to.contact_id;
    const contact = (await inbox.directory()).find((entry) => entry.contact_id === contactId);
    if (contact === undefined) {
      throw new DomainError({
        code: "inbox.recipient_not_in_directory",
        status: 422,
        detail: "No directory entry carries that contact id.",
      });
    }
    toAddress = contact.address;
  } else {
    toAddress = input.to.address;
  }
  const { forward_id } = await inbox.queueForward({ owner_sub: ownerSub, message_id: message.id, to_address: toAddress });
  const done = { kind: "forward" as const, message_id: message.id, forward_id, state: "sending" as const };
  await recordRun(inbox, input.confirmation, done);
  return { done, replayed: false };
}

/** `SEC-08b`: ids and the app's timestamp stand outside a wrapper; what the sender declared stands inside one. */
function card(message: Message): Card {
  return {
    message_id: message.id,
    received_at: message.received_at,
    from: wrapExternal(TAGS.from, `${message.from_name} <${message.from_address}>`.slice(0, FROM_MAX), {
      vocabulary: VOCABULARY,
    }),
    subject: wrapExternal(TAGS.subject, message.subject.slice(0, SUBJECT_MAX), { vocabulary: VOCABULARY }),
  };
}

function change(act: Act, displayed: ReadonlyMap<string, Message>, directory: readonly Contact[]): Change {
  // Admission put the id in `displayed`; a miss here is a defect, not a user's error.
  const message = displayed.get(act.message_id);
  if (message === undefined) throw new InternalError("A staged act names a message the turn did not hold.");
  const { from, subject } = card(message);
  if (act.kind === "archive") return { kind: "archive", message_id: message.id, from, subject };
  if ("address" in act.to) return { kind: "forward", message_id: message.id, from, subject, to: { address: act.to.address } };
  const contactId = act.to.contact_id;
  const contact = directory.find((entry) => entry.contact_id === contactId);
  if (contact === undefined) throw new InternalError("A staged act names a contact the directory did not hold.");
  return {
    kind: "forward",
    message_id: message.id,
    from,
    subject,
    to: { contact_id: contact.contact_id, name: contact.name, address: contact.address },
  };
}
