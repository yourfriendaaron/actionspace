/**
 * Carbon `Pagination`'s `pageSizes` and starting size: the sizes every list
 * capability accepts (`API-10`), repeated because this package does not depend
 * on the runtime; `packages/conformance/test/page-sizes.test.ts` pins them equal.
 */
export const PAGE_SIZES = [10, 20, 30, 40, 50] as const;
export const DEFAULT_PAGE_SIZE = PAGE_SIZES[0];
