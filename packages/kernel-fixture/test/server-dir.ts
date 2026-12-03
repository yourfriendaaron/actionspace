import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Where the fault-injection runs keep Temporal's test server binary: the
 * directory agent-runtime's tests use (its test/support/server-dir.ts),
 * restated because the fixture adopter imports no file outside itself.
 */
export const TEST_SERVER_DIR = join(process.env["XDG_CACHE_HOME"] ?? join(homedir(), ".cache"), "temporal-test-server");
