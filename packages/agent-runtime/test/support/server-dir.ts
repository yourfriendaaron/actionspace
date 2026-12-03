import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Where the Temporal test server and dev server binaries are kept: the
 * user's cache directory, so every worktree and every CI job (the runner
 * mounts the repository's own cache there) reuses one download per SDK
 * version instead of fetching about 230 MB inside a test's setup. The SDK
 * locks a download in progress, so concurrent runs share it safely.
 */
export const TEST_SERVER_DIR = join(process.env["XDG_CACHE_HOME"] ?? join(homedir(), ".cache"), "temporal-test-server");
