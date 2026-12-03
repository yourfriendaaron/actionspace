/**
 * `diffLines`: the line diff `DiffView` renders, a before and an after as
 * one list of kept, added and removed lines. Myers's O(ND) algorithm (the
 * shortest edit script), in-house rather than a dependency, because the
 * diff an agent shows is short and a line diff is all it needs.
 *
 * - **Lines.** A text splits on `\n` or `\r\n`; a trailing line break ends
 *   the last line rather than opening an empty one, and an empty text has no
 *   lines.
 * - **Order.** In each run of changes, the removed lines come first and the
 *   added after them, each in its own order, so a replaced line reads as the
 *   old one then the new.
 * - **Bounded.** The common head and tail are matched before the search, and
 *   a middle that needs more than `MAX_EDITS` edits is shown as all of its
 *   before removed and all of its after added: still a true diff, never a
 *   search that holds the page.
 */

export type DiffLineKind = "same" | "added" | "removed";

export interface DiffLine {
  readonly kind: DiffLineKind;
  readonly text: string;
}

/** The most edits the search makes before it reports the middle as replaced; its trace grows with the square of this. */
const MAX_EDITS = 1000;

function lines(text: string): string[] {
  if (text === "") return [];
  const split = text.split(/\r?\n/);
  if (split[split.length - 1] === "") split.pop();
  return split;
}

const same = (text: string): DiffLine => ({ kind: "same", text });
const added = (text: string): DiffLine => ({ kind: "added", text });
const removed = (text: string): DiffLine => ({ kind: "removed", text });

/** The shortest edit script from `a` to `b`, or `undefined` past `MAX_EDITS`. */
function myers(a: readonly string[], b: readonly string[]): DiffLine[] | undefined {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const offset = max + 1;
  // v[k + offset] is the furthest x reached on diagonal k = x - y.
  const v = new Int32Array(2 * max + 3);
  // trace[d] is v's diagonals -d..d after round d, for walking back.
  const trace: Int32Array[] = [];
  let found = -1;
  search: for (let d = 0; d <= Math.min(max, MAX_EDITS); d += 1) {
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0));
      let x = down ? (v[offset + k + 1] ?? 0) : (v[offset + k - 1] ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break search;
      }
    }
    trace.push(v.slice(offset - d, offset + d + 1));
  }
  if (found < 0) return undefined;

  const out: DiffLine[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d -= 1) {
    const previous = trace[d - 1] as Int32Array;
    const at = (k: number): number => previous[k + d - 1] ?? 0;
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const fromK = down ? k + 1 : k - 1;
    const fromX = at(fromK);
    const fromY = fromX - fromK;
    while (x > fromX && y > fromY) {
      out.push(same(a[x - 1] as string));
      x -= 1;
      y -= 1;
    }
    if (down) out.push(added(b[y - 1] as string));
    else out.push(removed(a[x - 1] as string));
    x = fromX;
    y = fromY;
  }
  while (x > 0 && y > 0) {
    out.push(same(a[x - 1] as string));
    x -= 1;
    y -= 1;
  }
  return out.reverse();
}

/** Each run of changes as its removed lines, then its added ones. */
function removedFirst(diff: readonly DiffLine[]): DiffLine[] {
  const out: DiffLine[] = [];
  let gone: DiffLine[] = [];
  let come: DiffLine[] = [];
  const flush = (): void => {
    out.push(...gone, ...come);
    gone = [];
    come = [];
  };
  for (const line of diff) {
    if (line.kind === "same") {
      flush();
      out.push(line);
    } else if (line.kind === "removed") gone.push(line);
    else come.push(line);
  }
  flush();
  return out;
}

/** The lines `after` keeps, adds and removes from `before`; see the module header. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = lines(String(before));
  const b = lines(String(after));
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) {
    tail += 1;
  }
  const middleA = a.slice(head, a.length - tail);
  const middleB = b.slice(head, b.length - tail);
  const middle = myers(middleA, middleB) ?? [...middleA.map(removed), ...middleB.map(added)];
  return removedFirst([...a.slice(0, head).map(same), ...middle, ...a.slice(a.length - tail).map(same)]);
}
