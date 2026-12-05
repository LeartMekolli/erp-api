import { Body, Controller, Get, Param, Patch, Post, Put } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { ApiDoc } from '../../docs/api-doc';
import { CurrentTenant, CurrentUser } from '../identity/auth-context';
import type { TenantAuth } from '../identity/auth-context';
import { RequirePermission } from '../identity/route-markers';
import { DefectsService, createDefectSchema, replaceDefectSchema, updateDefectSchema } from './defects.service';
import { defectDetailSchema, defectListItemSchema, defectNameTakenResponseSchema } from './workflow-response';
import type { DefectDetail, DefectListItem } from './workflow-response';

const idSchema = z.uuid();

/** The defect catalogue: failure reasons staff record when a piece fails a check (D38). */
@Controller('workflow/defects')
export class DefectsController {
  constructor(private readonly defects: DefectsService) {}

  @ApiDoc({
    summary: 'Add a defect to the catalogue, a failure reason staff can record when a piece fails a check.',
    description:
      'The key is optional and made from the name (`deep_scratch`, then `deep_scratch_2`); a key sent and already in use is a 409. ' +
      'A name another defect has, in any case, is a 409 `name_taken` with that `defect`. ' +
      'Optional defaults fill in a workflow step that takes the defect: a `description`, an `outcome` (`rework` unless sent) ' +
      'and, for a rework, the step type it goes back to in `rework_to_step_type_id` (null: the same step). ' +
      'A step type to rework at is a 404 when unknown and a 400 on `rework_to_step_type_id` when turned off; ' +
      'naming one with an outcome other than `rework` is a 400 too. ' +
      'Defects are never deleted, since past transitions point at them.',
    body: createDefectSchema,
    response: defectDetailSchema,
    errors: [400, 404, { status: 409, schema: defectNameTakenResponseSchema }],
  })
  @RequirePermission('workflow.write')
  @Post()
  create(
    @CurrentUser() auth: TenantAuth,
    @Body(new ZodValidationPipe(createDefectSchema)) body: z.infer<typeof createDefectSchema>,
  ): Promise<DefectDetail> {
    return this.defects.create(auth, body);
  }

  @ApiDoc({
    summary: 'Every defect in the catalogue, active or not, by key, with its defaults and where it is used.',
    description:
      '`used_by.workflows` lists the steps of the current version of each workflow that have the defect, one entry per step. ' +
      '`used_by.step_types` lists the step types whose defaults allow it, by name.',
    response: z.strictObject({ data: z.array(defectListItemSchema) }),
  })
  @RequirePermission('workflow.read')
  @Get()
  async list(@CurrentTenant() tenantId: string): Promise<{ data: DefectListItem[] }> {
    return { data: await this.defects.list(tenantId) };
  }

  @ApiDoc({
    summary: 'One defect, with its description, default outcome and the step type its rework goes back to.',
    response: defectDetailSchema,
    errors: [400, 404],
  })
  @RequirePermission('workflow.read')
  @Get(':id')
  get(@CurrentTenant() tenantId: string, @Param('id', new ZodValidationPipe(idSchema)) id: string): Promise<DefectDetail> {
    return this.defects.get(tenantId, id);
  }

  @ApiDoc({
    summary: "Replace a defect's name and defaults.",
    description:
      'Every default is set from the body: `description` left out becomes null, `outcome` becomes `rework` and ' +
      '`rework_to_step_type_id` becomes null (the same step). `active` and the key are untouched. ' +
      'A turned-off rework step type is a 400 on `rework_to_step_type_id`, unless the defect already names it. ' +
      'The last save wins; the audit trail keeps the values before and after.',
    body: replaceDefectSchema,
    response: defectDetailSchema,
    errors: [400, 404, { status: 409, schema: defectNameTakenResponseSchema }],
  })
  @RequirePermission('workflow.write')
  @Put(':id')
  replace(
    @CurrentUser() auth: TenantAuth,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(replaceDefectSchema)) body: z.infer<typeof replaceDefectSchema>,
  ): Promise<DefectDetail> {
    return this.defects.replace(auth, id, body);
  }

  @ApiDoc({
    summary: "Rename a defect, or deactivate it so it can't be added to workflow steps any more.",
    body: updateDefectSchema,
    response: defectDetailSchema,
    errors: [400, 404, { status: 409, schema: defectNameTakenResponseSchema }],
  })
  @RequirePermission('workflow.write')
  @Patch(':id')
  update(
    @CurrentUser() auth: TenantAuth,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(updateDefectSchema)) body: z.infer<typeof updateDefectSchema>,
  ): Promise<DefectDetail> {
    return this.defects.update(auth, id, body);
  }
}
