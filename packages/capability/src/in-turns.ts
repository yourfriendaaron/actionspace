/**
 * `ARCH-22k`: rows in turns by whose each is, in the order given within each,
 * so one person's backlog never holds back everyone else's.
 */
export function inTurns<Row>(rows: readonly Row[], whose: (row: Row) => string | undefined): Row[] {
  const turns = new Map<string | undefined, number>();
  return rows
    .map((row) => {
      const turn = turns.get(whose(row)) ?? 0;
      turns.set(whose(row), turn + 1);
      return { row, turn };
    })
    .sort((a, b) => a.turn - b.turn)
    .map(({ row }) => row);
}
