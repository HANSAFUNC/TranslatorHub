-- The end an Agent hit an issue on, when it named one.
--
-- The same enum the rest of the platform uses for an end (`PlatformKind`), so "安卓那一类" means the
-- same thing here as it does on a project. Nullable and added without a default: every row written
-- before this column existed was filed by a caller that had no way to say, and inventing `web` for
-- them would be the platform answering a question nobody asked it. Not indexed on its own — it is
-- read with the tenant's own rows (`organization_id` leads every query here) and filtered in memory
-- alongside `kind`.
ALTER TABLE "agent_report_issues" ADD COLUMN "platform" "PlatformKind";
