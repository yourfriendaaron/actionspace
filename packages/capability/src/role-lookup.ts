/**
 * The kernel's service-scoped role read (`IDN-12` 12c), as an app's work that
 * runs without a person's token refreshes its record of who holds which of
 * its roles. The adopter's kernel builds the endpoint, `read_app_roles`
 * (`guides/kernel-runsheet.md` "Stage 7: Address lookup"); the app binds this
 * port to it in its composition root, and tests bind `createTestRoleLookup`.
 */

/**
 * Resolves kernel subjects to their current role names on the calling app.
 * A subject absent from the answer holds no role on the app now, so the app
 * empties its record of that person's roles; an answered subject's names
 * replace the record whole.
 */
export interface RoleLookup {
  /** Throws `AddressBatchTooLarge` for more than `ADDRESS_LOOKUP_BATCH_LIMIT` subjects. */
  lookup(subjects: readonly string[]): Promise<ReadonlyMap<string, readonly string[]>>;
}
