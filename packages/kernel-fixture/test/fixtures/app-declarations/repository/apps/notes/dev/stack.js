export function appStack(machine, app) {
  return [
    { name: `${app.name}-migrate`, command: "pnpm", args: ["--filter", app.name, "migrate"], env: { DATABASE: machine.databaseOf(app) }, oneShot: true, beforeSeed: false },
    { name: app.name, command: "pnpm", args: ["--filter", app.name, "dev"], env: { PORT: String(app.local.port), DATABASE: machine.databaseOf(app) }, beforeSeed: false },
  ];
}
