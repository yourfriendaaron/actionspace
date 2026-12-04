/** The registry snapshot as both classifiers read it: its rows by name, and the plain-JSON helpers they share. */

import { registryEntries } from "../attestations.js";
import { stableStringify } from "../snapshot.js";

/** One row of a serialized registry. */
export type Entry = Record<string, unknown>;

/** The registry reader of `../attestations.js`: one reading of what a serialized registry is. */
export function entriesByName(value: unknown, label: string): Map<string, Entry> {
  const list = registryEntries(value);
  if (list === undefined) {
    throw new Error(`${label} is not a serialized registry: expected a list of capabilities.`);
  }
  const out = new Map<string, Entry>();
  for (const entry of list) {
    const name = entry["name"];
    if (typeof name === "string") out.set(name, entry);
  }
  return out;
}

/** JSON text parsed, or the value as given; unreadable text is a problem and an empty registry. */
export function parseJson(value: string | unknown, label: string, problems: string[]): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch (error) {
    problems.push(`${label} is not valid JSON: ${error instanceof Error ? error.message : ""}`);
    return [];
  }
}

export function isObject(value: unknown): value is Entry {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stringsIn(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/** Equal as JSON whatever the key order: a live row keeps declaration order, a committed snapshot sorts its keys. */
export function sameJson(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

/** A value on one line, as a finding prints it. */
export function oneLine(value: unknown): string {
  return stableStringify(value).replace(/\s+/g, " ").trim();
}
