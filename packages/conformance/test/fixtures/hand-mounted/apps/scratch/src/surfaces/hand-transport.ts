/** An agent endpoint built by hand: the transport, its 401 and its session id are the app's own. */
declare class McpServer {
  constructor(info: { name: string; version: string });
  connect(transport: object): Promise<void>;
}
/** The SDK's class, under its own name. */
declare class WebStandardStreamableHTTPServerTransport {
  constructor(options: { sessionIdGenerator: () => string });
  handleRequest(request: Request): Promise<Response>;
}
declare function mountMcp(server: McpServer, deps: object): void;
declare function verify(request: Request): Promise<object | undefined>;

export async function agent(request: Request, deps: object): Promise<Response> {
  const ctx = await verify(request);
  if (ctx === undefined) {
    return new Response(null, { status: 401, headers: { "WWW-Authenticate": 'Bearer resource_metadata="https://crm.acme.com/meta"' } });
  }
  const server = new McpServer({ name: "scratch", version: "1.0.0" });
  mountMcp(server, { ...deps, ctx });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => String(Date.now()) });
  await server.connect(transport);
  return transport.handleRequest(request);
}
