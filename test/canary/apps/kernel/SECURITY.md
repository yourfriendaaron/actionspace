# Security addendum: kernel

## Data classification

The kernel package's schema: people, their grants, sessions and signing keys,
the audit log and the money ledgers, as the kernel package classifies them.
The canary holds test rows alone.

## Deletion procedure

A person is erased through the kernel package's subject erasure (`DATA-20`).
The kernel app adds no hard-delete capability of its own.

## Restore test

No production database.
