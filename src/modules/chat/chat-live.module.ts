import { Module } from '@nestjs/common';
import { RateLimitModule } from '../../common/rate-limit/rate-limiter';
import { IdentityModule } from '../identity/identity.module';
import { ChatGateway } from './chat.gateway';
import { ChatModule } from './chat.module';
import { ConversationsController, OrderConversationsController } from './conversations.controller';
import { MessagesController } from './messages.controller';
import { ReadStateController } from './read-state.controller';

/** The chat socket and routes. Only the API process imports it: a worker has no HTTP server for them to attach to. */
@Module({
  imports: [ChatModule, IdentityModule, RateLimitModule],
  controllers: [ConversationsController, OrderConversationsController, MessagesController, ReadStateController],
  providers: [ChatGateway],
})
export class ChatLiveModule {}
