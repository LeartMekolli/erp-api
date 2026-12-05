-- AlterTable
ALTER TABLE "defect" ADD COLUMN     "description" TEXT,
ADD COLUMN     "outcome" TEXT NOT NULL DEFAULT 'rework',
ADD COLUMN     "rework_step_type_id" UUID;

-- AlterTable
ALTER TABLE "step_type" ADD COLUMN     "config" JSONB NOT NULL DEFAULT '{"checklist":[],"defects":[],"pass":{"min_photos":0,"comment_required":false},"fail":{"min_photos":0,"comment_required":false},"customer":{"visible":false},"sampling":null}',
ADD COLUMN     "description" TEXT,
ADD COLUMN     "done_by" TEXT NOT NULL DEFAULT 'partner',
ADD COLUMN     "expected_minutes" DECIMAL(9,2),
ADD COLUMN     "required_skill_id" UUID,
ADD COLUMN     "sop_file_version_id" UUID;

-- AddForeignKey
ALTER TABLE "step_type" ADD CONSTRAINT "step_type_tenant_id_required_skill_id_fkey" FOREIGN KEY ("tenant_id", "required_skill_id") REFERENCES "skill"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "step_type" ADD CONSTRAINT "step_type_tenant_id_sop_file_version_id_fkey" FOREIGN KEY ("tenant_id", "sop_file_version_id") REFERENCES "file_version"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "defect" ADD CONSTRAINT "defect_tenant_id_rework_step_type_id_fkey" FOREIGN KEY ("tenant_id", "rework_step_type_id") REFERENCES "step_type"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
