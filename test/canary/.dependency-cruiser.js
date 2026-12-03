// The conformance pack's layer boundaries, imported by package name.
import { layerBoundaries } from "@yourfriendaaron/conformance/boundaries";

const boundaries = layerBoundaries();

export default {
  forbidden: boundaries.forbidden,
  options: {
    ...boundaries.options,
    // Build output, installed packages, and agent worktrees: another checkout.
    exclude: { path: "(?:^|/)(?:node_modules|dist|dist-ui|\\.worktrees|\\.claude/worktrees)/" },
    tsConfig: { fileName: "tsconfig.base.json" },
  },
};
