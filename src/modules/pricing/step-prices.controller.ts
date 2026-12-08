import { Body, Controller, Delete, Get, HttpCode, Param, Put } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { ApiDoc } from '../../docs/api-doc';
import { CurrentTenant, CurrentUser } from '../identity/auth-context';
import type { TenantAuth } from '../identity/auth-context';
import { retiredResponseSchema } from '../catalog/conflict-response';
import { RequirePermission } from '../identity/route-markers';
import { stepPriceRefusedResponseSchema, stepPriceResponseSchema } from './pricing-response';
import type { StepPriceResponse } from './pricing-response';
import { StepPricesService, stepPriceSchema } from './step-prices.service';

const idSchema = z.uuid();

/** What each step costs, from typed building blocks (Pricing spec). */
@Controller('pricing')
export class StepPricesController {
  constructor(private readonly prices: StepPricesService) {}

  @ApiDoc({
    summary: "Set a step's price, for one material or as the step's default.",
    description:
      'Creates or replaces the price for the step and `material_id` (omitted: the default, used for every other ' +
      'material). The cost is built only from the typed blocks; amounts are per piece, `setup` per run and `batch` ' +
      'per batch. A step type nobody prices is a 400 `step_not_priced`. Blocks that cannot be used are a 400 ' +
      '`step_price_invalid` with one entry in `errors` per problem, its `path` at the field (`blocks.2.unit`, ' +
      '`blocks.0.source.material_id`) and its `code`: `unit_unknown`, `unit_wrong_dimension` (a unit that does not ' +
      'fit its measure), `measure_not_priced`, `unit_mismatch` (a named material priced in a unit the block cannot ' +
      'charge), `density_missing` (weight and volume without a density), `material_not_found`, or `material_retired` ' +
      'and `unit_retired` (a retired material or unit named on a block). Messages name no ' +
      'keys. An unknown step type, or an unknown `material_id` for the price itself, is a 404; a retired ' +
      '`material_id` is a 409 `material_retired` at `material_id`.',
    body: stepPriceSchema,
    response: stepPriceResponseSchema,
    errors: [{ status: 400, schema: stepPriceRefusedResponseSchema }, 404, { status: 409, schema: retiredResponseSchema }],
  })
  @RequirePermission('pricing.write')
  @Put('step-types/:id/prices')
  put(
    @CurrentUser() auth: TenantAuth,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(stepPriceSchema)) body: z.infer<typeof stepPriceSchema>,
  ): Promise<StepPriceResponse> {
    return this.prices.put(auth, id, body);
  }

  @ApiDoc({
    summary: "A step's prices: its default first, then each material's own.",
    response: z.strictObject({ data: z.array(stepPriceResponseSchema) }),
    errors: [400, 404],
  })
  @RequirePermission('pricing.read')
  @Get('step-types/:id/prices')
  async list(
    @CurrentTenant() tenantId: string,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
  ): Promise<{ data: StepPriceResponse[] }> {
    return { data: await this.prices.list(tenantId, id) };
  }

  @ApiDoc({ summary: 'Delete a step price.', errors: [400, 404] })
  @RequirePermission('pricing.write')
  @Delete('step-prices/:id')
  @HttpCode(204)
  async remove(@CurrentUser() auth: TenantAuth, @Param('id', new ZodValidationPipe(idSchema)) id: string): Promise<void> {
    await this.prices.remove(auth, id);
  }
}
