import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

// Half the machine's threads. Vitest treats an explicit maxWorkers as exact,
// so it is computed here rather than left to its default of every thread.
const maxWorkers = Math.max(1, Math.floor(availableParallelism() / 2));

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts", "apps/*/test/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    maxWorkers,
  },
});
