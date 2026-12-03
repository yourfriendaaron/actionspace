/** Journey J1: a route registered by hand beside the mount. */
interface App {
  get(path: string, handler: (c: { text(body: string): Response }) => Response): void;
}

export function mountExtras(app: App): void {
  app.get("/v1/firms/export", (c) => c.text("id,name"));
}
