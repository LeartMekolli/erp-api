import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../../database/prisma.service';
import type { Material, Prisma, StepPrice } from '../../generated/prisma/client';
import { UnitsService } from '../catalog/units';
import { assertNotRetired } from '../catalog/retire';
import type { Dimension, UnitDef, UnitRow } from '../catalog/units';
import { AuditService } from '../audit/audit.service';
import type { TenantAuth } from '../identity/auth-context';
import { MEASURE_DIMENSION, blocksSchema } from './blocks';
import type { Block, MaterialSource } from './blocks';
import { percentSchema } from './decimals';
import type { StepPriceProblem, StepPriceResponse } from './pricing-response';
import { materialFit } from './step-cost';
import type { MaterialFacts, StepRefusal } from './step-cost';

/** One problem with a field of a price's blocks. */
interface PriceProblem {
  path: string;
  code: StepPriceProblem;
  message: string;
}

const NOT_A_UNIT_OF: Record<Dimension, string> = {
  length: 'Not a unit of length.',
  area: 'Not a unit of area.',
  volume: 'Not a unit of volume.',
  mass: 'Not a unit of weight.',
  count: 'Not a unit for counting.',
};

export const stepPriceSchema = z.object({
  /** Omitted for the step's default price. */
  material_id: z.uuid().optional(),
  failure_percent: percentSchema(0, 100),
  blocks: blocksSchema,
});

function toResponse(row: StepPrice): StepPriceResponse {
  return {
    id: row.id,
    step_type_id: row.stepTypeId,
    material_id: row.materialId,
    failure_percent: row.failurePercent.toFixed(),
    blocks: row.blocks as Block[],
  };
}

/** What each step costs, per material or as the step's default (Pricing spec, Q2, Q3). */
@Injectable()
export class StepPricesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly units: UnitsService,
    private readonly audit: AuditService,
  ) {}

  /** Creates the step's price for the material (or its default), or replaces it. */
  async put(auth: TenantAuth, stepTypeId: string, input: z.infer<typeof stepPriceSchema>): Promise<StepPriceResponse> {
    return this.prisma.inTenant(auth.tenantId, async (tx) => {
      await this.findStepType(tx, stepTypeId);
      // Serialises saves for the step: Postgres would let two null-material defaults in side by side.
      await tx.$queryRaw`SELECT id FROM step_type WHERE id = ${stepTypeId}::uuid FOR UPDATE`;
      await this.checkPrice(tx, stepTypeId, input);
      const materialId = input.material_id ?? null;

      const current = await tx.stepPrice.findFirst({ where: { stepTypeId, materialId } });
      const data = { failurePercent: input.failure_percent, blocks: input.blocks as Prisma.InputJsonValue };
      const row = current
        ? await tx.stepPrice.update({ where: { id: current.id }, data })
        : await tx.stepPrice.create({ data: { stepTypeId, materialId, ...data } });
      const saved = toResponse(row);
      await this.record(tx, auth, row.id, current ? toResponse(current) : undefined, saved);
      return saved;
    });
  }

  /** The step's default first, then its material prices by material key. */
  async list(tenantId: string, stepTypeId: string): Promise<StepPriceResponse[]> {
    return this.prisma.inTenant(tenantId, async (tx) => {
      await this.findStepType(tx, stepTypeId);
      const rows = await tx.stepPrice.findMany({ where: { stepTypeId }, include: { material: { select: { key: true } } } });
      const order = (row: (typeof rows)[number]) => (row.material ? `1${row.material.key}` : '0');
      return rows.sort((a, b) => order(a).localeCompare(order(b))).map(toResponse);
    });
  }

  async remove(auth: TenantAuth, id: string): Promise<void> {
    await this.prisma.inTenant(auth.tenantId, async (tx) => {
      const row = await tx.stepPrice.findUnique({ where: { id } });
      if (!row) {
        throw new NotFoundException('Step price not found');
      }
      await tx.stepPrice.delete({ where: { id } });
      await this.record(tx, auth, id, toResponse(row), undefined);
    });
  }

  /**
   * Everything a step price must meet beyond its schema, for the workspace's prices and partners'
   * alike: the step type exists and is priced (400 for one nobody prices), the material exists, and
   * the blocks fit (`checkBlocks`).
   */
  async checkPrice(tx: Prisma.TransactionClient, stepTypeId: string, input: z.infer<typeof stepPriceSchema>): Promise<void> {
    const stepType = await tx.stepType.findUnique({ where: { id: stepTypeId }, select: { key: true, summaryGroup: true } });
    if (!stepType) {
      throw new NotFoundException('Step type not found');
    }
    if (stepType.summaryGroup === null) {
      throw new BadRequestException({ code: 'step_not_priced', message: "Nobody prices this step, so it can't have a price." });
    }
    if (input.material_id) {
      await this.findMaterial(tx, input.material_id);
      // A retired material can't get a new price: a 409 `material_retired` at `material_id`.
      await assertNotRetired(tx, [{ kind: 'material', id: input.material_id, path: 'material_id' }]);
    }
    const problems = await this.checkBlocks(tx, input.blocks);
    if (problems.length > 0) {
      throw new BadRequestException({ code: 'step_price_invalid', message: "Some of the price's blocks can't be used.", errors: problems });
    }
  }

  /**
   * Save-time checks a schema cannot make (Q3): every unit exists and fits its measure, and every
   * material named on a block exists and can be charged as the block says. The configuration's
   * material is only known per quote, so it is checked there. Every problem is returned, each at
   * its block's field, with messages that name no keys (they are shown to people).
   */
  private async checkBlocks(tx: Prisma.TransactionClient, blocks: Block[]): Promise<PriceProblem[]> {
    // Retired units are read too, so a retired one is reported as `unit_retired`, not `unit_unknown`.
    const units: UnitRow[] = await this.units.all(tx, { includeRetired: true });
    const problems: PriceProblem[] = [];
    const problem = (path: string, code: StepPriceProblem, message: string) => problems.push({ path, code, message });

    const unit = (path: string, key: string): UnitDef | null => {
      const found = units.find((candidate) => candidate.key === key);
      if (!found) problem(path, 'unit_unknown', 'There is no such unit.');
      else if (!found.active) problem(path, 'unit_retired', 'This unit is retired.');
      return found ?? null;
    };
    const fitsMeasure = (at: string, measure: keyof typeof MEASURE_DIMENSION, unitKey: string) => {
      const dimension = MEASURE_DIMENSION[measure];
      if (!dimension) {
        problem(`${at}.measure`, 'measure_not_priced', "This measure can't be priced.");
        return;
      }
      const found = unit(`${at}.unit`, unitKey);
      if (found && found.dimension !== dimension) problem(`${at}.unit`, 'unit_wrong_dimension', NOT_A_UNIT_OF[dimension]);
    };
    /** The material a block names, or null for the configuration's (or one already reported). */
    const fixed = async (path: string, source: MaterialSource): Promise<MaterialFacts | null> => {
      if ('configuration' in source) return null;
      const material = await tx.material.findUnique({ where: { id: source.material_id } });
      if (!material) {
        problem(path, 'material_not_found', 'There is no such material.');
        return null;
      }
      if (!material.active) problem(path, 'material_retired', 'This material is retired.');
      const pricedUnit = units.find((candidate) => candidate.key === material.pricedUnit);
      return pricedUnit ? { id: material.id, key: material.key, densityGCm3: material.densityGCm3, pricedUnit } : null;
    };
    const fits = (refusal: StepRefusal | null, materialPath: string, needPath: string) => {
      if (refusal?.code === 'density_missing') {
        problem(materialPath, 'density_missing', "The material has no density, so its weight and volume can't be converted.");
      } else if (refusal) {
        problem(needPath, 'unit_mismatch', "The material's price is per a unit that can't be charged this way.");
      }
    };

    for (const [index, block] of blocks.entries()) {
      const at = `blocks.${index}`;
      switch (block.kind) {
        case 'material': {
          const material = await fixed(`${at}.source.material_id`, block.source);
          if (material) fits(materialFit(material, block.basis), `${at}.source.material_id`, `${at}.basis`);
          break;
        }
        case 'machine_time':
        case 'labour':
          if (block.per) fitsMeasure(`${at}.per`, block.per.measure, block.per.unit);
          break;
        case 'per_measure':
          fitsMeasure(at, block.measure, block.unit);
          break;
        case 'batch':
          if (block.material) {
            const unitPath = `${at}.material.unit`;
            const lostIn = unit(unitPath, block.material.unit);
            if (lostIn && lostIn.dimension !== 'mass' && lostIn.dimension !== 'volume') {
              problem(unitPath, 'unit_wrong_dimension', 'Not a unit of weight or volume.');
            }
            const materialPath = `${at}.material.source.material_id`;
            const material = await fixed(materialPath, block.material.source);
            if (material && lostIn) fits(materialFit(material, lostIn), materialPath, unitPath);
          }
          break;
        case 'fixed':
        case 'setup':
          break;
      }
    }
    return problems;
  }

  private async findStepType(tx: Prisma.TransactionClient, id: string): Promise<void> {
    if (!(await tx.stepType.findUnique({ where: { id }, select: { id: true } }))) {
      throw new NotFoundException('Step type not found');
    }
  }

  /** Row-level security hides other workspaces' materials, so a foreign id is simply not found. */
  private async findMaterial(tx: Prisma.TransactionClient, id: string): Promise<Material> {
    const material = await tx.material.findUnique({ where: { id } });
    if (!material) {
      throw new NotFoundException('Material not found');
    }
    return material;
  }

  private async record(
    tx: Prisma.TransactionClient,
    auth: TenantAuth,
    id: string,
    before: StepPriceResponse | undefined,
    after: StepPriceResponse | undefined,
  ): Promise<void> {
    await this.audit.record(tx, {
      actor: { type: 'user', id: auth.userId },
      action: 'pricing.changed',
      subject: { type: 'step_price', id },
      before: before as Prisma.InputJsonValue | undefined,
      after: after as Prisma.InputJsonValue | undefined,
    });
  }
}
