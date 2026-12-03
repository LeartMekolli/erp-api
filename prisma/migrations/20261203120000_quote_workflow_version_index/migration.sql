-- An index for the foreign key from a quote to the workflow version it was priced on.

-- CreateIndex
CREATE INDEX "quote_tenant_id_workflow_version_id_idx" ON "quote"("tenant_id", "workflow_version_id");
