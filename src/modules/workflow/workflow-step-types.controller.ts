import { Body, Controller, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { ApiDoc } from '../../docs/api-doc';
import { CurrentTenant, CurrentUser } from '../identity/auth-context';
import type { TenantAuth } from '../identity/auth-context';
import { RequirePermission } from '../identity/route-markers';
import { listStepTypesQuerySchema } from './step-type-names';
import {
  stepTypeDetailSchema,
  stepTypeInUseResponseSchema,
  stepTypeNameTakenResponseSchema,
  workflowStepTypeListItemSchema,
} from './workflow-response';
import type { StepTypeDetail, WorkflowStepTypeListItem } from './workflow-response';
import { WorkflowStepTypesService, createStepTypeSchema, replaceStepTypeSchema, updateWorkflowStepTypeSchema } from './workflow-step-types.service';

const idSchema = z.uuid();

/** Step types as workflow editors manage them: a name and the defaults copied into a workflow step. */
@Controller('workflow/step-types')
export class WorkflowStepTypesController {
  constructor(private readonly stepTypes: WorkflowStepTypesService) {}

  @ApiDoc({
    summary: 'Every step type a workflow step can be, by name, without pricing, with a summary of its defaults.',
    description:
      'For people who edit workflows; the pricing setup of each step type is under `/pricing/step-types`. ' +
      '`description`, `done_by`, `checks_count`, `defects_count` and `has_sop` summarise the defaults; read one step type ' +
      'for all of them. `used_by` says where each is used: `workflows` are the steps of the current version of each ' +
      'workflow (one entry per step); `step_types` and `defects` are the step types and defects whose defaults send a ' +
      'rework here. Turning a step type off is blocked by `workflows` only. ' +
      'Turned-off step types are left out unless `include_inactive=true`.',
    query: listStepTypesQuerySchema,
    response: z.strictObject({ data: z.array(workflowStepTypeListItemSchema) }),
    errors: [400],
  })
  @RequirePermission('workflow.read')
  @Get()
  async list(
    @CurrentTenant() tenantId: string,
    @Query(new ZodValidationPipe(listStepTypesQuerySchema)) query: z.infer<typeof listStepTypesQuerySchema>,
  ): Promise<{ data: WorkflowStepTypeListItem[] }> {
    return { data: await this.stepTypes.list(tenantId, query.include_inactive === 'true') };
  }

  @ApiDoc({
    summary: 'Create a step type, with every default a workflow step is filled in with.',
    description:
      'Only `name` is required: a name only gives empty defaults (done by a partner, no description, skill, duration, ' +
      'checks, defects, evidence, customer view or sampling). The key is made from the name, the step type goes after ' +
      'the last one in position order, and it starts not priced: Pricing gives it a summary group and a price later. ' +
      'A name a step type already has, in any case, is a 409 `name_taken` with that `step_type`, to use instead. ' +
      'Optional defaults: `description`, `done_by`, `required_skill_id` (in-house steps only), `expected_minutes`, ' +
      '`checklist`, `defects` (each with its `outcome` and, for a rework, the step type it goes back to in ' +
      '`rework_to_step_type_id`; null is the same step), `pass`, `fail`, `customer` and `sampling`, as on a workflow step. ' +
      'There is no `sop_file_version_id`: the step type has no instructions until one is uploaded to it. ' +
      'A skill on a partner step, a turned-off defect or rework step type and an archived skill are a 400 on their ' +
      'field; an unknown defect, skill or step type is a 404.',
    body: createStepTypeSchema,
    response: stepTypeDetailSchema,
    errors: [400, 404, { status: 409, schema: stepTypeNameTakenResponseSchema }],
  })
  @RequirePermission('workflow.write')
  @Post()
  create(
    @CurrentUser() auth: TenantAuth,
    @Body(new ZodValidationPipe(createStepTypeSchema)) body: z.infer<typeof createStepTypeSchema>,
  ): Promise<StepTypeDetail> {
    return this.stepTypes.create(auth, body);
  }

  @ApiDoc({
    summary: 'One step type with all its defaults, to copy into a workflow step.',
    description:
      'Defaults are copied into a workflow, never inherited: editing them later changes no workflow that already has the ' +
      'step type, its versions or running pieces. The client builds a new draft step from this response when a step type ' +
      'is added to a workflow, in these steps. ' +
      '(1) `step_type_id` is the step type and `name` its name (the client picks the step `key`); `done_by`, ' +
      '`expected_minutes`, `sop_file_version_id`, `checklist`, `pass`, `fail`, `customer` and `sampling` are copied as ' +
      'they are, and `required_skill_id` from `required_skill.id`, or null when `required_skill.archived`. ' +
      '(2) `defects` takes each allowed defect with its `outcome`, leaving out a defect whose `defect.active` is false. ' +
      '(3) For a `rework`, `rework_to` is the step\'s own key when `rework_to_step_type` is null; otherwise it is the key ' +
      'of the closest step of that step type at or before this step in the draft. When there is none, or the step type ' +
      "is turned off (`rework_to_step_type.active` false), it falls back to the step's own key and the client flags it. " +
      '(4) The resulting `rework_to` key is added to the step\'s `rework_targets` when it is not there; that is the only ' +
      'time defaults touch rework targets. ' +
      'Left out of the copy: `runs` (a new step runs always), `rework_targets` otherwise, and the payout step. ' +
      'The description is read live from the step type and not copied. ' +
      'Copying a defect into a step type\'s own defaults works the same way, except that a named rework step type is ' +
      'kept as it is unless it is turned off, in which case it becomes the same step (null).',
    response: stepTypeDetailSchema,
    errors: [400, 404],
  })
  @RequirePermission('workflow.read')
  @Get(':id')
  get(@CurrentTenant() tenantId: string, @Param('id', new ZodValidationPipe(idSchema)) id: string): Promise<StepTypeDetail> {
    return this.stepTypes.get(tenantId, id);
  }

  @ApiDoc({
    summary: "Replace a step type's name and defaults.",
    description:
      'Every default is set from the body: a field left out resets to empty (as on a workflow save), so send the whole ' +
      'set. `active`, the key and the pricing setup are untouched. `sop_file_version_id` may be null, the one the step ' +
      'type already has, or a finished document uploaded to this step type (`/sop-uploads`); anything else is a 400 on ' +
      '`sop_file_version_id`, and an unknown version is a 404. A turned-off defect or rework step type, or an ' +
      'archived skill, is a 400 on its field when newly named; one the step type already has stays, so turning one off ' +
      'never makes it impossible to save. A skill on a partner step is a 400 on `required_skill_id`. An unknown defect, ' +
      'skill or step type is a 404. A name another step type has, in any case, is a 409 `name_taken` with that `step_type`. ' +
      'The last save wins; the audit trail keeps the values before and after.',
    body: replaceStepTypeSchema,
    response: stepTypeDetailSchema,
    errors: [400, 404, { status: 409, schema: stepTypeNameTakenResponseSchema }],
  })
  @RequirePermission('workflow.write')
  @Put(':id')
  replace(
    @CurrentUser() auth: TenantAuth,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(replaceStepTypeSchema)) body: z.infer<typeof replaceStepTypeSchema>,
  ): Promise<StepTypeDetail> {
    return this.stepTypes.replace(auth, id, body);
  }

  @ApiDoc({
    summary: 'Rename a step type, or turn it off or on.',
    description:
      "Renaming changes only the list's name, not the name each workflow gives its step. A name another step type has, " +
      'in any case, is a 409 `name_taken` with that `step_type`; the same step type may change its own case. ' +
      'Turning a step type off (`active: false`) is a 409 `in_use` with `used_by` while the current version of a ' +
      'workflow uses it; defaults that name it as a rework step never block it. A turned-off step type can not be ' +
      'added to workflow steps or partner capabilities; a partner keeps a capability it has.',
    body: updateWorkflowStepTypeSchema,
    response: stepTypeDetailSchema,
    errors: [
      400,
      404,
      { status: 409, schema: stepTypeNameTakenResponseSchema },
      { status: 409, schema: stepTypeInUseResponseSchema },
    ],
  })
  @RequirePermission('workflow.write')
  @Patch(':id')
  update(
    @CurrentUser() auth: TenantAuth,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(updateWorkflowStepTypeSchema)) body: z.infer<typeof updateWorkflowStepTypeSchema>,
  ): Promise<StepTypeDetail> {
    return this.stepTypes.update(auth, id, body);
  }
}
