import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { GoogleModule } from '../auth/google.module';
import { ChatModule } from '../chat/chat.module';
import { FilesModule } from '../files/files.module';
import { IdentityNotifierModule } from '../identity/identity-notifier';
import { NotificationsModule } from '../notifications/notifications.module';
import { OrdersModule } from '../orders/orders.module';
import { PricingModule } from '../pricing/pricing.module';
import { SettingsModule } from '../settings/settings.module';
import { WorkflowModule } from '../workflow/workflow.module';
import { CapacitySnapshotHandler } from './capacity-snapshot.handler';
import { EligibilityService } from './eligibility.service';
import { JobCommentsController } from './job-comments.controller';
import { JobMovesController } from './job-moves.controller';
import { JobMovesService } from './job-moves.service';
import { JobsController, PortalJobsController } from './jobs.controller';
import { JobsService } from './jobs.service';
import { OfferExpiryHandler } from './offer-expiry.handler';
import { PartnerJobsController } from './partner-jobs.controller';
import { PartnerJobsService } from './partner-jobs.service';
import { PartnerFilesController } from './partner-files.controller';
import { PartnerInvitationsService } from './partner-invitations.service';
import { PartnerMembersService } from './partner-members.service';
import { PartnerSummaryService } from './partner-summary.service';
import { PartnerPortalController } from './partner-portal.controller';
import { PartnerPricesController, PortalPricesController } from './partner-prices.controller';
import { PartnerPricesService } from './partner-prices.service';
import { PartnerQuotesService } from './partner-quotes.service';
import { PartnersController } from './partners.controller';
import { PartnersService } from './partners.service';
import { PartnerScoreController, PortalRatingsController, RatingsController } from './ratings.controller';
import { RatingsService } from './ratings.service';
import { ReworkNoticeHandler } from './rework-notice.handler';
import { ReworkNoticeService } from './rework-notice.service';
import { ScoreService } from './score.service';
import { PortalSetupController, SetupController } from './setup.controller';
import { SetupService } from './setup.service';
import { StaffPartnerQuotesController } from './staff-partner-quotes.controller';

/** Partner workshops, their people, setup and jobs (Partners spec). */
@Module({
  imports: [
    AuditModule,
    IdentityNotifierModule,
    GoogleModule,
    NotificationsModule,
    PricingModule,
    SettingsModule,
    FilesModule,
    OrdersModule,
    WorkflowModule,
    // Hand-overs tell the partner's people live (chat imports nothing from Partners, so there is no cycle).
    ChatModule,
  ],
  controllers: [
    // First: its fixed `/partners/eligible` must be matched before `/partners/:id`.
    JobsController,
    PartnersController,
    PartnerPortalController,
    PartnerFilesController,
    SetupController,
    PortalSetupController,
    PartnerPricesController,
    PortalPricesController,
    PortalJobsController,
    PartnerJobsController,
    JobCommentsController,
    JobMovesController,
    RatingsController,
    PortalRatingsController,
    PartnerScoreController,
    StaffPartnerQuotesController,
  ],
  providers: [
    PartnersService,
    PartnerInvitationsService,
    PartnerMembersService,
    SetupService,
    PartnerPricesService,
    EligibilityService,
    JobsService,
    OfferExpiryHandler,
    PartnerJobsService,
    PartnerSummaryService,
    JobMovesService,
    PartnerQuotesService,
    ScoreService,
    RatingsService,
    CapacitySnapshotHandler,
    ReworkNoticeService,
    ReworkNoticeHandler,
  ],
  exports: [PartnersService, PartnerInvitationsService, SetupService, EligibilityService, JobsService, PartnerQuotesService],
})
export class PartnersModule {}
