/**
 * The adopter's live-support module `templates/golden-set.test.ts` imports as
 * `./support.js`: the module its app's live tests stand the app up with. This
 * stub stands in so the template typechecks (`tsconfig.test.json` merges this
 * directory with the repository root through `rootDirs`); Vitest collects no
 * file here.
 */
export interface StandingApp {
  /** One `POST` to the REST surface as a seeded principal, under `scopes` where given. */
  post(
    as: string,
    path: string,
    body: unknown,
    scopes?: readonly string[],
  ): Promise<{ status: number; body: { items?: { title: string }[] } }>;
  close(): Promise<void>;
}

/** Stands the app up on an isolated database with its seed loaded. */
export async function standUp(): Promise<StandingApp> {
  throw new Error("the golden-set template's support stub is never run");
}
