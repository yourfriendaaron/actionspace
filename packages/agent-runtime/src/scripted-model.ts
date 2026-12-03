/**
 * The scripted model stand-in every slice 1 test drives (as-fsy "Local and
 * test"): a `NativeModel` that answers each round from a script, keyed by the
 * round number so a worker that restarts mid-task reads the same line again.
 * It never reaches a provider and reports a fixed spend per answered call.
 */
import { ModelCallFailed } from "@yourfriendaaron/capability";
import type { ReportedSpend } from "@yourfriendaaron/capability";
import type { NativeModel, NativeModelReply, NativeModelRequest } from "./native-harness.js";

export type ScriptedLine =
  /** The reply's output, checked by the harness as a real one is. */
  | { readonly output: unknown }
  /** The provider fails the first `attempts` attempts at this round, then answers `then`. */
  | { readonly fail_attempts: number; readonly then?: unknown; readonly charged?: boolean };

export interface ScriptedModel extends NativeModel {
  /** Every request, in order. */
  readonly calls: NativeModelRequest[];
}

export interface ScriptedModelOptions {
  /** Line `n - 1` answers round `n`. A round past the script fails. */
  readonly rounds: readonly ScriptedLine[];
  /** Reported per answered call. Default: 0.0012 USD. */
  readonly spend?: ReportedSpend;
  readonly usage?: { readonly input_tokens: number; readonly output_tokens: number };
}

export class ScriptedModelFailure extends Error {
  constructor(round: number, attempt: number) {
    super(`The scripted model fails round ${String(round)}, attempt ${String(attempt)}.`);
    this.name = "ScriptedModelFailure";
  }
}

export function scriptedModel(options: ScriptedModelOptions): ScriptedModel {
  const spend = options.spend ?? { currency: "USD", amount: "0.0012" };
  const calls: NativeModelRequest[] = [];
  const model = async (request: NativeModelRequest): Promise<NativeModelReply> => {
    calls.push(request);
    const line = options.rounds[request.round - 1];
    if (line === undefined) throw new ScriptedModelFailure(request.round, request.attempt);
    let output: unknown;
    if ("output" in line) {
      output = line.output;
    } else if (request.attempt < line.fail_attempts || line.then === undefined) {
      if (line.charged === true) throw new ModelCallFailed("The scripted provider failed after charging.", spend);
      throw new ScriptedModelFailure(request.round, request.attempt);
    } else {
      output = line.then;
    }
    return options.usage === undefined ? { output, spend } : { output, spend, usage: options.usage };
  };
  return Object.assign(model, { calls });
}
