import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { PrismaService } from '../../database/prisma.service';
import { ApiDoc } from '../../docs/api-doc';
import { CurrentTenant, CurrentUser } from '../identity/auth-context';
import type { TenantAuth } from '../identity/auth-context';
import { RequirePermission } from '../identity/route-markers';
import { unitInUseResponseSchema, unitInUseRetireResponseSchema, unitNameTakenResponseSchema } from './conflict-response';
import { includeRetiredQuerySchema, wantsRetired } from './retire';
import { UnitsService, createUnitSchema, unitResponseSchema, updateUnitSchema } from './units';
import type { UnitResponse } from './units';

const keySchema = z.string().min(1).max(32);

/** Units of measure (spec C7): the seeded ones plus the tenant's own. */
@Controller('catalog/units')
export class UnitsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly units: UnitsService,
  ) {}

  @ApiDoc({
    summary: 'Every unit the workspace can use: the seeded ones and its own.',
    description:
      'Each unit has a dimension and its factor to the base unit of that dimension (g, mm3, mm2, mm, piece). ' +
      "Retired units are left out unless `include_retired=true`; the built-in units are always listed.",
    query: includeRetiredQuerySchema,
    response: z.strictObject({ data: z.array(unitResponseSchema) }),
    errors: [400],
  })
  @RequirePermission('catalog.read')
  @Get()
  async list(
    @CurrentTenant() tenantId: string,
    @Query(new ZodValidationPipe(includeRetiredQuerySchema)) query: z.infer<typeof includeRetiredQuerySchema>,
  ): Promise<{ data: UnitResponse[] }> {
    return { data: await this.prisma.inTenant(tenantId, (tx) => this.units.list(tx, { includeRetired: wantsRetired(query) })) };
  }

  @ApiDoc({
    summary: 'Add a unit within one of the fixed dimensions.',
    description:
      'The factor is how many base units one of this unit is, for example 1.55517384 g for a pennyweight. ' +
      '`key` left out is made from the name (up to 32 characters, numbered when taken). A `key` already in use, ' +
      'a built-in unit\'s included, is a 409 `key_taken`. A name another unit has, a built-in unit\'s included and in ' +
      'any case, is a 409 `name_taken` with that `unit`.',
    body: createUnitSchema,
    response: unitResponseSchema,
    errors: [400, { status: 409, schema: unitNameTakenResponseSchema }],
  })
  @RequirePermission('catalog.write')
  @Post()
  create(
    @CurrentTenant() tenantId: string,
    @Body(new ZodValidationPipe(createUnitSchema)) body: z.infer<typeof createUnitSchema>,
  ): Promise<UnitResponse> {
    return this.prisma.inTenant(tenantId, (tx) => this.units.create(tx, tenantId, body));
  }

  @ApiDoc({
    summary: "Rename a workspace's own unit, change its factor, or retire or restore it.",
    description:
      '`active: false` retires the unit and `active: true` brings it back; retiring is a 409 `in_use` with `used_by` ' +
      'while an active material is priced in it, any step price or partner step price uses it, or a minimum-size ' +
      'surcharge names it. Built-in units can\'t be edited or retired: a 409 `unit_seeded`. The dimension and key never change. A name another unit ' +
      'has, a built-in unit\'s included and in any case, is a 409 `name_taken` with that `unit`. Changing the ' +
      'factor while a material is priced in the unit, a step price or partner step price uses it, or a minimum-size ' +
      'surcharge names it (retired users included) is a 409 `unit_in_use` with its `used_by`. Recorded in the audit log.',
    body: updateUnitSchema,
    response: unitResponseSchema,
    errors: [
      400,
      404,
      { status: 409, schema: unitNameTakenResponseSchema },
      { status: 409, schema: unitInUseResponseSchema },
      { status: 409, schema: unitInUseRetireResponseSchema },
    ],
  })
  @RequirePermission('catalog.write')
  @Patch(':key')
  update(
    @CurrentUser() auth: TenantAuth,
    @Param('key', new ZodValidationPipe(keySchema)) key: string,
    @Body(new ZodValidationPipe(updateUnitSchema)) body: z.infer<typeof updateUnitSchema>,
  ): Promise<UnitResponse> {
    return this.prisma.inTenant(auth.tenantId, (tx) => this.units.update(tx, auth, key, body));
  }
}
