# desk

The canary's app with learning writes and no agents: notes written, listed
and erased, a tone learned from a member's own notes, the change read, and a
wall display.

- `list_notes` is off mcp, job and cli: CAP-15 (d), only the desk's screen lists notes.
- `record_note` is off mcp and cli: CAP-15 (d), members write notes on the screen and the import job writes the rest.
- `erase_note` is off mcp, job and cli: CAP-15 (b), a hard delete.
- `learn_tone` is off cli: CAP-15 (d), only the app's own job learns a tone.
- `list_changes` is off mcp, job and cli: CAP-15 (d), the screen's live layer polls it over rest.

`node apps/desk/dist/serve.js` serves desk's REST surface and its built UI
(`dist-ui`) over TLS on loopback, signing people in through the kernel with
the web sign-in kit. `src/config.ts` names the environment it reads.
