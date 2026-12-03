-- The service-to-app binding and the policy receipts admit any app the
-- composition enrolls in the spend policy: the checks that held both tables to
-- one app name come off, and the code that writes either row refuses an app
-- the composition's app definitions do not enroll (`assertEligibleApp`). The
-- kernel's schema then names no app of a host's.
ALTER TABLE kernel.service_app_binding DROP CONSTRAINT ck_service_app_binding_app;
--> statement-breakpoint
ALTER TABLE kernel.spend_policy_sync DROP CONSTRAINT ck_spend_policy_sync_app;
