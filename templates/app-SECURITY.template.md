# `<app>` security addendum

> The per-app addendum (`contracts/guides/security.md` "Per-app addenda"), kept
> at `apps/<app>/SECURITY.md`. `checkRepository` reads the headings below by
> how each starts; add the guide's other sections beside them.

## Data classification

_What personal data the app holds, per table or field, and its class
(`DATA-19`). "None" where it holds none._

## Displays

_"None" where the app enrolls no display. Otherwise what a display may show:
the roles an admin may grant it, the most sensitive type it can read, and why
that is acceptable in the room it stands in (`IDN-11`). A display never writes._

## Change signal

_The resource types the app watches in `list_changes`, each type's read scope,
and any type left unwatched because the time a change reveals is sensitive
(`CAP-29`)._

## Automatic grants

None declared.

_The app is grant-only: every role comes from an administrator. Replace the
line above only when the director names an automatic grant (`AUTHZ-14`), one
line per grant, of this form, matching the kernel's declaration:
"- role: `<app>.<tier>`; domains: `<domain>`, `<domain>`; decided in:
`<decision path>`"._

## Embedder

_Whether user text leaves the app through an embedder: "None bound", or the
model, its provider and the agreement the text leaves under. Each `restricted`
type that is embedded names the decision that allows it._

## Deletion procedure

_How a person's data is removed and by whom, and any hard-delete capability
(`DATA-20`)._

_Where the app hard-deletes and takes idempotency keys, one line of this
form: "A stored idempotency response of an erased record is gone within
`<window>`: `<retention>` of retention, then the next run of `<the prune
job>`, every `<period>`." The window is the retention plus the job's
worst-case lag (`API-13a`, `ARCH-22a`)._

## Stored files

_"None" where the app stores no files. Otherwise, per file kind:
its data class; its scan stance, the scanner or "no scan" with the reason
(`SEC-23`); its upload and download link lifetimes, at most 15 and 5
minutes (`SEC-29`). Then one line of this form: "An erased record's objects
are deleted once its erasure commits, and their noncurrent versions expire
within `<7 days>`."_

## Restore test

No production database.

_Once the app has a production database, replace the line above with all of:_

- _Recovery point objective: the most data the app may lose, e.g. 24 hours._
- _Recovery time objective: the measured restore time._
- _One line per restore, newest last, dated `YYYY-MM-DD`: what was restored,
  into which non-production database, and the query run against it
  (`DATA-18`). The newest date is at most 100 days old._
