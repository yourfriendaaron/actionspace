/**
 * Issuing an interaction and taking its answer (`MCP-34`, `MCP-35`), for
 * any interaction `defineInteraction` made. The stored record is the trust
 * boundary: an answer is read from the action's `context` against what the
 * record allows, and nothing else the client sends is trusted. Every refusal
 * names what is wrong in a fixed code:
 *
 * - no such record, or another subject's: 404, as one the caller cannot see
 *   is (`AUTHZ-` 404 over 403);
 * - superseded by a newer ask, or past its expiry: `410 superseded` or
 *   `410 expired`;
 * - answered already with a different answer: 409; the same answer again
 *   replays the recorded result, so answering is idempotent on the id;
 * - an answer the record does not allow (a key the surface never bound, an
 *   option it never issued for that key, a value the interaction's answer
 *   schema refuses): 422.
 */
import { canonicalize } from "../canonical.js";
import { Conflict, Gone, InternalError, InvalidInput, NotFound } from "../errors.js";
import type { ProblemIssue } from "../errors.js";
import type { UnitHandle } from "../ports.js";
import type { A2uiActionMessage } from "./a2ui.js";
import type { AnswerValue, Catalog } from "./catalog.js";
import { A2UI_VERSION } from "./catalog.js";
import type { Interaction, RecordLabels } from "./define.js";
import { composeKit, DECLINED } from "./define.js";
import { INTERACTION_TTL_SECONDS, InteractionRecord } from "./interaction.js";
import type { InteractionResult, InteractionSpec, InteractionStore } from "./interaction.js";

/** The resource type an interaction's refusals and audit rows name. */
export const INTERACTION_RESOURCE = "interaction";

/** A fresh interaction id: `isf_` and 128 random bits. */
export function newInteractionId(): string {
  return `isf_${globalThis.crypto.randomUUID().replaceAll("-", "")}`;
}

/** The record ids an input names, each once: what the app must hold a record of before anything is composed. */
export function refsOf(interaction: Interaction, input: Record<string, unknown>): string[] {
  return [...new Set(interaction.refs?.(input) ?? [])];
}

/** An unlabelled ref as the 422 the ask is refused with (`SEC-21a`). */
export function refuseUnshown(refs: readonly string[], records: RecordLabels): void {
  const unknown = refs.filter((id) => !records.has(id));
  if (unknown.length > 0) {
    throw new InvalidInput(unknown.map(() => ({ path: "input", code: "option_not_recorded", message: "An option names a record this turn did not show." })));
  }
}

/**
 * Composes and stores a new interaction for `subject` in `context_id`,
 * superseding every open one there first, so only the newest ask can be
 * answered (`MCP-35`). `input` is the tool's checked input; `records` holds
 * the app's view of every id its refs name. The composed surface is read
 * against `catalog` before it is stored: one outside it is a defect, never
 * sent.
 */
export async function issueInteraction(args: {
  store: InteractionStore;
  unit: UnitHandle;
  catalog: Catalog;
  interaction: Interaction;
  subject: string;
  context_id: string;
  input: Record<string, unknown>;
  records: RecordLabels;
  now: Date;
  ttl_seconds?: number;
  id?: string;
}): Promise<InteractionRecord> {
  const input = args.interaction.input.parse(args.input) as Record<string, unknown>;
  refuseUnshown(refsOf(args.interaction, input), args.records);
  const id = args.id ?? newInteractionId();
  const { kit, options } = composeKit(args.records);
  const composed = args.interaction.compose(input, kit);
  const surface = [{
    version: A2UI_VERSION,
    createSurface: { surfaceId: id, catalogId: args.catalog.id, components: [...composed.components], dataModel: { answer: { ...composed.answer } } },
  }];
  const read = args.catalog.read(surface);
  if ("refusal" in read) throw new InternalError(`Interaction ${args.interaction.name} composed a surface outside its catalog (${read.refusal.code} at ${read.refusal.path}).`);
  const record = InteractionRecord.parse({
    id,
    subject: args.subject,
    context_id: args.context_id,
    tool: args.interaction.name,
    spec: { input, surface, answers: read.surface?.answers ?? {}, options },
    status: "issued",
    issued_at: args.now,
    expires_at: new Date(args.now.getTime() + (args.ttl_seconds ?? INTERACTION_TTL_SECONDS) * 1000),
    answered_at: null,
    answer: null,
  });
  await args.store.supersede(args.unit, { subject: args.subject, context_id: args.context_id });
  await args.store.insert(args.unit, record);
  return record;
}

const refuse = (issues: ProblemIssue[]): never => {
  throw new InvalidInput(issues);
};
const issueAt = (path: string, code: string, message: string): ProblemIssue => ({ path: `context.${path}`, code, message });

function onlyKeys(context: Record<string, AnswerValue>, allowed: readonly string[]): void {
  const extra = Object.keys(context).filter((key) => !allowed.includes(key));
  if (extra.length > 0) refuse(extra.map((key) => issueAt(key, "not_asked", "This interaction asked for no such value.")));
}

/** Each option key the person sent, as the record id it stands for, if the record issued it for that key. */
function mapOptions(spec: InteractionSpec, key: string, value: AnswerValue): unknown {
  const allowed = spec.answers[key];
  if (allowed === null || allowed === undefined || value === null) return value;
  const one = (each: unknown, path: string): string => {
    if (typeof each !== "string" || !allowed.includes(each) || spec.options[each] === undefined) {
      return refuse([issueAt(path, "option_not_issued", "That option was not offered.")]);
    }
    return spec.options[each];
  };
  return Array.isArray(value) ? [...new Set(value.map((each, index) => one(each, `${key}.${String(index)}`)))] : one(value, key);
}

/** The typed result an action gives, checked against what the record allows and the interaction's answer schema. */
export function readAnswer(interaction: Interaction, spec: InteractionSpec, message: A2uiActionMessage): InteractionResult {
  const { name, context } = message.action;
  if (name !== "submit" && name !== "cancel") {
    return refuse([{ path: "action.name", code: "not_an_answer", message: "This action does not answer an interaction." }]);
  }
  if (name === "cancel") {
    onlyKeys(context, []);
    return interaction.cancel?.(spec.input) ?? DECLINED;
  }
  onlyKeys(context, Object.keys(spec.answers));
  const values: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(context)) values[key] = mapOptions(spec, key, value);
  const parsed = interaction.answer(spec.input).safeParse(values);
  if (!parsed.success) {
    return refuse(parsed.error.issues.map((issue) => {
      const code = (issue as { params?: { code?: unknown } }).params?.code;
      return issueAt(issue.path.map(String).join(".") || "answer", typeof code === "string" ? code : issue.code, issue.message);
    }));
  }
  return interaction.resume(parsed.data, spec.input);
}

/**
 * Takes the person's answer to an interaction, once (`MCP-35`). The answer
 * is read against the stored record before the record moves, so a refused
 * answer leaves it open to a corrected one. `interactions` are the app's,
 * by name: the one that issued the record reads the answer. `context_id`,
 * when given, is the conversation the answer arrives in: a record asked in
 * another is not found, the same as another subject's.
 */
export async function answerInteraction(args: {
  store: InteractionStore;
  unit: UnitHandle;
  interactions: readonly Interaction[];
  subject: string;
  context_id?: string;
  message: A2uiActionMessage;
  now: Date;
}): Promise<{ record: InteractionRecord; answer: InteractionResult; replayed: boolean }> {
  const id = args.message.action.surfaceId;
  const record = await args.store.get(args.unit, id);
  if (record === undefined || record.subject !== args.subject || (args.context_id !== undefined && record.context_id !== args.context_id)) {
    throw new NotFound(INTERACTION_RESOURCE, id);
  }
  if (record.status === "superseded") throw new Gone("A newer question replaced this one. Nothing was answered.", "superseded");
  const interaction = args.interactions.find((each) => each.name === record.tool);
  if (interaction === undefined) throw new InternalError(`No interaction named ${record.tool} reads this answer.`);
  const answer = readAnswer(interaction, record.spec, args.message);
  if (record.status === "answered") {
    if (record.answer !== null && canonicalize(record.answer) === canonicalize(answer)) return { record, answer: record.answer, replayed: true };
    throw new Conflict("interaction_answered", "This question was already answered.");
  }
  if (record.expires_at <= args.now) throw new Gone("This question expired. Nothing was answered.", "expired");
  if (!(await args.store.answer(args.unit, { id, subject: args.subject, now: args.now, answer }))) {
    // A concurrent answer won the conditional write: read what it recorded.
    const after = await args.store.get(args.unit, id);
    if (after?.status === "answered" && after.answer !== null && canonicalize(after.answer) === canonicalize(answer)) {
      return { record: after, answer: after.answer, replayed: true };
    }
    if (after?.status === "answered") throw new Conflict("interaction_answered", "This question was already answered.");
    throw new Gone("This question is no longer open. Nothing was answered.", after?.status === "superseded" ? "superseded" : "expired");
  }
  return { record: { ...record, status: "answered", answered_at: args.now, answer }, answer, replayed: false };
}
