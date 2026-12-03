# `<app>`

> One-sentence statement of what this app is for and who owns it.

**Owner:** _business function / person_
**Hostname:** `<app>.acme.com`
**Local port:** _`local.port` in `apps/<app>/app.json`_

## What this app does

Two or three paragraphs. The domains it holds, the decisions each supports, and
what this app deliberately does **not** do. That last part is what keeps the
extraction trigger checkable: an app takes on adjacent responsibilities until
one domain's blast radius stops matching its neighbours', and the app that never
wrote down what it is not is the app where nobody notices (`ARCH-02`).

## Domains

One row per domain this app holds (`ARCH-02`, `DATA-05`).

| Domain | Business owner | Schema | What it covers |
| ------ | -------------- | ------ | -------------- |
|        |                |        |                |

## Domain model

Per domain, the three to seven entities and how they relate. A short list, not
a schema dump: the schema is in `src/db/<domain>/schema.ts`.

| Domain | Entity | Means | Key |
| ------ | ------ | ----- | --- |
|        |        |       |     |

## Capabilities

Generated inventory lives in the kernel registry console. List the notable ones
here. `writeSurfaceRecord` (`@yourfriendaaron/conformance`) writes a line for each capability **omitted** from a
surface between the surface-record markers, with a `CAP-15` letter and reason
to read and correct. An omission a declared fact derives (`inference`,
`learning`, `confirmed_by`) is in the committed surface matrix, not here.

| Capability | Scope | Surfaces | Note |
| ---------- | ----- | -------- | ---- |

## Roles and scopes

| Role | Scopes | Who holds it |
| ---- | ------ | ------------ |

## External dependencies

Connectors, service integrations, and ingest sources. **Every one is a
prompt-injection surface**. Cross-reference `SECURITY.md`.

| Dependency | Type | What it accesses | Credential |
| ---------- | ---- | ---------------- | ---------- |

## Cross-app relationships

Which apps call this one, and which this one calls. Every one of those calls is
HTTP with a kernel-minted token (`SEC-13`). **No database grant is
declared here.** There is no cross-app database role (`DATA-01`): this app never
connects to another app's database for any reason, reporting reads included.

## Configuration

Every value from `src/config.ts`, with which environments need it. Names and
purposes only. Never a value.

| Name | Purpose | Required in |
| ---- | ------- | ----------- |

## Running locally

```
<the one local command>
```

The first run, in order: what the command does unattended, then what a
signed-in person does once. The developer credentials file is `SEC-20a`'s. Name it
and each developer credential the command reads from it, never a value.

Departures: `doctrine-local/departures.md`.
