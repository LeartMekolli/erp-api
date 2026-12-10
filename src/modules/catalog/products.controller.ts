import { Body, Controller, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { pageSchema } from '../../common/pagination/page';
import type { Page } from '../../common/pagination/page';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { ApiDoc } from '../../docs/api-doc';
import { CurrentTenant, CurrentUser } from '../identity/auth-context';
import type { TenantAuth } from '../identity/auth-context';
import { RequirePermission } from '../identity/route-markers';
import { pricingPermissionRequiredResponseSchema } from '../workflow/workflow-response';
import {
  categoryInUseResponseSchema,
  categoryNameTakenResponseSchema,
  fileMeasureMissingResponseSchema,
  fileNotMeasuredResponseSchema,
  measureMissingResponseSchema,
  productInUseResponseSchema,
  productNameTakenResponseSchema,
  retiredResponseSchema,
} from './conflict-response';
import { categoryResponseSchema, productResponseSchema } from './product-response';
import { includeRetiredQuerySchema, wantsRetired } from './retire';
import type { CategoryResponse, ProductResponse } from './product-response';
import {
  ProductsService,
  assemblyPartsSchema,
  createCategorySchema,
  createProductSchema,
  designFileSchema,
  productListQuerySchema,
  productOptionsInputSchema,
  updateCategorySchema,
  updateProductSchema,
} from './products.service';

const idSchema = z.uuid();

/** Categories and products (Catalog spec C2, C3, C4, B1). */
@Controller('catalog')
export class ProductsController {
  constructor(private readonly products: ProductsService) {}

  @ApiDoc({
    summary: 'Create a category and the measures its design files must have.',
    description: '`required_measures` are measure types such as `volume` or `bounding_box_x`. `key` left out is made from the name (`rings`, then `rings_2`). A `key` already in use is a 409 `key_taken`; a name another category has, in any case and retired or not, is a 409 `name_taken` with that `category`.',
    body: createCategorySchema,
    response: categoryResponseSchema,
    errors: [400, { status: 409, schema: categoryNameTakenResponseSchema }],
  })
  @RequirePermission('catalog.write')
  @Post('categories')
  createCategory(
    @CurrentTenant() tenantId: string,
    @Body(new ZodValidationPipe(createCategorySchema)) body: z.infer<typeof createCategorySchema>,
  ): Promise<CategoryResponse> {
    return this.products.createCategory(tenantId, body);
  }

  @ApiDoc({
    summary: 'Every category.',
    description: 'Retired categories are left out unless `include_retired=true`.',
    query: includeRetiredQuerySchema,
    response: z.strictObject({ data: z.array(categoryResponseSchema) }),
    errors: [400],
  })
  @RequirePermission('catalog.read')
  @Get('categories')
  async listCategories(
    @CurrentTenant() tenantId: string,
    @Query(new ZodValidationPipe(includeRetiredQuerySchema)) query: z.infer<typeof includeRetiredQuerySchema>,
  ): Promise<{ data: CategoryResponse[] }> {
    return { data: await this.products.listCategories(tenantId, wantsRetired(query)) };
  }

  @ApiDoc({
    summary: "Rename a category, change the measures its design files must have, or retire or restore it.",
    description:
      '`active: false` retires the category, `true` brings it back; retiring is a 409 `in_use` with `used_by` while an ' +
      'active product is in it. `required_measures` replaces the whole list. Adding a measure that an active ready-made product\'s pinned design file lacks is a 409 ' +
      '`measure_missing` listing those `products`; removing measures always works. A name another category has, ' +
      'in any case and retired or not, is a 409 `name_taken` with that `category`. Recorded in the audit log.',
    body: updateCategorySchema,
    response: categoryResponseSchema,
    errors: [
      400,
      404,
      { status: 409, schema: categoryNameTakenResponseSchema },
      { status: 409, schema: categoryInUseResponseSchema },
      { status: 409, schema: measureMissingResponseSchema },
    ],
  })
  @RequirePermission('catalog.write')
  @Patch('categories/:id')
  updateCategory(
    @CurrentUser() auth: TenantAuth,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(updateCategorySchema)) body: z.infer<typeof updateCategorySchema>,
  ): Promise<CategoryResponse> {
    return this.products.updateCategory(auth, id, body);
  }

  @ApiDoc({
    summary: 'Create a custom, ready-made or assembly product with how it can be sized.',
    description:
      '`custom`: the customer brings the design file. `ready_made`: the product pins its own measured file through ' +
      '`PUT /catalog/products/{id}/design-file`. `assembly`: made of ready-made parts (`PUT /catalog/products/{id}/parts`), ' +
      'with no design file and `sizing: none`, never a customer\'s own. `sizing` is `none`, a `range` of scale factors (`min` < `max`), or ' +
      '`named` sizes, each with a `key` (the code orders and checks refer to), a `name` people read (1 to 40 characters, ' +
      'unique in the product in any case) and a scale; scales are decimal strings from 0.01 to 100. `material_id` fixes the material; ' +
      'without it, an option value selects one. `key` left out is made from the name. A `key` already in use is a 409 ' +
      '`key_taken`; a name another product has in the same scope (the shared catalog, or the same customer), in any ' +
      'case and retired or not, is a 409 `name_taken` with that `product`. A retired category or material is a 409 ' +
      '`category_retired` or `material_retired` with the `path` of the field.',
    body: createProductSchema,
    response: productResponseSchema,
    errors: [400, 404, { status: 409, schema: productNameTakenResponseSchema }, { status: 409, schema: retiredResponseSchema }],
  })
  @RequirePermission('catalog.write')
  @Post('products')
  create(
    @CurrentTenant() tenantId: string,
    @Body(new ZodValidationPipe(createProductSchema)) body: z.infer<typeof createProductSchema>,
  ): Promise<ProductResponse> {
    return this.products.create(tenantId, body);
  }

  @ApiDoc({
    summary: 'List products with their options and design file, newest first or by name.',
    description:
      'With `customer_id`, only the products that customer can see and quote, which never includes a retired one; ' +
      'the other filters narrow that further. Otherwise retired products are left out unless `include_retired=true`. ' +
      'Filters: `category_id`, `kind`, `published`, `scope` (`shared` or `private`) and `q` (part of the name, in any case). ' +
      '`sort` is `-created` (newest first, the default) or `name`. A `cursor` is only good for the sort it came from; another is a 400.',
    query: productListQuerySchema,
    response: pageSchema(productResponseSchema),
    errors: [400, 404],
  })
  @RequirePermission('catalog.read')
  @Get('products')
  list(
    @CurrentTenant() tenantId: string,
    @Query(new ZodValidationPipe(productListQuerySchema)) query: z.infer<typeof productListQuerySchema>,
  ): Promise<Page<ProductResponse>> {
    return this.products.list(tenantId, query);
  }

  @ApiDoc({
    summary: 'A product with its options and design file.',
    response: productResponseSchema,
    errors: [400, 404],
  })
  @RequirePermission('catalog.read')
  @Get('products/:id')
  get(@CurrentTenant() tenantId: string, @Param('id', new ZodValidationPipe(idSchema)) id: string): Promise<ProductResponse> {
    return this.products.get(tenantId, id);
  }

  @ApiDoc({
    summary: "Change a product's name, category, sizing or fixed material.",
    description:
      'Key and kind stay as created. Moving a ready-made product to a category whose required measures its design ' +
      'file lacks is a 409 `file_measure_missing` with the missing `measures` and that `category`. Changing the ' +
      "customer of a product that carries a customer's own design file is a 409 `file_other_customer`. " +
      "A product on its category's workflow follows the new category's: when that changes its priced steps, a move " +
      'also needs `pricing.write`, else a 403 `pricing_permission_required` naming the steps. New `sizing` that no ' +
      'longer offers the size an active assembly makes the product at is a 409 `in_use` with those `assemblies` in `used_by`. ' +
      'A name another product has in the scope the product ends up in (a rename, a move between the shared catalog ' +
      'and a customer, or both), in any case, is a 409 `name_taken` with that `product`. `active: false` retires the ' +
      'product and `true` brings it back; retiring is a 409 `in_use` with `used_by` while an active assembly has it as a ' +
      'part. Restoring while its category, material, option groups, values or parts include a retired one, and moving it to ' +
      'a retired category or a retired material, is a 409 `category_retired`, `material_retired`, `option_group_retired`, ' +
      '`option_value_retired` or `product_retired` with the `path` of the field.',
    body: updateProductSchema,
    response: productResponseSchema,
    errors: [
      400,
      { status: 403, schema: pricingPermissionRequiredResponseSchema },
      404,
      { status: 409, schema: productNameTakenResponseSchema },
      { status: 409, schema: productInUseResponseSchema },
      { status: 409, schema: retiredResponseSchema },
      { status: 409, schema: fileMeasureMissingResponseSchema },
    ],
  })
  @RequirePermission('catalog.write')
  @Patch('products/:id')
  update(
    @CurrentUser() auth: TenantAuth,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(updateProductSchema)) body: z.infer<typeof updateProductSchema>,
  ): Promise<ProductResponse> {
    return this.products.update(auth, id, body);
  }

  @ApiDoc({
    summary: 'Replace the option groups a product offers, with the values it allows and their defaults.',
    description:
      'Each group lists the values it allows from that group; a default must be one of them. An empty `groups` ' +
      'removes every option. A retired group or value is a 409 `option_group_retired` or `option_value_retired` ' +
      'with the `path` of the field.',
    body: productOptionsInputSchema,
    response: productResponseSchema,
    errors: [400, 404, { status: 409, schema: retiredResponseSchema }],
  })
  @RequirePermission('catalog.write')
  @Put('products/:id/options')
  setOptions(
    @CurrentTenant() tenantId: string,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(productOptionsInputSchema)) body: z.infer<typeof productOptionsInputSchema>,
  ): Promise<ProductResponse> {
    return this.products.setOptions(tenantId, id, body);
  }

  @ApiDoc({
    summary: "Replace an assembly's parts, each with how many go into one assembly and the size it is made at.",
    description:
      'Every part is a shared ready-made product, so never an assembly itself (one level only), listed once, at a ' +
      'size its sizing offers; omit `size` for the part as it is. The options chosen on the assembly pass to every ' +
      'part offering the same option group. A product that is not an assembly is a 400. A retired part is a 409 ' +
      '`product_retired` with the `path` of the field.',
    body: assemblyPartsSchema,
    response: productResponseSchema,
    errors: [400, 404, { status: 409, schema: retiredResponseSchema }],
  })
  @RequirePermission('catalog.write')
  @Put('products/:id/parts')
  setParts(
    @CurrentTenant() tenantId: string,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(assemblyPartsSchema)) body: z.infer<typeof assemblyPartsSchema>,
  ): Promise<ProductResponse> {
    return this.products.setParts(tenantId, id, body);
  }

  @ApiDoc({
    summary: "Pin a measured design file version as a ready-made product's own file.",
    description:
      'A product that is not ready-made is a 409 `product_not_ready_made`; a file that is not a design, a 409 ' +
      '`file_not_design`; a version not measured yet, a 409 `file_not_measured` with its `file_status`; a version ' +
      "lacking a measure the product's category requires, a 409 `file_measure_missing` with the missing `measures` " +
      "and that `category`. A customer's own file on a product that isn't that customer's is a 409 " +
      '`file_other_customer`. A later upload never changes the product until it is pinned again.',
    body: designFileSchema,
    response: productResponseSchema,
    errors: [
      400,
      404,
      { status: 409, schema: fileNotMeasuredResponseSchema },
      { status: 409, schema: fileMeasureMissingResponseSchema },
    ],
  })
  @RequirePermission('catalog.write')
  @Put('products/:id/design-file')
  setDesignFile(
    @CurrentTenant() tenantId: string,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(designFileSchema)) body: z.infer<typeof designFileSchema>,
  ): Promise<ProductResponse> {
    return this.products.setDesignFile(tenantId, id, body);
  }
}
