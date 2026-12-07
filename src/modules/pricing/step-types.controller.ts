import { Body, Controller, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { ApiDoc } from '../../docs/api-doc';
import { CurrentTenant, CurrentUser } from '../identity/auth-context';
import type { TenantAuth } from '../identity/auth-context';
import { RequirePermission } from '../identity/route-markers';
import { listStepTypesQuerySchema } from '../workflow/step-type-names';
import { stepTypeNameTakenResponseSchema } from '../workflow/workflow-response';
import {
  pricingProfileResponseSchema,
  stepTypeHasPricesResponseSchema,
  stepTypeListItemSchema,
  stepTypeResponseSchema,
} from './pricing-response';
import type { PricingProfileResponse, StepTypeListItem, StepTypeResponse } from './pricing-response';
import {
  PricingProfileService,
  StepTypesService,
  createStepTypeSchema,
  pricingProfileSchema,
  updateStepTypeSchema,
} from './step-types.service';

const idSchema = z.uuid();

/** Step types and the workspace's pricing profile (Pricing spec). */
@Controller('pricing')
export class StepTypesController {
  constructor(
    private readonly stepTypes: StepTypesService,
    private readonly profile: PricingProfileService,
  ) {}

  @ApiDoc({
    summary: 'Create a step type, a production operation the workspace prices.',
    description:
      '`position` orders the step types on the list; `summary_group` places the step in the customer summary. ' +
      '`summary_group: null` makes a step nobody prices, such as final QC: it is never priced; ' +
      "whether it runs is up to each workflow step's run rule. " +
      'Without `key`, one is made from the name, numbered when taken (`casting`, then `casting_2`). ' +
      'A `key` sent that is already in use is a 409. ' +
      'A name another step type has, in any case, is a 409 `name_taken` with that `step_type`.',
    body: createStepTypeSchema,
    response: stepTypeResponseSchema,
    errors: [400, { status: 409, schema: stepTypeNameTakenResponseSchema }],
  })
  @RequirePermission('pricing.write')
  @Post('step-types')
  create(
    @CurrentUser() auth: TenantAuth,
    @Body(new ZodValidationPipe(createStepTypeSchema)) body: z.infer<typeof createStepTypeSchema>,
  ): Promise<StepTypeResponse> {
    return this.stepTypes.create(auth, body);
  }

  @ApiDoc({
    summary: 'Every step type, in position order, with whether it has a default price and how many materials have their own.',
    description:
      'A priced step with `has_default_price: false` refuses every quote through it, with `step_price_missing`, ' +
      'for a material without its own price. Turned-off step types are left out unless `include_inactive=true`.',
    query: listStepTypesQuerySchema,
    response: z.strictObject({ data: z.array(stepTypeListItemSchema) }),
    errors: [400],
  })
  @RequirePermission('pricing.read')
  @Get('step-types')
  async list(
    @CurrentTenant() tenantId: string,
    @Query(new ZodValidationPipe(listStepTypesQuerySchema)) query: z.infer<typeof listStepTypesQuerySchema>,
  ): Promise<{ data: StepTypeListItem[] }> {
    return { data: await this.stepTypes.list(tenantId, query.include_inactive === 'true') };
  }

  @ApiDoc({
    summary: "Change a step type's name, position or summary group.",
    description:
      'A step type with a step price stays priced: `summary_group: null` is then a 409 `step_type_has_prices`. ' +
      'Whether a step type is priced is saved with each workflow version, so pricing or unpricing one ' +
      'reaches quotes only through workflow versions saved afterwards; re-saving such a workflow is then ' +
      'a pricing change and needs `pricing.write`. ' +
      'A name another step type has, in any case, is a 409 `name_taken` with that `step_type`.',
    body: updateStepTypeSchema,
    response: stepTypeResponseSchema,
    errors: [
      400,
      404,
      { status: 409, schema: stepTypeNameTakenResponseSchema },
      { status: 409, schema: stepTypeHasPricesResponseSchema },
    ],
  })
  @RequirePermission('pricing.write')
  @Patch('step-types/:id')
  update(
    @CurrentUser() auth: TenantAuth,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(updateStepTypeSchema)) body: z.infer<typeof updateStepTypeSchema>,
  ): Promise<StepTypeResponse> {
    return this.stepTypes.update(auth, id, body);
  }

  @ApiDoc({
    summary: "The workspace's margin, overhead per piece and how long quotes hold.",
    description: 'Before it is first set: margin 0, overhead 0, 4 hours.',
    response: pricingProfileResponseSchema,
  })
  @RequirePermission('pricing.read')
  @Get('profile')
  getProfile(@CurrentTenant() tenantId: string): Promise<PricingProfileResponse> {
    return this.profile.read(tenantId);
  }

  @ApiDoc({
    summary: "Set the workspace's margin, overhead per piece and quote validity.",
    description: 'Recorded in the audit log with the old and new values. Quotes already given keep their price.',
    body: pricingProfileSchema,
    response: pricingProfileResponseSchema,
    errors: [400],
  })
  @RequirePermission('pricing.write')
  @Put('profile')
  setProfile(
    @CurrentUser() auth: TenantAuth,
    @Body(new ZodValidationPipe(pricingProfileSchema)) body: z.infer<typeof pricingProfileSchema>,
  ): Promise<PricingProfileResponse> {
    return this.profile.set(auth, body);
  }
}
