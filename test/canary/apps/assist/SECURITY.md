# Security addendum: assist

## Data classification

Firm names and the notes the agent learns from them, both internal.

## Deletion procedure

`erase_firm` removes a firm for good, and the pipeline chains `erase_derived`,
which removes the notes learned from it and the transcript rows that read it.
A stored idempotency response of an erased record is gone within 25 hours: 24
hours of retention, then the next run of the runtime prune job, every hour.

## Restore test

No production database.
