-- Image material translation, persisted per project.
--
-- The bytes live in the row for the same reason mockups do: one storage system, one RLS policy,
-- no volume to mount. `segments` holds the vision model's parsed result as JSON; null means the
-- image is uploaded but not translated yet.
CREATE TABLE "material_assets" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "byte_size" INTEGER NOT NULL,
    "content_hash" TEXT NOT NULL,
    "image" BYTEA NOT NULL,
    "source_locale" TEXT NOT NULL,
    "target_locales" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "segments" JSONB,
    "provider" TEXT,
    "translated_at" TIMESTAMP(3),
    "created_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "material_assets_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "material_assets_organization_id_idx" ON "material_assets"("organization_id");
CREATE INDEX "material_assets_project_id_created_at_idx" ON "material_assets"("project_id", "created_at");

ALTER TABLE "material_assets" ADD CONSTRAINT "material_assets_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "material_assets" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "material_assets"
  USING (organization_id = current_organization_id() OR rls_bypassed())
  WITH CHECK (organization_id = current_organization_id() OR rls_bypassed());
