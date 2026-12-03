CREATE TABLE "app"."orders" ("id" text PRIMARY KEY NOT NULL);--> statement-breakpoint
CREATE TABLE "app"."lines" (
  "id" text PRIMARY KEY NOT NULL,
  "order_id" text NOT NULL REFERENCES "app"."orders"("id")
);--> statement-breakpoint
CREATE INDEX "idx_lines_order_id" ON "app"."lines" USING btree ("order_id");
