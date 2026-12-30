-- Two-stage material translation: recognition (editable zh/en bases) is tracked separately from
-- translating the other project languages.
ALTER TABLE "material_assets" ADD COLUMN "recognized_at" TIMESTAMP(3);
