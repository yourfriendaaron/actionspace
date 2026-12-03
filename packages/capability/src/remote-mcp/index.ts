// SECURITY: the remote MCP connector's public face: delegated OAuth tokens pass through what it exports (CONN-06, SEC-05).
/** An app as an OAuth MCP client of a vendor's remote MCP server, and the kit its adapter passes (`CONN-02`, `CONN-03`). */
export * from "./connector.js";
export * from "./kit.js";
