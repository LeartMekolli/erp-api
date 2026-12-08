-- Catalog items can be retired: an active flag on the six catalog tables. Existing rows stay active.
ALTER TABLE "unit" ADD COLUMN "active" boolean NOT NULL DEFAULT true;
ALTER TABLE "material" ADD COLUMN "active" boolean NOT NULL DEFAULT true;
ALTER TABLE "option_group" ADD COLUMN "active" boolean NOT NULL DEFAULT true;
ALTER TABLE "option_value" ADD COLUMN "active" boolean NOT NULL DEFAULT true;
ALTER TABLE "category" ADD COLUMN "active" boolean NOT NULL DEFAULT true;
ALTER TABLE "product" ADD COLUMN "active" boolean NOT NULL DEFAULT true;

-- A product's status was always 'active'; the flag replaces it. No UPDATE copies it over: "product" is
-- FORCE ROW LEVEL SECURITY, so with no tenant set it would match no rows under the migrate role, and the
-- default `true` already equals `status = 'active'` because nothing ever wrote another status.
ALTER TABLE "product" DROP COLUMN "status";
