# kernel

The canary's kernel app: the deploy's migrate, which applies runtime-pg's
control tables, the kernel package's migrations and role split, and each
declared app's migrations with its role split, all on one database. Every app
the kernel serves comes from its `app.json` and the `kernel.json` beside it
(`ARCH-26`), so this directory names none.

`node apps/kernel/dist/migrate.js production` with
`KERNEL_MIGRATION_DATABASE_URL` set to the migration login's connection
string; `local` in place of `production` also applies an app declared not to
deploy.

`node apps/kernel/dist/local.js <app>` is the local real stack's kernel on the
migrated database: the dev-stack pack's stand-in identity provider, the
reconcile, the cold start of the named app's web client, the seeded member
given every app's role, then the kernel package's `main` serve over TLS on
loopback. `src/config/local.ts` names the environment it reads.

The canary builds, lints and unit-tests these two programs but never runs
them: it has no database tier, so a migrate or a boot that fails only against
Postgres passes the canary.
