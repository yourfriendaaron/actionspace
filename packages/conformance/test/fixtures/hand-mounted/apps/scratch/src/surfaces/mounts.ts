/** The library's mounts and the paths the tables name: what a surface holds. */
type Handler = (c: { text(body: string): Response; req: { raw: Request } }) => Response | Promise<Response>;
interface App {
  get(path: string, handler: Handler): void;
  post(path: string, handler: Handler): void;
  all(path: string, handler: Handler): void;
  use(handler: (c: unknown, next: () => Promise<void>) => Promise<void>): void;
}
declare function mountRest(app: App, deps: object): void;
declare function mcpHttpHandler(deps: object): (request: Request) => Promise<Response>;
declare function runJob(args: { capability: string; correlation_id: string }, deps: object): Promise<unknown>;
declare function runCli(argv: readonly string[], deps: object): Promise<unknown>;

export async function mountAll(app: App, deps: object, seen: Map<string, number>): Promise<void> {
  app.use(async (_c, next) => {
    await next();
  });
  app.get("/health", (c) => c.text("ok"));
  app.get("/.well-known/oauth-protected-resource", (c) => c.text("{}"));
  const mcp = mcpHttpHandler(deps);
  app.all("/mcp", (c) => mcp(c.req.raw));
  app.post("/hooks/billing", (c) => c.text("accepted"));
  mountRest(app, deps);
  await runJob({ capability: "sync_firms", correlation_id: "cor_1" }, deps);
  await runCli(["sync_firms"], deps);
  seen.set("mounted", (seen.get("mounted") ?? 0) + 1);
  seen.delete("pending");
}
