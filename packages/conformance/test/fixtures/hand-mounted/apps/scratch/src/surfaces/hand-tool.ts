/** A tool registered by hand: it skips the pipeline and carries no derived annotation. */
interface Server {
  registerTool(name: string, config: { description: string }, handler: (args: unknown) => unknown): void;
}

export function mountExtras(server: Server): void {
  server.registerTool("crm_export_firms", { description: "Export firms." }, (args) => args);
}
