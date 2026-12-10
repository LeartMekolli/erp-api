import { BadRequestException, Injectable, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { newId } from '../../common/ids/uuid';
import { decodeCursor } from '../../common/pagination/cursor';
import { toPage } from '../../common/pagination/page';
import type { Page } from '../../common/pagination/page';
import { ConfigService } from '../../config/config.service';
import { PrismaService } from '../../database/prisma.service';
import { Prisma } from '../../generated/prisma/client';
import type { Material, Quote, StepPrice } from '../../generated/prisma/client';
import { CheckService, checkRequestSchema } from '../catalog/check.service';
import type { Evaluation } from '../catalog/check.service';
import type { ResolvedPrice } from '../catalog/material-price';
import { MaterialsService } from '../catalog/materials.service';
import { UnitsService } from '../catalog/units';
import type { UnitDef } from '../catalog/units';
import { visibleTo } from '../catalog/visibility';
import type { TenantAuth } from '../identity/auth-context';
import { planOf, planOffersSpeed } from '../payments/plans/plan-of';
import type { PlanBenefits } from '../payments/plans/plan-of';
import { applicableSteps, chargedStepTypes } from '../workflow/applicable-steps';
import { resolveWorkflow, runnable } from '../workflow/coverage';
import { partnerStepTypeIds } from '../workflow/partner-steps';
import { AdjustmentsService } from './adjustments.service';
import type { Adjustments } from './adjustments.service';
import { composeAssembly } from './assembly-quote';
import type { Block } from './blocks';
import { keySchema } from './decimals';
import { priceConfiguration, tierFor } from './engine';
import type { Breakdown, PricedStep } from './engine';
import { partnerCost, pricesFor } from './partner-cost';
import type { PriceSource } from './partner-cost';
import type {
  BreakdownJson,
  QuoteInputs,
  QuoteMaterial,
  QuotePreviewBreakdown,
  QuotePrice,
  QuoteRefusal,
  QuoteResponse,
  QuoteResultResponse,
  QuoteSummaryResponse,
} from './quote-response';
import type { SummaryGroup } from './pricing-response';
import type { PricedMaterial } from './step-cost';
import { PricingProfileService } from './step-types.service';
import { customerSummary } from './summary';

const quoteFields = {
  ...checkRequestSchema.shape,
  product_id: z.uuid(),
  /** Pieces, a whole number from 1 to 1,000,000. */
  quantity: z.number().int().min(1).max(1_000_000),
  /** A delivery speed key of the workspace; omitted: the default speed, if there is one. */
  delivery_speed: keySchema.optional(),
};

export const quoteRequestSchema = z
  .object({
    ...quoteFields,
    /** A customer group key of the workspace; omitted: no group. Not with `customer_id`. */
    customer_group: keySchema.optional(),
    /** Quotes for that customer: its group applies and its people see the quote. */
    customer_id: z.uuid().optional(),
    /** A workshop picked for the customer; needs `customer_id`. */
    partner_id: z.uuid().optional(),
  })
  .refine((body) => !body.partner_id || body.customer_id, {
    path: ['partner_id'],
    message: 'a workshop is picked for a customer; send customer_id',
  });
export type QuoteRequest = z.infer<typeof quoteRequestSchema>;

/** What a customer may send: no customer group, which comes from the customer, and nothing unknown. */
export const customerQuoteRequestSchema = z.strictObject(quoteFields);
export type CustomerQuoteRequest = z.infer<typeof customerQuoteRequestSchema>;

/**
 * Who a quote is for. `customer` is the customer's own request and `staff` is staff quoting for
 * that customer: both may only quote the products the customer may see and the files it owns.
 * A quote with no customer has no context and may not use a customer's file. Pricing a saved quote
 * again (`requote()`) skips both rules, so a quote that was valid when made still can be placed.
 */
export interface QuoteContext {
  customerId: string;
  audience: 'customer' | 'staff';
}

/** Whoever asks for the quote: a staff user or a customer person. */
type Requester = Pick<TenantAuth, 'tenantId' | 'userId'>;

/** What was priced, for a picked workshop to judge whether it can take the job (Partners spec, goal 12). */
export interface QuotedJob {
  productId: string;
  quantity: number;
  /** The workflow version the quote was priced on, and the steps of it that apply. */
  workflowVersionId: string;
  stepIds: string[];
  optionValueIds: string[];
  /** At the chosen size, in base units (mm, mm², mm³). */
  measures: { type: string; value: Prisma.Decimal }[];
}

/**
 * A workshop the customer picked: its prices replace the workspace's on its steps, and the quote is
 * refused with `partner_unavailable` unless it `admits` the job, judged inside the quote's transaction.
 * Partners provides it, so Pricing never depends on Partners.
 */
export interface PartnerChoice {
  partnerId: string;
  admits(tx: Prisma.TransactionClient, job: QuotedJob): Promise<boolean>;
}

/** A configuration the pricing run accepted, with everything a quote saves of it. */
interface PricedRun {
  evaluation: Extract<Evaluation, { accepted: true }>;
  breakdown: Breakdown;
  materials: QuoteMaterial[];
  profile: Awaited<ReturnType<PricingProfileService['get']>>;
  /** The keys of the applicable steps' types that are the partner's; empty without a partner. */
  partnerStepKeys: Set<string>;
  /** The version the product's workflow was priced on, and the steps that applied, in workflow order. */
  workflow: { id: string; name: string; versionId: string; versionNumber: number; stepIds: string[] };
}

/** One part of an assembly, priced at the quantity the line needs (Orders spec, goal 6). */
interface PricedPart {
  position: number;
  /** How many go into one assembly. */
  quantityPer: number;
  product: { id: string; name: string };
  size: QuoteInputs['size'];
  quantity: number;
  result: PricedRun;
}

/** Quote prices are stored as Decimal(18, 2): below 10^16, as the engine keeps them. */
const PRICE_LIMIT = new Prisma.Decimal('1e16');
const MAX_QUANTITY = 1_000_000;

const HOUR_MS = 3_600_000;
const exact =(value: Prisma.Decimal) => value.toDecimalPlaces(10, Prisma.Decimal.ROUND_HALF_UP).toFixed();

function breakdownJson(
  breakdown: Breakdown,
  evaluation: Extract<Evaluation, { accepted: true }>,
  parts: BreakdownJson['parts'] = [],
): BreakdownJson {
  return {
    scale: evaluation.scale.toFixed(),
    measures: evaluation.measures.map((measure) => ({ type: measure.type, value: measure.value.toFixed(6), unit: measure.unit })),
    steps: breakdown.steps.map((step) => ({
      key: step.key,
      name: step.name,
      summary_group: step.summaryGroup,
      blocks: step.cost.blocks.map((block) => ({ ...block, amount: exact(block.amount) })),
      subtotal: exact(step.cost.subtotal),
      failure: exact(step.cost.failure),
      cost: exact(step.cost.cost),
    })),
    cost_per_piece: exact(breakdown.costPerPiece),
    overhead: exact(breakdown.overhead),
    min_size_surcharge: exact(breakdown.minSizeSurcharge),
    margin: { percent: breakdown.margin.percent.toFixed(), amount: exact(breakdown.margin.amount) },
    price_before_adjustments: exact(breakdown.priceBeforeAdjustments),
    adjustments: breakdown.adjustments.map((line) => ({ kind: line.kind, percent: line.percent.toFixed(), amount: exact(line.amount) })),
    unit_price_exact: exact(breakdown.unitPriceExact),
    unit_price: breakdown.unitPrice.toFixed(2),
    total: breakdown.total.toFixed(2),
    parts,
  };
}

/** The values a priced configuration answered, by group key, defaults included. */
const chosenOptions = (evaluation: Extract<Evaluation, { accepted: true }>) =>
  Object.fromEntries(evaluation.values.map((chosen) => [chosen.group, chosen.value]));

/**
 * What the customer pays per piece and in all, and its summary: a configuration's own price, or for
 * an assembly its own steps plus every part (`composeAssembly`).
 */
function linePrice(result: PricedRun, parts: PricedPart[], quantity: number) {
  const own = customerSummary(result.breakdown);
  if (parts.length === 0) {
    return { unitPrice: result.breakdown.unitPrice, total: result.breakdown.total, summary: own.lines };
  }
  return composeAssembly(
    { unitPrice: result.breakdown.unitPrice, summary: own.lines },
    parts.map((part) => ({
      unitPrice: part.result.breakdown.unitPrice,
      summary: customerSummary(part.result.breakdown).lines,
      quantityPer: part.quantityPer,
    })),
    quantity,
  );
}

const summaryJson = (lines: ReturnType<typeof linePrice>['summary']) => ({
  lines: lines.map((line) => ({ label: line.label, amount: line.amount.toFixed(2) })),
});

function quoteMaterial(material: Material, price: ResolvedPrice): QuoteMaterial {
  return {
    id: material.id,
    key: material.key,
    unit_price: price.unitPrice.toFixed(),
    per_unit: price.perUnit,
    source: price.source,
    as_of: price.asOf?.toISOString() ?? null,
    stale: price.stale,
  };
}

/** A step price of either list: the workspace's, or a partner's. */
type PriceRow = Pick<StepPrice, 'stepTypeId' | 'materialId' | 'failurePercent' | 'blocks'>;

/** The most specific price of each charged step type: for the configuration's material, else the default (Q2). */
function mostSpecific(rows: PriceRow[], steps: PricedStep[], materialId: string): Map<string, PriceRow> {
  const prices = new Map<string, PriceRow>();
  for (const step of steps) {
    const price =
      rows.find((row) => row.stepTypeId === step.id && row.materialId === materialId) ??
      rows.find((row) => row.stepTypeId === step.id && row.materialId === null);
    if (price) prices.set(step.id, price);
  }
  return prices;
}

/** Every material a step price names on its blocks. */
function namedMaterials(blocks: Block[]): string[] {
  const ids: string[] = [];
  for (const block of blocks) {
    if (block.kind === 'material' && 'material_id' in block.source) ids.push(block.source.material_id);
    if (block.kind === 'batch' && block.material && 'material_id' in block.material.source) {
      ids.push(block.material.source.material_id);
    }
  }
  return ids;
}

/** Prices a configuration and saves it as a quote that holds until it expires (Pricing spec). */
@Injectable()
export class QuotesService {
  /** Builds the picked workshop's choice when a lapsed quote is priced again; Partners registers it. */
  private requoteChoice?: (partnerId: string) => PartnerChoice;

  registerRequoteChoice(choice: (partnerId: string) => PartnerChoice): void {
    this.requoteChoice = choice;
  }

  /** Checks the customer may pick a workshop and builds the pick; Partners registers it. */
  private partnerPicker?: (tenantId: string, customerId: string, partnerId: string) => Promise<PartnerChoice>;

  registerPartnerPick(pick: (tenantId: string, customerId: string, partnerId: string) => Promise<PartnerChoice>): void {
    this.partnerPicker = pick;
  }

  /** The workshop picked for a customer, or why it can't be: unknown customer 404, not allowed to pick 403. */
  partnerPick(tenantId: string, customerId: string, partnerId: string): Promise<PartnerChoice> {
    if (!this.partnerPicker) {
      throw new InternalServerErrorException('This process cannot pick a workshop');
    }
    return this.partnerPicker(tenantId, customerId, partnerId);
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly check: CheckService,
    private readonly adjustments: AdjustmentsService,
    private readonly profile: PricingProfileService,
    private readonly materials: MaterialsService,
    private readonly units: UnitsService,
  ) {}

  /**
   * A saved quote's customer view, or why it cannot be quoted (nothing is saved then). With a
   * context, the quote is for that customer and gets the customer's own group; a quote for a
   * customer, whether its own request or staff's, may only name products it may see and files it
   * owns. Without a context the quote is internal and may not use a customer's file. Anything
   * else is not found.
   */
  create(
    auth: Requester,
    body: CustomerQuoteRequest & { customer_group?: string },
    context?: QuoteContext,
    partner?: PartnerChoice,
  ): Promise<QuoteResultResponse> {
    return this.save(auth, body, context, partner, false);
  }

  /** As `create`; `requote` (only `requote()` sets it) skips the product and file rules. */
  private async save(
    auth: Requester,
    body: CustomerQuoteRequest & { customer_group?: string },
    context: QuoteContext | undefined,
    partner: PartnerChoice | undefined,
    requote: boolean,
  ): Promise<QuoteResultResponse> {
    return this.prisma.inTenant(auth.tenantId, async (tx) => {
      const priced = await this.priceRequest(tx, auth.tenantId, body, context, partner, requote);
      if (!priced.accepted) {
        return { accepted: false, reasons: priced.reasons };
      }
      const { product, groupKey, speedKey, plan, result, parts } = priced;
      const { evaluation, profile } = result;
      const price = linePrice(result, parts, body.quantity);
      const expiresAt = new Date(Date.now() + profile.quoteValidHours * HOUR_MS);
      const shared = { expiresAt, createdByUserId: auth.userId, customerId: context?.customerId ?? null };
      const inputs = (options: Record<string, string>, size: QuoteInputs['size'], fileVersionId: string | null): QuoteInputs => ({
        options,
        size,
        file_version_id: fileVersionId,
        customer_group: groupKey,
        plan: plan?.key ?? null,
        delivery_speed: speedKey,
      });

      // A part's quote names its assembly's, so the assembly's is saved first, knowing its parts' ids.
      const partIds = parts.map(() => newId());
      const row = await tx.quote.create({
        data: {
          productId: product.id,
          quantity: body.quantity,
          currency: evaluation.price.currency,
          unitPrice: price.unitPrice,
          total: price.total,
          inputs: inputs(chosenOptions(evaluation), body.size ?? null, body.file_version_id ?? null),
          materials: result.materials,
          breakdown: breakdownJson(
            result.breakdown,
            evaluation,
            parts.map((part, index) => ({
              position: part.position,
              product: part.product,
              quantity: part.quantity,
              quote_id: partIds[index],
              unit_price: part.result.breakdown.unitPrice.toFixed(2),
              total: part.result.breakdown.total.toFixed(2),
            })),
          ),
          summary: summaryJson(price.summary),
          ...shared,
          partnerId: partner?.partnerId ?? null,
          partnerCost: partner ? partnerCost(result.breakdown.steps, result.partnerStepKeys, body.quantity) : null,
          workflowVersionId: result.workflow.versionId,
          stepIds: result.workflow.stepIds,
        },
      });
      for (const [index, part] of parts.entries()) {
        const { breakdown, evaluation: partEvaluation, materials } = part.result;
        await tx.quote.create({
          data: {
            id: partIds[index],
            productId: part.product.id,
            quantity: part.quantity,
            currency: partEvaluation.price.currency,
            unitPrice: breakdown.unitPrice,
            total: breakdown.total,
            inputs: inputs(chosenOptions(partEvaluation), part.size, null),
            materials,
            breakdown: breakdownJson(breakdown, partEvaluation),
            summary: summaryJson(customerSummary(breakdown).lines),
            ...shared,
            workflowVersionId: part.result.workflow.versionId,
            stepIds: part.result.workflow.stepIds,
            parentQuoteId: row.id,
            position: part.position,
          },
        });
      }
      return { accepted: true, quote: toSummary(row, product.name) };
    });
  }

  /** Refuses a workshop pick for an assembly, before any workshop is judged (Orders spec, B4). */
  async refuseAssemblyPick(tenantId: string, productId: string): Promise<void> {
    const product = await this.prisma.inTenant(tenantId, (tx) => tx.product.findUnique({ where: { id: productId }, select: { kind: true } }));
    if (product?.kind === 'assembly') {
      throw new BadRequestException("partner_id: a product made of parts is put together by the workspace; a workshop can't be picked for it");
    }
  }

  /**
   * As `create`, with nothing saved (no quote, no audit entry): the price a customer would be quoted,
   * such as with a workshop it may pick. Without a context the quote is internal. `breakdown` is the
   * staff view, only built with `withBreakdown`, else null.
   */
  async preview(
    auth: Requester,
    body: CustomerQuoteRequest & { customer_group?: string },
    context?: QuoteContext,
    partner?: PartnerChoice,
    withBreakdown = false,
  ): Promise<{ accepted: true; price: QuotePrice; breakdown: QuotePreviewBreakdown | null } | { accepted: false; reasons: QuoteRefusal[] }> {
    return this.prisma.inTenant(auth.tenantId, async (tx) => {
      const priced = await this.priceRequest(tx, auth.tenantId, body, context, partner);
      if (!priced.accepted) {
        return { accepted: false, reasons: priced.reasons };
      }
      const price = linePrice(priced.result, priced.parts, body.quantity);
      let breakdown: QuotePreviewBreakdown | null = null;
      if (withBreakdown) {
        breakdown = {
          ...breakdownJson(priced.result.breakdown, priced.result.evaluation),
          parts: priced.parts.map((part) => ({
            position: part.position,
            product: part.product,
            quantity: part.quantity,
            unit_price: part.result.breakdown.unitPrice.toFixed(2),
            total: part.result.breakdown.total.toFixed(2),
          })),
        };
      }
      return {
        accepted: true,
        price: {
          currency: priced.result.evaluation.price.currency,
          lines: summaryJson(price.summary).lines,
          unit_price: price.unitPrice.toFixed(2),
          total: price.total.toFixed(2),
        },
        breakdown,
      };
    });
  }

  /**
   * Prices a saved quote's inputs again and saves the result as a new quote for the same customer
   * (Orders spec, goal 2). A picked workshop must still take the job, else `partner_unavailable`.
   */
  async requote(auth: Requester, quoteId: string): Promise<QuoteResultResponse> {
    const quote = await this.prisma.inTenant(auth.tenantId, (tx) => this.find(tx, quoteId));
    if (quote.parentQuoteId) {
      throw new BadRequestException("A part's quote is priced again with its assembly's");
    }
    const inputs = quote.inputs as QuoteInputs;
    const body = {
      product_id: quote.productId,
      quantity: quote.quantity,
      options: inputs.options,
      ...(inputs.size ? { size: inputs.size } : {}),
      ...(inputs.file_version_id ? { file_version_id: inputs.file_version_id } : {}),
      ...(inputs.delivery_speed ? { delivery_speed: inputs.delivery_speed } : {}),
      // An internal quote keeps its group; a customer's gets the customer's own.
      ...(!quote.customerId && inputs.customer_group ? { customer_group: inputs.customer_group } : {}),
    } as CustomerQuoteRequest & { customer_group?: string };
    const context: QuoteContext | undefined = quote.customerId ? { customerId: quote.customerId, audience: 'staff' } : undefined;
    if (quote.partnerId && !this.requoteChoice) {
      throw new InternalServerErrorException('This process cannot price a picked workshop again');
    }
    const partner = quote.partnerId ? this.requoteChoice!(quote.partnerId) : undefined;
    return this.save(auth, body, context, partner, true);
  }

  /**
   * Everything a quote checks and prices, before anything is saved: the products the customer may
   * see and the files it owns (or, for an internal quote, files no customer owns; none of this when
   * `requote`), the group and speed, the pricing run, and the picked workshop, which must take the job as
   * priced (else `partner_unavailable`).
   */
  private async priceRequest(
    tx: Prisma.TransactionClient,
    tenantId: string,
    body: CustomerQuoteRequest & { customer_group?: string },
    context: QuoteContext | undefined,
    partner: PartnerChoice | undefined,
    requote = false,
  ) {
    if (context && body.customer_group) {
      throw new BadRequestException("customer_group: a customer's quote gets the customer's own group");
    }
    const customer = context ? await this.findCustomer(tx, context.customerId) : null;
    const onlyVisible = context && !requote ? visibleTo(context.customerId) : {};
    // Row-level security hides other tenants' products, so a foreign id is simply not found.
    const product = await tx.product.findFirst({
      where: { id: body.product_id, ...onlyVisible },
      select: { id: true, name: true, categoryId: true, kind: true },
    });
    if (!product) {
      throw new NotFoundException('Product not found');
    }
    if (partner && product.kind === 'assembly') {
      throw new BadRequestException("partner_id: a product made of parts is put together by the workspace; a workshop can't be picked for it");
    }
    if (!requote && body.file_version_id) {
      // With a customer, only its own files; without, nothing a customer owns (a plain `not` would
      // drop files with no owner type, as NULL never compares).
      const owned = await tx.fileVersion.findFirst({
        where: {
          id: body.file_version_id,
          file: context
            ? { ownerType: 'customer', ownerId: context.customerId }
            : { OR: [{ ownerType: null }, { ownerType: { not: 'customer' } }] },
        },
        select: { id: true },
      });
      if (!owned) {
        throw new NotFoundException('File version not found');
      }
    }
    const adjustments = await this.adjustments.load(tx, { categoryId: product.categoryId, productId: product.id });
    const groupKey = customer ? customer.groupKey : (body.customer_group ?? null);
    if (groupKey && !adjustments.groups.has(groupKey)) {
      throw new BadRequestException(`customer_group: ${groupKey} is not a customer group of this workspace`);
    }
    const speedKey = body.delivery_speed ?? adjustments.defaultSpeedKey;
    if (speedKey && !adjustments.speeds.has(speedKey)) {
      throw new BadRequestException(`delivery_speed: ${speedKey} is not a delivery speed of this workspace`);
    }
    // A customer's quote gets its plan's discount and only the speeds it offers (Payments 2, goal 8):
    // the workspace's default speed, and those the plan lists.
    const plan = context ? await planOf(tx, context.customerId) : null;
    if (plan && speedKey && !planOffersSpeed(plan, speedKey, adjustments.defaultSpeedKey)) {
      throw new BadRequestException(`delivery_speed: ${speedKey} is not offered on the customer's plan (${plan.name})`);
    }

    const result = await this.run(tx, tenantId, product, body, { adjustments, groupKey, speedKey, plan, partnerId: partner?.partnerId });
    if (!result.accepted) {
      return { accepted: false as const, reasons: result.reasons };
    }
    let parts: PricedPart[] = [];
    if (product.kind === 'assembly') {
      const priced = await this.priceParts(tx, tenantId, product.id, result.evaluation, body.quantity, { groupKey, speedKey, plan });
      if ('reasons' in priced) {
        return { accepted: false as const, reasons: priced.reasons };
      }
      parts = priced.parts;
      if (linePrice(result, parts, body.quantity).total.greaterThanOrEqualTo(PRICE_LIMIT)) {
        return { accepted: false as const, reasons: [{ code: 'price_too_large' as const, message: 'The total is too large to quote' }] };
      }
    }
    if (partner) {
      const job: QuotedJob = {
        productId: product.id,
        quantity: body.quantity,
        workflowVersionId: result.workflow.versionId,
        stepIds: result.workflow.stepIds,
        optionValueIds: result.evaluation.valueIds,
        measures: result.evaluation.measures,
      };
      if (!(await partner.admits(tx, job))) {
        return {
          accepted: false as const,
          reasons: [{ code: 'partner_unavailable' as const, message: 'The workshop picked cannot take this job right now' }],
        };
      }
    }
    return { accepted: true as const, product, groupKey, speedKey, plan, result, parts };
  }

  /**
   * Prices each part of an assembly as its own configuration (Orders spec, goal 6; B6): the
   * assembly's chosen values for the groups the part offers (its other groups take their defaults),
   * the part's own size and design, the assembly's quantity times how many go into one, and the
   * assembly's group and speed. Every refusal of every part is reported, each naming its part.
   */
  private async priceParts(
    tx: Prisma.TransactionClient,
    tenantId: string,
    assemblyId: string,
    chosen: Extract<Evaluation, { accepted: true }>,
    quantity: number,
    pricing: { groupKey: string | null; speedKey: string | null; plan: PlanBenefits | null },
  ): Promise<{ parts: PricedPart[] } | { reasons: QuoteRefusal[] }> {
    const rows = await tx.assemblyPart.findMany({
      where: { assemblyId },
      orderBy: { position: 'asc' },
      include: { part: { select: { id: true, name: true, categoryId: true, optionGroups: { select: { group: { select: { key: true } } } } } } },
    });
    if (rows.length === 0) {
      return { reasons: [{ code: 'no_steps', message: 'This product is made of parts, and has none yet' }] };
    }
    const parts: PricedPart[] = [];
    const reasons: QuoteRefusal[] = [];
    for (const row of rows) {
      const named = (reason: QuoteRefusal): QuoteRefusal => ({ ...reason, part: row.position, message: `Part ${row.part.name}: ${reason.message}` });
      const partQuantity = quantity * row.quantity;
      if (partQuantity > MAX_QUANTITY) {
        reasons.push(named({ code: 'quantity_too_large', message: `${partQuantity} pieces are more than one quote can hold` }));
        continue;
      }
      const offered = new Set(row.part.optionGroups.map((group) => group.group.key));
      const options = Object.fromEntries(chosen.values.filter((value) => offered.has(value.group)).map((value) => [value.group, value.value]));
      const size = (row.size as QuoteInputs['size']) ?? null;
      const adjustments = await this.adjustments.load(tx, { categoryId: row.part.categoryId, productId: row.part.id });
      const result = await this.run(tx, tenantId, row.part, { options, ...(size ? { size } : {}), quantity: partQuantity }, { adjustments, ...pricing });
      if (!result.accepted) {
        reasons.push(...result.reasons.map(named));
        continue;
      }
      parts.push({
        position: row.position,
        quantityPer: row.quantity,
        product: { id: row.part.id, name: row.part.name },
        size,
        quantity: partQuantity,
        result,
      });
    }
    return reasons.length > 0 ? { reasons } : { parts };
  }

  /** A customer's quotes as it sees them, newest first. */
  async customerList(
    tenantId: string,
    customerId: string,
    query: { limit: number; cursor?: string },
  ): Promise<Page<QuoteSummaryResponse>> {
    const secret = this.config.get('APP_SECRET');
    const after = query.cursor ? decodeCursor(query.cursor, secret) : undefined;
    return this.prisma.inTenant(tenantId, async (tx) => {
      const rows = await tx.quote.findMany({
        // A part's quote is the assembly's business: only the assembly's is listed (Orders spec, goal 6).
        where: { customerId, parentQuoteId: null, ...(after ? { id: { lt: after.id } } : {}) },
        orderBy: { id: 'desc' },
        take: query.limit + 1,
        include: { product: { select: { name: true } } },
      });
      const page = toPage(rows, query.limit, secret);
      return { data: page.data.map((row) => toSummary(row, row.product.name)), next_cursor: page.next_cursor };
    });
  }

  /** One of the customer's quotes as it sees it; another customer's, or an internal one, is not found. */
  async customerSummary(tenantId: string, customerId: string, id: string): Promise<QuoteSummaryResponse> {
    return this.prisma.inTenant(tenantId, async (tx) => {
      const row = await tx.quote.findFirst({ where: { id, customerId, parentQuoteId: null }, include: { product: { select: { name: true } } } });
      if (!row) {
        throw new NotFoundException('Quote not found');
      }
      return toSummary(row, row.product.name);
    });
  }

  async get(tenantId: string, id: string): Promise<QuoteResponse> {
    return this.prisma.inTenant(tenantId, async (tx) => {
      const row = await this.find(tx, id);
      return toStaffView(row, (await workflowOf(tx, [row])).get(row.id)!);
    });
  }

  async summary(tenantId: string, id: string): Promise<QuoteSummaryResponse> {
    return this.prisma.inTenant(tenantId, async (tx) => {
      const row = await this.find(tx, id);
      const product = await tx.product.findUniqueOrThrow({ where: { id: row.productId }, select: { name: true } });
      return toSummary(row, product.name);
    });
  }

  async list(tenantId: string, query: { limit: number; cursor?: string }): Promise<Page<QuoteResponse>> {
    const secret = this.config.get('APP_SECRET');
    const after = query.cursor ? decodeCursor(query.cursor, secret) : undefined;
    return this.prisma.inTenant(tenantId, async (tx) => {
      const rows = await tx.quote.findMany({
        where: { parentQuoteId: null, ...(after ? { id: { lt: after.id } } : {}) },
        orderBy: { id: 'desc' },
        take: query.limit + 1,
      });
      const page = toPage(rows, query.limit, secret);
      const workflows = await workflowOf(tx, page.data);
      return { data: page.data.map((row) => toStaffView(row, workflows.get(row.id)!)), next_cursor: page.next_cursor };
    });
  }

  /**
   * What a saved quote's job costs with a partner (Partners spec, goal 8 and B1): its inputs priced
   * again at today's prices, with the partner's prices on the partner's steps, summing only those
   * steps. A step the partner hasn't priced, or anything else that can't be priced, is a refusal.
   * `quantity`: the job's pieces when they aren't the quote's, as for a remake (Orders 3 spec, goal 4).
   */
  async costFor(
    tx: Prisma.TransactionClient,
    quoteId: string,
    partnerId: string,
    quantity?: number,
  ): Promise<{ cost: Prisma.Decimal; refusals: [] } | { cost: null; refusals: QuoteRefusal[] }> {
    const quote = await this.find(tx, quoteId);
    const pieces = quantity ?? quote.quantity;
    const product = await tx.product.findUniqueOrThrow({
      where: { id: quote.productId },
      select: { id: true, name: true, categoryId: true },
    });
    const inputs = quote.inputs as QuoteInputs;
    const adjustments = await this.adjustments.load(tx, { categoryId: product.categoryId, productId: product.id });
    const request = {
      options: inputs.options,
      size: inputs.size ?? undefined,
      file_version_id: inputs.file_version_id ?? undefined,
      quantity: pieces,
    };
    // The quote's own version and steps, so a version saved later changes neither the cost nor which
    // steps are the partner's.
    const fixed = { versionId: quote.workflowVersionId, stepIds: quote.stepIds };
    const result = await this.run(
      tx,
      quote.tenantId,
      product,
      request,
      {
        adjustments,
        groupKey: inputs.customer_group,
        speedKey: inputs.delivery_speed,
        // The partner's cost comes from the steps; the customer's adjustments don't change it.
        plan: null,
        partnerId,
      },
      fixed,
    );
    if (!result.accepted) {
      return { cost: null, refusals: result.reasons };
    }
    return { cost: partnerCost(result.breakdown.steps, result.partnerStepKeys, pieces), refusals: [] };
  }

  /**
   * Prices a configuration (Pricing spec, "Order of calculation"): the Catalog check, the workflow
   * version's applicable steps, each charged step type's price and the materials they name, then the
   * engine. With `partnerId`, the partner's prices replace the workspace's on the partner's steps.
   * With `fixed`, the version and the applicable steps are the ones given (a saved quote's), not
   * the newest version's.
   */
  private async run(
    tx: Prisma.TransactionClient,
    tenantId: string,
    product: { id: string; name: string },
    request: z.infer<typeof checkRequestSchema> & { quantity: number },
    pricing: { adjustments: Adjustments; groupKey: string | null; speedKey: string | null; plan: PlanBenefits | null; partnerId?: string },
    fixed?: { versionId: string; stepIds: string[] },
  ): Promise<
    | { accepted: false; reasons: QuoteRefusal[] }
    | {
        accepted: true;
        evaluation: Extract<Evaluation, { accepted: true }>;
        breakdown: Breakdown;
        materials: QuoteMaterial[];
        profile: Awaited<ReturnType<PricingProfileService['get']>>;
        /** The keys of the applicable steps' types that are the partner's; empty without a partner. */
        partnerStepKeys: Set<string>;
        workflow: PricedRun['workflow'];
      }
  > {
    // 1. The Catalog check.
    const evaluation = await this.check.evaluate(tx, tenantId, product.id, request);
    if (!evaluation.accepted) {
      return { accepted: false, reasons: evaluation.reasons };
    }

    // 2. The workflow version and its applicable steps.
    const workflow = fixed ? await this.fixedWorkflow(tx, fixed) : await resolveWorkflow(tx, product.id);
    if (!workflow) {
      return { accepted: false, reasons: [{ code: 'workflow_missing', message: `Product ${product.name} has no workflow` }] };
    }
    const runnables = workflow.steps.map(runnable);
    const applicableIds = fixed ? fixed.stepIds : applicableSteps(runnables, evaluation.valueIds);
    const applicable = workflow.steps.filter((step) => applicableIds.includes(step.id));

    // 3. The step types charged: the applicable priced steps' types, each once, in workflow order.
    const typeById = new Map(workflow.steps.map((step) => [step.stepTypeId, step.stepType]));
    const charged: PricedStep[] = chargedStepTypes(runnables, applicableIds).map((id) => {
      const type = typeById.get(id)!;
      return { id: type.id, key: type.key, name: type.name, summaryGroup: type.summaryGroup as SummaryGroup };
    });
    if (charged.length === 0) {
      return {
        accepted: false,
        reasons: [{ code: 'no_steps', message: `No priced step of workflow ${workflow.name} applies to this configuration` }],
      };
    }

    // Each step's price (the material's own, else the step's default; the partner's on its steps)
    // and every material it names.
    const materialId = evaluation.material.id;
    const where = { stepTypeId: { in: charged.map((step) => step.id) }, OR: [{ materialId: null }, { materialId }] };
    const partnerStepTypes = pricing.partnerId ? partnerStepTypeIds(applicable) : new Set<string>();
    const source: PriceSource<PriceRow> = {
      workspace: mostSpecific(await tx.stepPrice.findMany({ where }), charged, materialId),
      partner: pricing.partnerId
        ? {
            partnerStepTypeIds: partnerStepTypes,
            prices: mostSpecific(
              await tx.partnerStepPrice.findMany({ where: { ...where, partnerId: pricing.partnerId } }),
              charged,
              materialId,
            ),
          }
        : undefined,
    };
    const prices = new Map<string, PriceRow>();
    for (const step of charged) {
      const price = pricesFor(source, step.id);
      if (price) prices.set(step.id, price);
    }
    const units = await this.units.all(tx);
    const priced = await this.pricedMaterials(tx, tenantId, evaluation, prices, units);
    if ('reasons' in priced) {
      return { accepted: false, reasons: priced.reasons };
    }

    // 4–7. The engine.
    const { adjustments, groupKey, speedKey, plan } = pricing;
    // A plan may set its own surcharge for a speed; null keeps the speed's own.
    const planSurcharge = speedKey ? (plan?.speeds.get(speedKey) ?? null) : null;
    const profile = await this.profile.get(tx);
    const result = priceConfiguration({
      quantity: request.quantity,
      steps: charged.map((step) => {
        const price = prices.get(step.id);
        return { step, price: price ? { failurePercent: price.failurePercent, blocks: price.blocks as Block[] } : null };
      }),
      measures: evaluation.measures,
      units,
      materials: priced.materials,
      overheadPerPiece: profile.overheadPerPiece,
      minSize: adjustments.minSize,
      marginPercent: adjustments.marginPercent,
      tier: tierFor(adjustments.tiers, request.quantity),
      // A saved quote's group or speed may since have been removed; it then no longer applies.
      groupPercent: groupKey ? (adjustments.groups.get(groupKey) ?? null) : null,
      planPercent: plan && !plan.discountPercent.isZero() ? plan.discountPercent : null,
      speedPercent: speedKey ? (planSurcharge ?? adjustments.speeds.get(speedKey) ?? null) : null,
    });
    if (!result.accepted) {
      return { accepted: false, reasons: result.reasons };
    }
    return {
      accepted: true,
      evaluation,
      breakdown: result.breakdown,
      materials: priced.list,
      profile,
      partnerStepKeys: new Set(charged.filter((step) => partnerStepTypes.has(step.id)).map((step) => step.key)),
      workflow: {
        id: workflow.workflowId,
        name: workflow.name,
        versionId: workflow.versionId,
        versionNumber: workflow.versionNumber,
        stepIds: applicableIds,
      },
    };
  }

  /** A saved quote's version, with its steps; one that is gone cannot happen for a quote made since quotes record it. */
  private async fixedWorkflow(tx: Prisma.TransactionClient, fixed: { versionId: string; stepIds: string[] }) {
    const version = await tx.workflowVersion.findUnique({
      where: { id: fixed.versionId },
      include: {
        workflow: { select: { id: true, name: true } },
        steps: { include: { stepType: true, options: { select: { optionValueId: true } } }, orderBy: { position: 'asc' } },
      },
    });
    if (!version) {
      throw new InternalServerErrorException('The workflow version the quote was priced on is gone');
    }
    const wanted = new Set(fixed.stepIds);
    if (version.steps.filter((step) => wanted.has(step.id)).length !== wanted.size) {
      throw new InternalServerErrorException('A step the quote was priced on is gone from its workflow version');
    }
    return {
      workflowId: version.workflow.id,
      name: version.workflow.name,
      versionId: version.id,
      versionNumber: version.number,
      steps: version.steps.filter((step) => wanted.has(step.id)),
    };
  }

  /**
   * The configuration's material under `'configuration'`, and every material the steps name, each
   * with its current price; a named material without a usable price refuses the steps that use it.
   */
  private async pricedMaterials(
    tx: Prisma.TransactionClient,
    tenantId: string,
    evaluation: Extract<Evaluation, { accepted: true }>,
    prices: Map<string, PriceRow>,
    units: UnitDef[],
  ): Promise<{ materials: Map<string, PricedMaterial>; list: QuoteMaterial[] } | { reasons: QuoteRefusal[] }> {
    const unit = (key: string) => units.find((candidate) => candidate.key === key)!;
    const toPriced = (material: Material, price: ResolvedPrice): PricedMaterial => ({
      id: material.id,
      key: material.key,
      densityGCm3: material.densityGCm3,
      pricedUnit: unit(material.pricedUnit),
      price,
    });

    const materials = new Map<string, PricedMaterial>([['configuration', toPriced(evaluation.material, evaluation.price)]]);
    const list = new Map<string, QuoteMaterial>([[evaluation.material.id, quoteMaterial(evaluation.material, evaluation.price)]]);
    const reasons: QuoteRefusal[] = [];
    const stepKeys = await this.stepKeys(tx, [...prices.keys()]);

    for (const [stepTypeId, price] of prices) {
      for (const id of namedMaterials(price.blocks as Block[])) {
        if (materials.has(id)) continue;
        const material = await tx.material.findUnique({ where: { id } });
        const resolved = material ? await this.materials.priceOf(tx, tenantId, material) : null;
        if (!material || !resolved || 'missing' in resolved) {
          const why = resolved && 'missing' in resolved ? resolved.missing : 'it no longer exists';
          reasons.push({
            code: 'price_missing',
            step: stepKeys.get(stepTypeId)!,
            message: `Material ${material?.key ?? id}: ${why}`,
            material_id: id,
            ...(resolved && 'missing' in resolved ? { price_reason: resolved.reason } : {}),
          });
          continue;
        }
        materials.set(id, toPriced(material, resolved));
        list.set(id, quoteMaterial(material, resolved));
      }
    }
    if (reasons.length > 0) {
      return { reasons };
    }
    return { materials, list: [...list.values()] };
  }

  private async stepKeys(tx: Prisma.TransactionClient, ids: string[]): Promise<Map<string, string>> {
    const rows = await tx.stepType.findMany({ where: { id: { in: ids } }, select: { id: true, key: true } });
    return new Map(rows.map((row) => [row.id, row.key]));
  }

  /** Row-level security hides other workspaces' customers, so a foreign id is not found. */
  private async findCustomer(tx: Prisma.TransactionClient, id: string): Promise<{ groupKey: string | null }> {
    const customer = await tx.customer.findUnique({ where: { id }, select: { customerGroup: { select: { key: true } } } });
    if (!customer) {
      throw new NotFoundException('Customer not found');
    }
    return { groupKey: customer.customerGroup?.key ?? null };
  }

  private async find(tx: Prisma.TransactionClient, id: string): Promise<Quote> {
    const row = await tx.quote.findUnique({ where: { id } });
    if (!row) {
      throw new NotFoundException('Quote not found');
    }
    return row;
  }
}

const isExpired = (row: Quote) => Date.now() >= row.expiresAt.getTime();

function toSummary(row: Quote, productName: string): QuoteSummaryResponse {
  return {
    id: row.id,
    product: { id: row.productId, name: productName },
    quantity: row.quantity,
    currency: row.currency,
    lines: (row.summary as { lines: QuoteSummaryResponse['lines'] }).lines,
    unit_price: row.unitPrice.toFixed(2),
    total: row.total.toFixed(2),
    expires_at: row.expiresAt.toISOString(),
    expired: isExpired(row),
  };
}

/** The version a quote was priced on, with the quote's steps in workflow order. */
async function workflowOf(tx: Prisma.TransactionClient, rows: Quote[]): Promise<Map<string, QuoteResponse['workflow']>> {
  const versionIds = [...new Set(rows.map((row) => row.workflowVersionId))];
  const versions = await tx.workflowVersion.findMany({
    where: { id: { in: versionIds } },
    select: { id: true, number: true, workflow: { select: { id: true, name: true } }, steps: { select: { id: true, key: true, name: true } } },
  });
  const byVersion = new Map(versions.map((version) => [version.id, version]));
  const views = new Map<string, QuoteResponse['workflow']>();
  for (const row of rows) {
    const version = byVersion.get(row.workflowVersionId);
    if (!version) {
      // The foreign key keeps a quote's version; only a broken database gets here.
      throw new InternalServerErrorException(`Quote ${row.id} has no workflow version`);
    }
    const steps = new Map(version.steps.map((step) => [step.id, step]));
    views.set(row.id, {
      id: version.workflow.id,
      name: version.workflow.name,
      version: version.number,
      // `stepIds` is saved in workflow order.
      steps: row.stepIds.flatMap((id) => {
        const step = steps.get(id);
        return step ? [{ key: step.key, name: step.name }] : [];
      }),
    });
  }
  return views;
}

function toStaffView(row: Quote, workflow: QuoteResponse['workflow']): QuoteResponse {
  // Quotes saved before assemblies existed have no `parts`.
  const breakdown = row.breakdown as Omit<BreakdownJson, 'parts'> & { parts?: BreakdownJson['parts'] };
  return {
    id: row.id,
    product_id: row.productId,
    quantity: row.quantity,
    currency: row.currency,
    unit_price: row.unitPrice.toFixed(2),
    total: row.total.toFixed(2),
    expires_at: row.expiresAt.toISOString(),
    expired: isExpired(row),
    created_at: row.createdAt.toISOString(),
    customer_id: row.customerId,
    partner: row.partnerId && row.partnerCost ? { id: row.partnerId, cost: row.partnerCost.toFixed(2) } : null,
    workflow,
    // Quotes made before plans existed have no `plan`.
    inputs: { plan: null, ...(row.inputs as Omit<QuoteInputs, 'plan'>) },
    materials: row.materials as QuoteMaterial[],
    breakdown: { ...breakdown, parts: breakdown.parts ?? [] },
  };
}
