-- The workflow is the one list of steps: price chains and option step effects go, every quote keeps
-- the workflow version it was priced on. See docs/superpowers/specs/2026-12-03-workflow-is-the-step-list-design.md.

-- Quotes and work order groups priced through chains can't be carried over, so the database must be
-- reset and reseeded first (D6). Row-level security is forced even for the table owner, so each
-- tenant is set in turn, as inTenant does; otherwise the rows would be hidden and the check would pass.
DO $$
DECLARE
  t uuid;
BEGIN
  FOR t IN SELECT id FROM tenant LOOP
    PERFORM set_config('app.current_tenant_id', t::text, true);
    IF EXISTS (SELECT 1 FROM quote) OR EXISTS (SELECT 1 FROM work_order_group) THEN
      RAISE EXCEPTION 'Reset the database before this migration: quotes cannot be carried over (spec 2026-12-03, D6)';
    END IF;
  END LOOP;
  PERFORM set_config('app.current_tenant_id', '', true);
END
$$;

-- DropForeignKey
ALTER TABLE "category_step" DROP CONSTRAINT "category_step_tenant_id_category_id_fkey";

-- DropForeignKey
ALTER TABLE "category_step" DROP CONSTRAINT "category_step_tenant_id_fkey";

-- DropForeignKey
ALTER TABLE "category_step" DROP CONSTRAINT "category_step_tenant_id_step_type_id_fkey";

-- DropForeignKey
ALTER TABLE "option_step_effect" DROP CONSTRAINT "option_step_effect_tenant_id_fkey";

-- DropForeignKey
ALTER TABLE "option_step_effect" DROP CONSTRAINT "option_step_effect_tenant_id_step_type_id_fkey";

-- DropForeignKey
ALTER TABLE "option_step_effect" DROP CONSTRAINT "option_step_effect_tenant_id_value_id_fkey";

-- DropForeignKey
ALTER TABLE "product_chain" DROP CONSTRAINT "product_chain_tenant_id_fkey";

-- DropForeignKey
ALTER TABLE "product_chain" DROP CONSTRAINT "product_chain_tenant_id_product_id_fkey";

-- DropForeignKey
ALTER TABLE "product_step" DROP CONSTRAINT "product_step_tenant_id_fkey";

-- DropForeignKey
ALTER TABLE "product_step" DROP CONSTRAINT "product_step_tenant_id_product_id_fkey";

-- DropForeignKey
ALTER TABLE "product_step" DROP CONSTRAINT "product_step_tenant_id_step_type_id_fkey";

-- AlterTable
ALTER TABLE "quote" ALTER COLUMN "workflow_version_id" SET NOT NULL;

-- AlterTable
ALTER TABLE "work_order_group" DROP COLUMN "chain_step_type_ids";

-- DropTable
DROP TABLE "category_step";

-- DropTable
DROP TABLE "option_step_effect";

-- DropTable
DROP TABLE "product_chain";

-- DropTable
DROP TABLE "product_step";
