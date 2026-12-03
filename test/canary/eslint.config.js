// The conformance pack over the reference adopter, in the shape
// contracts/guides/enforcement.md "Turning the pack on" prints.
import conformance from "@yourfriendaaron/conformance/eslint";
import tsParser from "@typescript-eslint/parser";

export default [
  // Build output, installed packages, and agent worktrees (`.worktrees`,
  // Claude Code's `.claude/worktrees`): each is another checkout.
  { ignores: ["**/dist/**", "**/dist-ui/**", "**/node_modules/**", "**/.worktrees/**", "**/.claude/worktrees/**"] },
  conformance.configs.recommended,
  conformance.configs.exportTypes,
  conformance.configs.reactHooks,
  {
    files: ["**/*.ts", "**/*.mts", "**/*.cts", "**/*.tsx"],
    languageOptions: { parser: tsParser, ecmaVersion: 2023, sourceType: "module" },
  },
];
