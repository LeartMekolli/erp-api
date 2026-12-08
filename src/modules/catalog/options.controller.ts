import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { ApiDoc } from '../../docs/api-doc';
import { CurrentTenant, CurrentUser } from '../identity/auth-context';
import type { TenantAuth } from '../identity/auth-context';
import { RequirePermission } from '../identity/route-markers';
import {
  optionGroupInUseResponseSchema,
  optionGroupNameTakenResponseSchema,
  optionValueInUseResponseSchema,
  optionValueNameTakenResponseSchema,
  retiredResponseSchema,
} from './conflict-response';
import { optionGroupResponseSchema, optionRuleResponseSchema, optionValueResponseSchema } from './option-response';
import type { OptionGroupResponse, OptionRuleResponse, OptionValueResponse } from './option-response';
import { includeRetiredQuerySchema, wantsRetired } from './retire';
import {
  OptionsService,
  createGroupSchema,
  createRuleSchema,
  createValueSchema,
  updateGroupSchema,
  updateValueSchema,
} from './options.service';

const idSchema = z.uuid();

/** Option groups, values and rules (Catalog spec C4, B9). */
@Controller('catalog')
export class OptionsController {
  constructor(private readonly options: OptionsService) {}

  @ApiDoc({
    summary: 'Create an option group, such as material or finish.',
    description:
      '`key` left out is made from the name (`finish`, then `finish_2`). A `key` already in use is a 409 `key_taken`; ' +
      'a name another group has, in any case and retired or not, is a 409 `name_taken` with that `option_group`.',
    body: createGroupSchema,
    response: optionGroupResponseSchema,
    errors: [400, { status: 409, schema: optionGroupNameTakenResponseSchema }],
  })
  @RequirePermission('catalog.write')
  @Post('option-groups')
  createGroup(
    @CurrentTenant() tenantId: string,
    @Body(new ZodValidationPipe(createGroupSchema)) body: z.infer<typeof createGroupSchema>,
  ): Promise<OptionGroupResponse> {
    return this.options.createGroup(tenantId, body);
  }

  @ApiDoc({
    summary: 'Rename an option group, or retire or restore it.',
    description:
      'A name another group has, in any case and retired or not, is a 409 `name_taken` with that `option_group`. ' +
      '`active: false` retires the group, `true` brings it back; retiring is a 409 `in_use` with `used_by` while an ' +
      'active product offers it. Recorded in the audit log.',
    body: updateGroupSchema,
    response: optionGroupResponseSchema,
    errors: [400, 404, { status: 409, schema: optionGroupNameTakenResponseSchema }, { status: 409, schema: optionGroupInUseResponseSchema }],
  })
  @RequirePermission('catalog.write')
  @Patch('option-groups/:id')
  updateGroup(
    @CurrentUser() auth: TenantAuth,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(updateGroupSchema)) body: z.infer<typeof updateGroupSchema>,
  ): Promise<OptionGroupResponse> {
    return this.options.updateGroup(auth, id, body);
  }

  @ApiDoc({
    summary: 'Every option group with its values.',
    description: 'Retired groups, and retired values inside the other groups, are left out unless `include_retired=true`.',
    query: includeRetiredQuerySchema,
    response: z.strictObject({ data: z.array(optionGroupResponseSchema) }),
    errors: [400],
  })
  @RequirePermission('catalog.read')
  @Get('option-groups')
  async listGroups(
    @CurrentTenant() tenantId: string,
    @Query(new ZodValidationPipe(includeRetiredQuerySchema)) query: z.infer<typeof includeRetiredQuerySchema>,
  ): Promise<{ data: OptionGroupResponse[] }> {
    return { data: await this.options.listGroups(tenantId, wantsRetired(query)) };
  }

  @ApiDoc({
    summary: 'Add a value to an option group, optionally selecting a material.',
    description:
      'Choosing a value with a `material_id` selects that material. `key` left out is made from the name. A `key` ' +
      'already in the group is a 409 `key_taken`; a name already in the group, in any case, is a 409 `name_taken` with ' +
      'that `option_value`. A retired `material_id` is a 409 `material_retired`.',
    body: createValueSchema,
    response: optionValueResponseSchema,
    errors: [400, 404, { status: 409, schema: optionValueNameTakenResponseSchema }, { status: 409, schema: retiredResponseSchema }],
  })
  @RequirePermission('catalog.write')
  @Post('option-groups/:id/values')
  createValue(
    @CurrentTenant() tenantId: string,
    @Param('id', new ZodValidationPipe(idSchema)) groupId: string,
    @Body(new ZodValidationPipe(createValueSchema)) body: z.infer<typeof createValueSchema>,
  ): Promise<OptionValueResponse> {
    return this.options.createValue(tenantId, groupId, body);
  }

  @ApiDoc({
    summary: 'Rename an option value, change or clear the material it selects, or retire or restore it.',
    description:
      'A name already in the group, in any case, is a 409 `name_taken` with that `option_value`. `active: false` ' +
      'retires the value, `true` brings it back. Retiring is a 409 `in_use` with `used_by` while an active product ' +
      'offers it or defaults to it. Restoring onto a retired group, or selecting a retired material, is a 409 ' +
      '`option_group_retired` or `material_retired` with the `path` of the field.',
    body: updateValueSchema,
    response: optionValueResponseSchema,
    errors: [
      400,
      404,
      { status: 409, schema: optionValueNameTakenResponseSchema },
      { status: 409, schema: optionValueInUseResponseSchema },
      { status: 409, schema: retiredResponseSchema },
    ],
  })
  @RequirePermission('catalog.write')
  @Patch('option-values/:id')
  updateValue(
    @CurrentUser() auth: TenantAuth,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(updateValueSchema)) body: z.infer<typeof updateValueSchema>,
  ): Promise<OptionValueResponse> {
    return this.options.updateValue(auth, id, body);
  }

  @ApiDoc({
    summary: 'Create a rule between option values.',
    description:
      '`excludes`: choosing the value rules out every target. `requires`: choosing the value needs at least one of ' +
      'the targets. Targets may come from any group.',
    body: createRuleSchema,
    response: optionRuleResponseSchema,
    errors: [400, 404],
  })
  @RequirePermission('catalog.write')
  @Post('option-rules')
  createRule(
    @CurrentTenant() tenantId: string,
    @Body(new ZodValidationPipe(createRuleSchema)) body: z.infer<typeof createRuleSchema>,
  ): Promise<OptionRuleResponse> {
    return this.options.createRule(tenantId, body);
  }

  @ApiDoc({
    summary: 'Every option rule.',
    response: z.strictObject({ data: z.array(optionRuleResponseSchema) }),
  })
  @RequirePermission('catalog.read')
  @Get('option-rules')
  async listRules(@CurrentTenant() tenantId: string): Promise<{ data: OptionRuleResponse[] }> {
    return { data: await this.options.listRules(tenantId) };
  }

  @ApiDoc({ summary: 'Delete an option rule.', errors: [400, 404] })
  @RequirePermission('catalog.write')
  @Delete('option-rules/:id')
  @HttpCode(204)
  async deleteRule(@CurrentTenant() tenantId: string, @Param('id', new ZodValidationPipe(idSchema)) id: string): Promise<void> {
    await this.options.deleteRule(tenantId, id);
  }
}
