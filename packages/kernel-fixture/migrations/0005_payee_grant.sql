-- The fixture's `funding` app (journey J8): the funding grant each supplier
-- payee was created on, which governs who changes the payee and which grant's
-- deliveries it is paid for. The payee itself is the money store's
-- (`payments.sql` in runtime-pg), which names no grant. The journey keeps this
-- in memory (`src/capabilities/funding-grant/store.ts`); this is its layout in
-- PostgreSQL. A payee with no row, or a null grant, is governed by the grants
-- whose deliveries pay it. No capability answers these rows: they are read
-- beside the payee, under the grant's own visibility check.
CREATE SCHEMA IF NOT EXISTS "funding";

CREATE TABLE "funding"."payee_grant" (
	"payee_id" text PRIMARY KEY NOT NULL,
	"funding_grant_id" text
);
