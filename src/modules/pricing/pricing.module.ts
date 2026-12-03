import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { CatalogModule } from '../catalog/catalog.module';
import { AdjustmentsController } from './adjustments.controller';
import { AdjustmentsService } from './adjustments.service';
import { QuotesController } from './quotes.controller';
import { QuotesService } from './quotes.service';
import { StepPricesController } from './step-prices.controller';
import { StepPricesService } from './step-prices.service';
import { StepTypesController } from './step-types.controller';
import { PricingProfileService, StepTypesService } from './step-types.service';

/** Step types, step prices, adjustments and quotes: what a configuration costs (Pricing spec). */
@Module({
  imports: [AuditModule, CatalogModule],
  controllers: [StepTypesController, StepPricesController, AdjustmentsController, QuotesController],
  providers: [StepTypesService, PricingProfileService, StepPricesService, AdjustmentsService, QuotesService],
  exports: [AdjustmentsService, QuotesService, StepPricesService],
})
export class PricingModule {}
