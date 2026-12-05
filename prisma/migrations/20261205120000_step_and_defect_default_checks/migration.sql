-- The database holds step type and defect defaults to the rules the service checks, as it does workflow steps.
ALTER TABLE "step_type"
  ADD CONSTRAINT step_type_done_by_valid CHECK (done_by IN ('partner', 'workspace')),
  ADD CONSTRAINT step_type_skill_in_house CHECK (required_skill_id IS NULL OR done_by = 'workspace'),
  ADD CONSTRAINT step_type_expected_minutes_positive CHECK (expected_minutes IS NULL OR expected_minutes > 0);

ALTER TABLE "defect"
  ADD CONSTRAINT defect_outcome_valid CHECK (outcome IN ('rework', 'scrap', 'continue')),
  ADD CONSTRAINT defect_rework_step_only_on_rework CHECK (rework_step_type_id IS NULL OR outcome = 'rework');
