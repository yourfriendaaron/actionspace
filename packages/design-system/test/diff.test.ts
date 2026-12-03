/**
 * `diffLines`: the shortest line diff from a before to an after, kept lines
 * marked `same`, each run of changes its removed lines then its added ones.
 */

import { describe, expect, it } from "vitest";

import { diffLines } from "../src/index.js";

const same = (text: string) => ({ kind: "same", text });
const added = (text: string) => ({ kind: "added", text });
const removed = (text: string) => ({ kind: "removed", text });

describe("diffLines", () => {
  it("keeps every line of an unchanged text", () => {
    expect(diffLines("a\nb\nc", "a\nb\nc")).toEqual([same("a"), same("b"), same("c")]);
  });

  it("reads two empty texts as no lines", () => {
    expect(diffLines("", "")).toEqual([]);
  });

  it("adds every line of an after with no before, and removes every line of a before with no after", () => {
    expect(diffLines("", "a\nb")).toEqual([added("a"), added("b")]);
    expect(diffLines("a\nb", "")).toEqual([removed("a"), removed("b")]);
  });

  it("shows a replaced line as the old one removed, then the new one added", () => {
    expect(diffLines("Where: Room 4B\nWhen: 10:00", "Where: Room 2A\nWhen: 10:00")).toEqual([
      removed("Where: Room 4B"),
      added("Where: Room 2A"),
      same("When: 10:00"),
    ]);
  });

  it("finds an insertion and a deletion in the middle without touching the lines around them", () => {
    expect(diffLines("a\nb\nc\nd", "a\nc\nx\nd")).toEqual([
      same("a"),
      removed("b"),
      same("c"),
      added("x"),
      same("d"),
    ]);
  });

  it("is the shortest edit: one moved block costs its own lines, not the whole text", () => {
    const diff = diffLines("1\n2\n3\n4\n5\n6", "4\n5\n6\n1\n2\n3");
    expect(diff.filter((line) => line.kind !== "same")).toHaveLength(6);
    expect(diff.filter((line) => line.kind === "same")).toHaveLength(3);
  });

  it("puts a run's removed lines before its added ones, each in its own order", () => {
    expect(diffLines("x\na\nb\ny", "x\nc\nd\ny")).toEqual([
      same("x"),
      removed("a"),
      removed("b"),
      added("c"),
      added("d"),
      same("y"),
    ]);
  });

  it("reads a trailing line break as the end of the last line, and \\r\\n as one break", () => {
    expect(diffLines("a\nb\n", "a\r\nb")).toEqual([same("a"), same("b")]);
  });

  it("keeps an empty line in the middle of a text as a line", () => {
    expect(diffLines("a\n\nb", "a\nb")).toEqual([same("a"), removed(""), same("b")]);
  });

  it("reports a large rewrite as a true diff, every old line removed and every new one added", () => {
    const before = Array.from({ length: 3000 }, (_, index) => `old ${String(index)}`).join("\n");
    const after = Array.from({ length: 3000 }, (_, index) => `new ${String(index)}`).join("\n");
    const diff = diffLines(`keep\n${before}\nkeep end`, `keep\n${after}\nkeep end`);
    expect(diff[0]).toEqual(same("keep"));
    expect(diff[diff.length - 1]).toEqual(same("keep end"));
    expect(diff.filter((line) => line.kind === "removed")).toHaveLength(3000);
    expect(diff.filter((line) => line.kind === "added")).toHaveLength(3000);
    expect(diff[1]).toEqual(removed("old 0"));
    expect(diff[3001]).toEqual(added("new 0"));
  });
});
