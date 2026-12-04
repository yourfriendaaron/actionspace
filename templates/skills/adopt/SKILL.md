---
name: adopt
description: "Moves this repository up an actionspace release in one sitting: bump every @yourfriendaaron pin to one version, run the upgrade steps the new contracts package ships, then run this repository's own lint and tests. Use on 'adopt actionspace', 'actionspace updated', 'get us to <version>', 'bump actionspace' or a Renovate pull request for the @yourfriendaaron packages; also answers candidate packs actionspace sends for this repository's ask, and is how that ask is sent. Skipped when the pins already hold the target."
---

# adopt

A release's ask is its upgrade manifest, read from the newly installed
`@yourfriendaaron/contracts`, never from memory.

## Skip when

Every `@yourfriendaaron/*` pin already names the target. A release the
director has held waits for them.

## Steps

1. **Bead and worktree.** Note the old version (the pins in `package.json`)
   and the target (the named one, else the newest stable). Create one bead
   and cut a worktree:
   `git worktree add <root>/<branch> -b <branch> && pnpm install`, where
   `<root>` is `.claude/worktrees` under Claude Code and `.worktrees` under
   any other harness.
2. **Bump.** When `ADOPTION-MANIFEST.md` "What is adopted" names a bump
   command (a repository that vendors the packages as tarballs through pnpm
   overrides, where an edited pin installs nothing), run it with the target.
   Otherwise move every `@yourfriendaaron/*` pin, in every `package.json`, to
   the target, then run an unfrozen install with the token in that one
   command's environment, through the `~/.npmrc` line ADOPTION.md gives:
   `NODE_AUTH_TOKEN=$(gh auth token) pnpm install`. Either way, end with
   `node -p "require('@yourfriendaaron/contracts/package.json').version"`:
   anything but the target means the bump installed nothing, so stop and fix
   the route before step 3. Candidate packs (below) install the same way,
   with the packs as the tarballs: in `pnpm-workspace.yaml` `overrides:`,
   each `@yourfriendaaron/<name>` this repository installs maps to
   `file:<its pack>.tgz` (a pack for a package it does not install is
   skipped). Install with no registry token or other secret in the
   environment, from an empty one that prints nothing, with a scratch home
   so `~/.npmrc` and the other files there stay out of reach and the pnpm
   store shared: `h=$(mktemp -d) s=$(pnpm store path)`, then
   `env -i PATH="$PATH" HOME="$h" pnpm_config_store_dir="$s" pnpm install --trust-lockfile`.
   `--trust-lockfile` takes the committed lockfile's entries as already
   checked: without it pnpm verifies every entry against its supply-chain
   policy first, fetching the old core entries' registry metadata, which
   answers 401 with no token before any pack is used.
   The check prints the candidate's version, `0.0.0-g<short commit>`.
3. **Read the manifests.**
   `node_modules/.bin/upgrade-manifest show --from <old>` prints every
   stable manifest above the old version, oldest first. For each entry in
   `steps`, `migrations`, `roles_and_production`, `exports`, `fixtures`,
   `log_events`, `rule_meanings`, `goes_red` and `traps`, decide whether it
   holds here and list the ones that do on the bead, in one note. With no
   `upgrade-manifest` bin, or an `uncovered` note, read those releases'
   notes (`gh release view v<version> --repo yourfriendaaron/actionspace`).
4. **Apply.** `node_modules/.bin/upgrade-manifest apply --from <old> --root .`
   runs every step's `apply` script from this root; review its diff. Then
   each listed step it did not apply, in manifest order. Fix every test a
   `fixtures` entry's `grep` finds. Paste the `migrations` grants into
   `role-split.sql`; add each `exports` entry to the export battery and each
   logged `log_events` entry to the catalogue. A `goes_red` check may warn
   until its `error` release and is fixed before it.
5. **Local stand-ins.** For each local stand-in the release replaces, point
   the stand-in's own tests at the shipped piece, changing nothing but
   imports and exactly the differences the release or candidate names, and
   run them. All pass: delete the stand-in. Any fails, or a named
   difference this repository does not accept: keep it, record on the bead
   which tests fail or which difference and why, and send the gap as an
   ask (step 9), or, on a candidate, as "change the package".
6. **Doctrine.** `pnpm run routing`; re-read each citation whose rule ID
   vanished or heading moved; delete a departure the new text took up.
7. **Test.** Run this repository's own `pnpm lint` and `pnpm test`
   (`pnpm test:live` when the move touches the database), then commit the
   whole move. A fix after a failure is a new commit.
8. **Ship and deploy** follow `flow-ship`: a bump waits for "ship it", every
   deploy for "deploy it". Before the deploy, run each
   `roles_and_production` readback and create any role it needs.
9. **Asks upstream.** Every request to actionspace (a defect, an upgrade
   gap, a feature, a local stand-in to replace; UI or not) goes as one ask,
   sent over the session messaging tool to the actionspace session, its
   terminal named by the tool, a long list as a file beside the message
   (this machine's own instructions say how sessions message each other).
   actionspace opens a bead and replies with its id;
   record that id and the terminal on this repository's own tracking bead
   for the ask. The ask names the release and carries its acceptance in
   words: a complete numbered list of what the stand-in does that the
   shipped piece must do, each one testable, and the stand-in commit id it
   describes (with no stand-in, the behaviours that show it done), ending
   "done when these behaviours hold with the stand-in swapped for the
   shipped piece, imports aside". A stand-in with no tests of its own (a
   doctrine departure) names the departure's commit and the check that
   holds it. When this repository's code can be shared, the ask may also
   name the stand-in's files and tests for actionspace to read; when it is
   private, the ask says so and carries the list alone. Write the tests
   behind the list against roles, visible text and real browser events
   (pointer, keyboard), not the stand-in's own markup or synthetic events,
   so they run unchanged against the shipped piece; a test that cannot is
   named in the ask, so the build lists its hook as a difference. A defect
   also names the check that found it and the workaround taken here, the
   workaround in a commit of its own so the next bump can drop it. When
   the stand-in gains or changes a behaviour after the ask, resend the list
   with the new commit id, marking the behaviours added or changed.

Record on the bead every step the manifest lacked: that gap is the
release's defect.

## Candidate packs

An actionspace change that answers this repository's ask arrives first as
candidate packs in the folder its one message names, one
`<package>-0.0.0-g<short commit>.tgz` per package, the message naming
the ask's actionspace bead, the commit they were packed from, each pack's
sha256, the change files it adds and its numbered differences from the
ask's list.
Answer each candidate in this session at once, without waiting for the
director: a scratch worktree runs tests and lands nothing. A session that
delegates the run takes the delegate's report and sends the reply itself;
the delegate never replies.

1. Take packs only from the actionspace terminal the ask went to, for the
   actionspace bead id recorded on this repository's tracking bead, and
   only for a commit not already answered on that bead; anything else is
   not a candidate and is not installed. The packs are the files named for
   the message's commit, each matched to its digest by package name; a
   pack that came in parts (`<pack>.part-aa`, `-ab`, ...) is
   `cat <pack>.part-* > <pack>` first.
   `shasum -a 256 <each pack>` (macOS) or `sha256sum <each pack>` (Linux)
   must match the message for every pack, with no pack unlisted; a
   mismatch is its own reply,
   "candidate <commit>: sha256 mismatch: <packs>" to the recorded terminal,
   and nothing installs.
2. Cut a scratch worktree (step 1, no bead) and install the packs
   (step 2), with no registry token or other secret in the environment of
   the install or the tests: run both from an empty environment and a
   scratch home, the install as step 2 writes it, then the same `env -i`
   prefix before each test command.
3. A candidate has no built manifest, so read the named change files
   (`node_modules/@yourfriendaaron/contracts/upgrade/changes/<slug>.json`)
   in place of step 3 and apply their entries as step 4 does. Then run this
   repository's own tests for the ask's listed behaviours with the
   stand-in swapped for the shipped piece, changing imports and exactly the
   differences the candidate names (step 5, deleting nothing).
   A check of this repository's own that requires each core package to
   resolve to a release tarball (a vendored tarball, or one release for
   all) fails on any candidate, since the overrides point at packs: run
   the whole suite and discount that check's failures alone. It tests no
   listed behaviour, so it is never a gap.
4. Reply once, to the recorded actionspace terminal alone, and record the
   commit as answered on the tracking bead:
   "candidate <commit>: sha256 ok; holds: <numbers>; not covered: <numbers>; gaps: <number>: <what happened>".
   "not covered" lists every behaviour no test here exercises, so a
   "holds" is never read as tested where nothing tested it; write "none"
   for an empty slot. Every failing behaviour goes in the one message, by
   its number and in words, and for each named difference that breaks a
   test or that this repository does not accept, "<difference>: change the
   package" or "<difference>: change the test". No test code, file
   contents or quoted strings.
5. Keep the scratch worktree until the release is adopted: the next
   candidate reuses its swap. A new candidate repeats steps 1 to 4 in it.

## Next

`flow-review` when the move changed behaviour beyond the manifest's steps;
otherwise `flow-ship`.
