import { Module } from '@nestjs/common';
import { RateLimitModule } from '../../common/rate-limit/rate-limiter';
import { IdentityModule } from '../identity/identity.module';
import { ChatGateway } from './chat.gateway';
import { ChatModule } from './chat.module';
import { ConversationsController, OrderConversationsController } from './conversations.controller';
import { MessageExtrasController } from './message-extras.controller';
import { MessagesController } from './messages.controller';
import { PartnerChatController, PartnerJobConversationController } from './partner-chat.controller';
import { PortalChatController } from './portal-chat.controller';
import { ReadStateController } from './read-state.controller';

/** The chat socket and routes. Only the API process imports it: a worker has no HTTP server for them to attach to. */
@Module({
  imports: [ChatModule, IdentityModule, RateLimitModule],
  controllers: [
    ConversationsController,
    OrderConversationsController,
    MessagesController,
    MessageExtrasController,
    ReadStateController,
    PartnerChatController,
    PartnerJobConversationController,
    PortalChatController,
  ],
  providers: [ChatGateway],
})
export class ChatLiveModule {}
