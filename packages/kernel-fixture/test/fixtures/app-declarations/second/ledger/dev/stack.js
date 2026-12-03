export function appStack(machine, app) {
  return [{ name: app.name, command: "pnpm", args: ["--filter", app.name, "dev"], env: { PORT: String(app.local.port), DATABASE: machine.databaseOf(app) }, beforeSeed: false }];
}
