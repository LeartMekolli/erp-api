import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { ApiDoc } from '../../docs/api-doc';
import { CurrentTenant, CurrentUser } from '../identity/auth-context';
import type { TenantAuth } from '../identity/auth-context';
import { RequirePermission } from '../identity/route-markers';
import { workflowStepsSchema } from './workflow-config';
import type { WorkflowStepsInput } from './workflow-config';
import {
  categoryWorkflowResponseSchema,
  pricingPermissionRequiredResponseSchema,
  productWorkflowResponseSchema,
  versionChangedResponseSchema,
  workflowResponseSchema,
  workflowSkillSchema,
  workflowSummaryResponseSchema,
  workflowVersionResponseSchema,
} from './workflow-response';
import type {
  CategoryWorkflowResponse,
  ProductWorkflowResponse,
  WorkflowResponse,
  WorkflowSkill,
  WorkflowSummaryResponse,
  WorkflowVersionResponse,
} from './workflow-response';
import { WorkflowsService, assignWorkflowSchema, createWorkflowSchema, renameWorkflowSchema } from './workflows.service';

const idSchema = z.uuid();
const versionNumberSchema = z.coerce.number().int().min(1);

/** Workflows, their versions, and the categories and products that use them (Workflow/QC spec). */
@Controller('workflow')
export class WorkflowsController {
  constructor(private readonly workflows: WorkflowsService) {}

  @ApiDoc({
    summary: 'Create a workflow; it has no steps until they are first set.',
    description:
      'Without `key`, one is made from the name, numbered when taken (`cast_rings`, then `cast_rings_2`). ' +
      'A `key` sent that is already in use is a 409.',
    body: createWorkflowSchema,
    response: workflowSummaryResponseSchema,
    errors: [400, 409],
  })
  @RequirePermission('workflow.write')
  @Post('workflows')
  create(
    @CurrentUser() auth: TenantAuth,
    @Body(new ZodValidationPipe(createWorkflowSchema)) body: z.infer<typeof createWorkflowSchema>,
  ): Promise<WorkflowSummaryResponse> {
    return this.workflows.create(auth, body);
  }

  @ApiDoc({
    summary: 'Every workflow with its current version, its size and what uses it, by key.',
    description:
      "`steps_count` and `changed_at` are the current version's; `categories` are the categories set to the " +
      'workflow and `own_products_count` the products that have it as their own.',
    response: z.strictObject({ data: z.array(workflowSummaryResponseSchema) }),
  })
  @RequirePermission('workflow.read')
  @Get('workflows')
  async list(@CurrentTenant() tenantId: string): Promise<{ data: WorkflowSummaryResponse[] }> {
    return { data: await this.workflows.list(tenantId) };
  }

  @ApiDoc({
    summary: "Rename a workflow; its key doesn't change.",
    body: renameWorkflowSchema,
    response: workflowSummaryResponseSchema,
    errors: [400, 404],
  })
  @RequirePermission('workflow.write')
  @Patch('workflows/:id')
  rename(
    @CurrentUser() auth: TenantAuth,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(renameWorkflowSchema)) body: z.infer<typeof renameWorkflowSchema>,
  ): Promise<WorkflowSummaryResponse> {
    return this.workflows.rename(auth, id, body);
  }

  @ApiDoc({
    summary: 'Skills a step may require, by name, archived ones included.',
    description:
      'For people who edit workflows. An archived skill is marked `archived: true`: it can not be required by a ' +
      'step again, but a step that already requires it keeps it. `used_by.step_types` lists the step types whose ' +
      'defaults require the skill; archiving is never blocked by them. Holder counts are under `/skills`.',
    response: z.strictObject({ data: z.array(workflowSkillSchema) }),
  })
  @RequirePermission('workflow.read')
  @Get('skills')
  async skills(@CurrentTenant() tenantId: string): Promise<{ data: WorkflowSkill[] }> {
    return { data: await this.workflows.skills(tenantId) };
  }

  @ApiDoc({
    summary: 'A workflow and the steps of its current version, its size and what uses it.',
    response: workflowResponseSchema,
    errors: [400, 404],
  })
  @RequirePermission('workflow.read')
  @Get('workflows/:id')
  get(@CurrentTenant() tenantId: string, @Param('id', new ZodValidationPipe(idSchema)) id: string): Promise<WorkflowResponse> {
    return this.workflows.get(tenantId, id);
  }

  @ApiDoc({
    summary: "Replace a workflow's steps, which adds its next version.",
    description:
      'Steps run in the order given. Each has its checklist, the defects allowed there with their default outcome, ' +
      'the steps a failed piece may go back to (itself or earlier ones), what a pass or a fail must bring, ' +
      'an SOP document, an expected duration and the customer view. Pieces already in production keep the ' +
      'version they started on. An unknown defect, step type or SOP file version is a 404. A turned-off defect or ' +
      'an archived skill is a 400 on its field when added to a step; a step that has it in the current version ' +
      'keeps it, so turning one off never makes a workflow impossible to save. ' +
      'Send `based_on_version`, the version the steps were edited from (null for none yet): when someone else ' +
      'has saved since, nothing is saved and the answer is a 409 `version_changed` with `current_version`. ' +
      '`runs` says when a step runs: `always`, or only when (`chosen`) or unless (`not_chosen`) any of its ' +
      '`option_value_ids` is picked; a quote charges each priced step type once among the steps that run. ' +
      'Left out, `runs` and `done_by` keep what the step has in the current version; a new step runs always ' +
      "and is the partner's. An unknown option value is a 400 on `steps.N.runs.option_value_ids.M`. " +
      'A save that changes what customers are charged (a priced step added, removed or retyped, or its rule ' +
      'or `done_by` changed; on a first version, any priced step) also needs `pricing.write`, else nothing ' +
      'is saved and the answer is a 403 `pricing_permission_required` naming the steps. Reordering, ' +
      'checklists, QC and unpriced steps need only `workflow.write`.',
    body: workflowStepsSchema,
    response: workflowVersionResponseSchema,
    errors: [400, { status: 403, schema: pricingPermissionRequiredResponseSchema }, 404, { status: 409, schema: versionChangedResponseSchema }],
  })
  @RequirePermission('workflow.write')
  @Put('workflows/:id/steps')
  setSteps(
    @CurrentUser() auth: TenantAuth,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(workflowStepsSchema)) body: WorkflowStepsInput,
  ): Promise<WorkflowVersionResponse> {
    return this.workflows.setSteps(auth, id, body);
  }

  @ApiDoc({
    summary: 'One version of a workflow, as it was set.',
    response: workflowVersionResponseSchema,
    errors: [400, 404],
  })
  @RequirePermission('workflow.read')
  @Get('workflows/:id/versions/:number')
  version(
    @CurrentTenant() tenantId: string,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Param('number', new ZodValidationPipe(versionNumberSchema)) number: number,
  ): Promise<WorkflowVersionResponse> {
    return this.workflows.version(tenantId, id, number);
  }

  @ApiDoc({
    summary: "Set the workflow a category's products go through.",
    description:
      "When the new workflow's priced steps differ from the current one's, this changes what customers are " +
      'charged and also needs `pricing.write`, else a 403 `pricing_permission_required` naming the steps. ' +
      "Products with their own workflow aren't affected.",
    body: assignWorkflowSchema,
    response: categoryWorkflowResponseSchema,
    errors: [400, { status: 403, schema: pricingPermissionRequiredResponseSchema }, 404],
  })
  @RequirePermission('workflow.write')
  @Put('categories/:id/workflow')
  setCategory(
    @CurrentUser() auth: TenantAuth,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(assignWorkflowSchema)) body: z.infer<typeof assignWorkflowSchema>,
  ): Promise<CategoryWorkflowResponse> {
    return this.workflows.setCategory(auth, id, body.workflow_id);
  }

  @ApiDoc({
    summary: "The workflow a product goes through: its own, else its category's.",
    response: productWorkflowResponseSchema,
    errors: [400, 404],
  })
  @RequirePermission('workflow.read')
  @Get('products/:id/workflow')
  productWorkflow(
    @CurrentTenant() tenantId: string,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
  ): Promise<ProductWorkflowResponse> {
    return this.workflows.productWorkflow(tenantId, id);
  }

  @ApiDoc({
    summary: "Give a product its own workflow in place of its category's.",
    description:
      "Compared with the workflow the product goes through now (its own, else its category's): when the " +
      'priced steps differ, this also needs `pricing.write`, else a 403 `pricing_permission_required` naming the steps.',
    body: assignWorkflowSchema,
    response: productWorkflowResponseSchema,
    errors: [400, { status: 403, schema: pricingPermissionRequiredResponseSchema }, 404],
  })
  @RequirePermission('workflow.write')
  @Put('products/:id/workflow')
  setProduct(
    @CurrentUser() auth: TenantAuth,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(assignWorkflowSchema)) body: z.infer<typeof assignWorkflowSchema>,
  ): Promise<ProductWorkflowResponse> {
    return this.workflows.setProduct(auth, id, body.workflow_id);
  }

  @ApiDoc({
    summary: "Send a product back to its category's workflow.",
    description:
      "When the category's workflow prices different steps from the product's own, this also needs " +
      '`pricing.write`, else a 403 `pricing_permission_required` naming the steps.',
    errors: [400, { status: 403, schema: pricingPermissionRequiredResponseSchema }, 404],
  })
  @RequirePermission('workflow.write')
  @Delete('products/:id/workflow')
  @HttpCode(204)
  async clearProduct(@CurrentUser() auth: TenantAuth, @Param('id', new ZodValidationPipe(idSchema)) id: string): Promise<void> {
    await this.workflows.clearProduct(auth, id);
  }
}
