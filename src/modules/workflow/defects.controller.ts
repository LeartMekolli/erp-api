import { Body, Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { ApiDoc } from '../../docs/api-doc';
import { CurrentTenant, CurrentUser } from '../identity/auth-context';
import type { TenantAuth } from '../identity/auth-context';
import { RequirePermission } from '../identity/route-markers';
import { DefectsService, createDefectSchema, updateDefectSchema } from './defects.service';
import { defectListItemSchema, defectNameTakenResponseSchema, defectResponseSchema } from './workflow-response';
import type { DefectListItem, DefectResponse } from './workflow-response';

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
      'Defects are never deleted, since past transitions point at them.',
    body: createDefectSchema,
    response: defectResponseSchema,
    errors: [400, { status: 409, schema: defectNameTakenResponseSchema }],
  })
  @RequirePermission('workflow.write')
  @Post()
  create(
    @CurrentUser() auth: TenantAuth,
    @Body(new ZodValidationPipe(createDefectSchema)) body: z.infer<typeof createDefectSchema>,
  ): Promise<DefectResponse> {
    return this.defects.create(auth, body);
  }

  @ApiDoc({
    summary: 'Every defect in the catalogue, active or not, by key, with the workflow steps that use it.',
    description: '`used_by` lists the steps of the current version of each workflow that have the defect, one entry per step.',
    response: z.strictObject({ data: z.array(defectListItemSchema) }),
  })
  @RequirePermission('workflow.read')
  @Get()
  async list(@CurrentTenant() tenantId: string): Promise<{ data: DefectListItem[] }> {
    return { data: await this.defects.list(tenantId) };
  }

  @ApiDoc({
    summary: "Rename a defect, or deactivate it so it can't be added to workflow steps any more.",
    body: updateDefectSchema,
    response: defectResponseSchema,
    errors: [400, 404, { status: 409, schema: defectNameTakenResponseSchema }],
  })
  @RequirePermission('workflow.write')
  @Patch(':id')
  update(
    @CurrentUser() auth: TenantAuth,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(updateDefectSchema)) body: z.infer<typeof updateDefectSchema>,
  ): Promise<DefectResponse> {
    return this.defects.update(auth, id, body);
  }
}
