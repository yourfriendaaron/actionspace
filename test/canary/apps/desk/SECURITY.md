# Security addendum: desk

## Data classification

Members' notes and the tone learned from them, both internal. No special
category data.

## Displays

The wall display reads notes alone, through the read role an admin grants it.
A display never writes.

## Change signal

`list_changes` watches `desk.note` under `desk:notes.read`.

## Deletion procedure

`erase_note` removes a note for good. A learned tone is removed with its
member. A stored idempotency response of an erased record is gone within 25
hours: 24 hours of retention, then the next run of the runtime prune job,
every hour.

## Restore test

No production database.
