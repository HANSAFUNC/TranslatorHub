-- What kind of control the copy a marker sits on is: button / title / input / label / hint / nav /
-- tabs / listItem / badge / other. Inferred at upload (tag, class, component name, shape), stored so
-- the MCP read-back can group a screen's copy by it and AI translation can be limited to a category.
--
-- Nullable and added without a default: rows written before this column existed have no stored
-- answer and are classified from what they carry (component, text) when read; the backfill script
-- (scripts/backfill-marker-category.mjs) fills them where a page is available to read again.
ALTER TABLE "screen_mockup_markers" ADD COLUMN "category" TEXT;
