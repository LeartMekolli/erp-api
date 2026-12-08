import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { pageSchema, paginationQuerySchema } from '../../common/pagination/page';
import type { Page } from '../../common/pagination/page';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { ApiDoc } from '../../docs/api-doc';
import { CurrentTenant, CurrentUser } from '../identity/auth-context';
import type { TenantAuth } from '../identity/auth-context';
import { RequirePermission } from '../identity/route-markers';
import { materialInUseResponseSchema, materialNameTakenResponseSchema, retiredResponseSchema } from './conflict-response';
import { materialResponseSchema } from './material-response';
import type { MaterialResponse } from './material-response';
import { searchAndSortQuerySchema } from './list-query';
import { includeRetiredQuerySchema } from './retire';
import { MaterialsService, createMaterialSchema, priceOverrideSchema, updateMaterialSchema } from './materials.service';

const idSchema = z.uuid();
const materialListQuerySchema = paginationQuerySchema.extend({ ...searchAndSortQuerySchema.shape, ...includeRetiredQuerySchema.shape });

/** Materials and their prices (Catalog spec C5, B6, B7, B12). */
@Controller('catalog/materials')
export class MaterialsController {
  constructor(private readonly materials: MaterialsService) {}

  @ApiDoc({
    summary: 'Create a material with a manual price, or a feed price plus an add-on.',
    description:
      'A feed material names its `feed_metal` (such as silver), is priced by mass, and needs a `fallback_price` for ' +
      'when no feed price exists yet. A manual material needs `manual_price`. Prices are in `currency`, which ' +
      "defaults to the workspace's. `key` left out is made from the name (`silver`, then `silver_2`). A `key` already " +
      'in use is a 409 `key_taken`; a name another material has, in any case and retired or not, is a 409 `name_taken` ' +
      'with that `material`. A retired `priced_unit` is a 409 `unit_retired`. A `feed_metal` the price feed has no ' +
      'snapshot for is a 400 `feed_metal_unknown`.',
    body: createMaterialSchema,
    response: materialResponseSchema,
    errors: [400, { status: 409, schema: materialNameTakenResponseSchema }, { status: 409, schema: retiredResponseSchema }],
  })
  @RequirePermission('catalog.write')
  @Post()
  create(
    @CurrentTenant() tenantId: string,
    @Body(new ZodValidationPipe(createMaterialSchema)) body: z.infer<typeof createMaterialSchema>,
  ): Promise<MaterialResponse> {
    return this.materials.create(tenantId, body);
  }

  @ApiDoc({
    summary: 'List materials with their current price, newest first or by name.',
    description:
      'Retired materials are left out unless `include_retired=true`. `q` keeps the materials whose name contains it, in any case. ' +
      '`sort` is `-created` (newest first, the default) or `name`. A `cursor` is only good for the sort it came from; another is a 400.',
    query: materialListQuerySchema,
    response: pageSchema(materialResponseSchema),
    errors: [400],
  })
  @RequirePermission('catalog.read')
  @Get()
  list(
    @CurrentTenant() tenantId: string,
    @Query(new ZodValidationPipe(materialListQuerySchema)) query: z.infer<typeof materialListQuerySchema>,
  ): Promise<Page<MaterialResponse>> {
    return this.materials.list(tenantId, query);
  }

  @ApiDoc({
    summary: 'A material with its current price and where that price comes from.',
    response: materialResponseSchema,
    errors: [400, 404],
  })
  @RequirePermission('catalog.read')
  @Get(':id')
  get(@CurrentTenant() tenantId: string, @Param('id', new ZodValidationPipe(idSchema)) id: string): Promise<MaterialResponse> {
    return this.materials.get(tenantId, id);
  }

  @ApiDoc({
    summary: 'Change a material. Any field but the key.',
    description:
      'The result must still be complete: a feed material keeps its metal and fallback, a manual one its price. ' +
      'A name another material has, in any case, is a 409 `name_taken` with that `material`; a material may change ' +
      'its own name to another case. `active: false` retires the material, `true` brings it back. Retiring is a 409 ' +
      '`in_use` with `used_by` while an active product fixes it or an active option value selects it. Restoring, ' +
      'or changing `priced_unit` to a retired unit, is a 409 `unit_retired` at `priced_unit`. Changing `feed_metal` ' +
      'to a metal the price feed has no snapshot for is a 400 `feed_metal_unknown`. Retiring or restoring is audited.',
    body: updateMaterialSchema,
    response: materialResponseSchema,
    errors: [
      400,
      404,
      { status: 409, schema: materialNameTakenResponseSchema },
      { status: 409, schema: materialInUseResponseSchema },
      { status: 409, schema: retiredResponseSchema },
    ],
  })
  @RequirePermission('catalog.write')
  @Patch(':id')
  update(
    @CurrentUser() auth: TenantAuth,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(updateMaterialSchema)) body: z.infer<typeof updateMaterialSchema>,
  ): Promise<MaterialResponse> {
    return this.materials.update(auth, id, body);
  }

  @ApiDoc({
    summary: "Override a material's price by hand, until the override is removed.",
    description: "In the material's currency and priced unit. Recorded in the audit log with the old and new price.",
    body: priceOverrideSchema,
    response: materialResponseSchema,
    errors: [400, 404],
  })
  @RequirePermission('material.price.override')
  @Put(':id/price-override')
  setOverride(
    @CurrentUser() auth: TenantAuth,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(priceOverrideSchema)) body: z.infer<typeof priceOverrideSchema>,
  ): Promise<MaterialResponse> {
    return this.materials.setOverride(auth, id, body);
  }

  @ApiDoc({
    summary: 'Remove the manual price override; the material goes back to its own price source.',
    description: 'Removing an override that is not there changes nothing.',
    errors: [400, 404],
  })
  @RequirePermission('material.price.override')
  @Delete(':id/price-override')
  @HttpCode(204)
  async removeOverride(@CurrentUser() auth: TenantAuth, @Param('id', new ZodValidationPipe(idSchema)) id: string): Promise<void> {
    await this.materials.removeOverride(auth, id);
  }
}
