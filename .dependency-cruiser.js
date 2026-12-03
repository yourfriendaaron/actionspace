// The conformance pack's layer boundaries over this repository
// (contracts/guides/enforcement.md, "Layer boundaries"). Imports the BUILT
// package by name, as an adopter does, so a broken `exports` map fails here
// (`pnpm run lint` builds it first). With no `apps/`, only `no-circular` (over
// the reference runtime) and `no-package-to-app` are live here;
// `boundaries.test.ts` proves the rest fire on fixtures.
import { layerBoundaries } from "@yourfriendaaron/conformance/boundaries";

const boundaries = layerBoundaries();

export default {
  forbidden: boundaries.forbidden,
  options: {
    ...boundaries.options,
    // Test fixtures are deliberate violations (asserted by the boundary
    // tests); `storybook-static` is minified vendor build output; an agent's
    // worktree (`.worktrees`, `.claude/worktrees`) is another checkout.
    exclude: {
      path: "(?:^|/)(?:node_modules|dist|build|coverage|storybook-static|\\.worktrees|\\.claude/worktrees)/|(?:^|/)test/fixtures/",
    },
    tsConfig: { fileName: "tsconfig.base.json" },
  },
};
