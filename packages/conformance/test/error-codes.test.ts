/**
 * One standard error-code set (`contracts/errors.md` `ERR-03`), held twice
 * because the design system does not depend on the capability package: the
 * runtime's `STATUS_BY_CODE` and the design system's `errorCodes`. This pins
 * them equal, in order, and pins the one code that has a status but no screen.
 */
import { describe, expect, it } from "vitest";
import { STATUS_BY_CODE } from "../../capability/src/errors.js";
import { errorCodes, stateForCode } from "../../design-system/src/error-codes.js";

describe("the standard error codes", () => {
  it("are the same list in the capability runtime and the design system", () => {
    expect([...errorCodes]).toEqual(Object.keys(STATUS_BY_CODE));
  });

  it("gives client_outdated 426 in both maps (ERR-14)", () => {
    expect(STATUS_BY_CODE.client_outdated).toBe(426);
    expect(errorCodes).toContain("client_outdated");
  });

  it("shows no screen state for client_outdated, which the live layer reloads (ERR-14, DSN-18)", () => {
    expect(stateForCode("client_outdated")).toBeNull();
  });
});
