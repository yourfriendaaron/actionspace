/**
 * The inbox's records, behind the pipeline's one transaction (`DATA-14`).
 * Everything an admission check reads is a row this interface wrote: the ids
 * a turn displayed, the directory, the confirmations it staged. Message text
 * is held raw on purpose; it is wrapped where it reaches a model or a caller
 * (`SEC-08`), never sanitized here.
 */
import { InternalError } from "../../index.js";

/** One message in a user's mailbox. Every field but the ids and `received_at` is ingested external text. */
export interface Message {
  id: string;
  owner_sub: string;
  /** The app's own ingest timestamp: system metadata. */
  received_at: string;
  /** Sender-declared, so ingested (`SEC-08b`). */
  from_name: string;
  from_address: string;
  subject: string;
  body: string;
  state: "inbox" | "archived";
}

/** One directory entry: the app's own record of a person mail may be forwarded to. */
export interface Contact {
  contact_id: string;
  name: string;
  role: string;
  address: string;
}

/** Where a forward goes: a directory entry, or an address the user typed (which the app records nothing about). */
export type Recipient = { contact_id: string } | { address: string };

/** An act as the app holds it once admitted or staged: every id in it was checked against a record. */
export type Act =
  | { kind: "archive"; message_id: string }
  | { kind: "forward"; message_id: string; to: Recipient };

/** What an act did once its capability ran. */
export type Done =
  | { kind: "archive"; message_id: string; state: "archived" }
  | { kind: "forward"; message_id: string; forward_id: string; state: "sending" };

/** One listed act of a confirmation: the confirmation and the act's position in it. */
export interface ActRef {
  confirmation_id: string;
  position: number;
}

export interface Confirmation {
  confirmation_id: string;
  conversation_id: string;
  owner_sub: string;
  /** The turn that staged it. */
  turn: number;
  /** `lapsed` once the user sends another message in the conversation (`SEC-21b`); `superseded` once the person's edit staged a newer one (`MCP-36`). */
  state: "open" | "confirmed" | "lapsed" | "superseded";
  acts: Act[];
}

export interface InboxTransaction {
  /** A new conversation for its owner; turns are numbered from 1. */
  startConversation(args: { owner_sub: string }): Promise<{ conversation_id: string }>;
  /**
   * Records the user's message as the next turn and returns its number, or
   * `undefined` where the conversation is not the owner's. Numbering and the
   * insert are one statement.
   */
  openTurn(args: { conversation_id: string; owner_sub: string }): Promise<{ turn: number } | undefined>;
  /** Moves every open confirmation in the conversation to `lapsed`; returns how many moved. */
  lapseOpenConfirmations(args: { conversation_id: string }): Promise<number>;
  /** The owner's inbox, newest first, at most `limit` messages. Archived mail is not listed. */
  inboxPage(args: { owner_sub: string; limit: number }): Promise<Message[]>;
  /** One of the owner's messages, whatever its state; `undefined` for another owner's. */
  findMessage(args: { owner_sub: string; message_id: string }): Promise<Message | undefined>;
  /** The owner's messages among `ids`, whatever their state; one read, not one per id. */
  findMessages(args: { owner_sub: string; ids: readonly string[] }): Promise<Message[]>;
  /** `SEC-21a`: the ids this turn showed the user, written from the app's own read. */
  recordDisplayed(args: { conversation_id: string; turn: number; message_ids: readonly string[] }): Promise<void>;
  /** The ids displayed in this conversation in `from_turn` or later. */
  displayedSince(args: { conversation_id: string; from_turn: number }): Promise<Set<string>>;
  directory(): Promise<Contact[]>;
  stageConfirmation(args: {
    conversation_id: string;
    owner_sub: string;
    turn: number;
    acts: readonly Act[];
  }): Promise<{ confirmation_id: string }>;
  findConfirmation(args: { confirmation_id: string; owner_sub: string }): Promise<Confirmation | undefined>;
  /** Moves an open confirmation to `superseded` in one conditional statement; false where it was not open. */
  supersedeConfirmation(args: { confirmation_id: string }): Promise<boolean>;
  /** Moves an open confirmation to `confirmed` in one conditional statement; false where it was not open. */
  closeConfirmation(args: { confirmation_id: string }): Promise<boolean>;
  /**
   * `SEC-21b`'s "once": the result an act of a confirmation recorded, if it
   * ran. A row of its own per act, not a column of the confirmation, so the
   * act's unit never writes the row its caller's unit holds.
   */
  actDone(args: ActRef): Promise<Done | undefined>;
  /** Records the act's result in the act's own unit; false where one is recorded (a unique insert). */
  recordActDone(args: ActRef & { done: Done }): Promise<boolean>;
  /** `already` where the message was archived before. */
  archive(args: { owner_sub: string; message_id: string }): Promise<"archived" | "already" | "not_found">;
  /** Records the outgoing copy the mail effect sends after commit. */
  queueForward(args: {
    owner_sub: string;
    message_id: string;
    to_address: string;
  }): Promise<{ forward_id: string }>;
}

const METHODS = [
  "startConversation",
  "openTurn",
  "lapseOpenConfirmations",
  "inboxPage",
  "findMessage",
  "findMessages",
  "recordDisplayed",
  "displayedSince",
  "directory",
  "stageConfirmation",
  "findConfirmation",
  "closeConfirmation",
  "supersedeConfirmation",
  "actDone",
  "recordActDone",
  "archive",
  "queueForward",
] as const;

/** Narrow once at persistence, not by casting ctx.db in every capability. */
export function inboxTransaction(handle: unknown): InboxTransaction {
  if (
    typeof handle !== "object" || handle === null ||
    METHODS.some((method) => typeof (handle as Record<string, unknown>)[method] !== "function")
  ) {
    throw new InternalError("The inbox transaction adapter is not configured.");
  }
  return handle as InboxTransaction;
}
