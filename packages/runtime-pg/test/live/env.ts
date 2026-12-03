/**
 * The live tier's one door to the process environment (`SEC-04`,
 * `no-raw-env`; named as the accessor in `eslint.config.js`). Test-only. A
 * missing or malformed `LIVE_DB_*` variable throws at import. The password
 * reaches `psql` only through the child environment, never a command line.
 */

import { readLiveDbConfig } from "../../src/test-support/index.js";

export const liveDbConfig = readLiveDbConfig(process.env);

export const LIVE_DB_PSQL_ENV = "LIVE_DB_PSQL";

export const liveDbPassword = liveDbConfig.password ?? "";

/** The executable of `execFile`, never an argument, so no value can be read as an option. */
export const liveDbPsql = process.env[LIVE_DB_PSQL_ENV]?.trim() || "psql";

export const LIVE_VECTOR_MEASURE_ENV = "LIVE_VECTOR_MEASURE";

/**
 * The embedding widths, comma-separated, at which `vector-measure.test.ts`
 * runs its 100,000-entry measurement. Unset, that file runs its small guard
 * alone, which is what the live tier runs.
 */
export const liveVectorMeasureWidths: readonly number[] = (process.env[LIVE_VECTOR_MEASURE_ENV] ?? "")
  .split(",")
  .map((part) => part.trim())
  .filter((part) => part.length > 0)
  .map((part) => {
    const width = Number(part);
    if (!Number.isInteger(width) || width < 2 || width > 2000) {
      throw new Error(`${LIVE_VECTOR_MEASURE_ENV} names "${part}", which is not an embedding width from 2 to 2000.`);
    }
    return width;
  });

/**
 * Inherited `PG*` variables are dropped so a developer's libpq settings cannot
 * change what is tested; `PGPASSWORD` and `PGSSLMODE` come from the typed
 * configuration (`SEC-05`).
 */
export function liveDbChildEnv(password: string = liveDbPassword): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PG")));
  return { ...inherited, PGPASSWORD: password, PGSSLMODE: liveDbConfig.sslmode };
}
