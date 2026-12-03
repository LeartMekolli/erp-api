-- Run rules on workflow steps; quotes and work order groups keep their workflow version and steps.
-- Additive, no behaviour change. See docs/superpowers/specs/2026-12-03-workflow-is-the-step-list-design.md.

-- AlterTable
ALTER TABLE "quote" ADD COLUMN     "step_ids" UUID[],
ADD COLUMN     "workflow_version_id" UUID;

-- AlterTable
ALTER TABLE "work_order_group" ADD COLUMN     "step_ids" UUID[],
ADD COLUMN     "step_ids_known" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "workflow_step" ADD COLUMN     "runs" TEXT NOT NULL DEFAULT 'always';

-- CreateTable
CREATE TABLE "workflow_step_option" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL DEFAULT (current_setting('app.current_tenant_id'::text))::uuid,
    "step_id" UUID NOT NULL,
    "option_value_id" UUID NOT NULL,

    CONSTRAINT "workflow_step_option_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "workflow_step_option_tenant_id_idx" ON "workflow_step_option"("tenant_id");

-- CreateIndex
CREATE UNIQUE INDEX "workflow_step_option_step_id_option_value_id_key" ON "workflow_step_option"("step_id", "option_value_id");

-- AddForeignKey
ALTER TABLE "quote" ADD CONSTRAINT "quote_tenant_id_workflow_version_id_fkey" FOREIGN KEY ("tenant_id", "workflow_version_id") REFERENCES "workflow_version"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_step_option" ADD CONSTRAINT "workflow_step_option_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_step_option" ADD CONSTRAINT "workflow_step_option_tenant_id_step_id_fkey" FOREIGN KEY ("tenant_id", "step_id") REFERENCES "workflow_step"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_step_option" ADD CONSTRAINT "workflow_step_option_tenant_id_option_value_id_fkey" FOREIGN KEY ("tenant_id", "option_value_id") REFERENCES "option_value"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- Hand-written: row-level security on workflow_step_option, as for the other tenant tables.
ALTER TABLE workflow_step_option ENABLE ROW LEVEL SECURITY;
ALTER TABLE workflow_step_option FORCE ROW LEVEL SECURITY;
CREATE POLICY workflow_step_option_isolation ON workflow_step_option
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
