# Security addendum: ledger

## Data classification

Names and work email addresses of the firm's staff. No special category data.

## Deletion procedure

A departed member's rows are soft-deleted, then removed when the audit window closes.

## Restore test

Recovery point objective: 24 hours. Recovery time objective: 2 hours.

2026-09-01: the nightly backup restored into the staging database and a row count queried.
