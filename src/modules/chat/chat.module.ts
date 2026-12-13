import { Module } from '@nestjs/common';
import { RateLimitModule } from '../../common/rate-limit/rate-limiter';
import { FilesModule } from '../files/files.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { ChatAccess } from './chat-access';
import { ChatNotifier } from './chat-notifier';
import { ChatPublisher } from './chat-publisher.service';
import { ChatSearchService } from './chat-search.service';
import { ChatUnreadEvents } from './chat-unread-events';
import { ChatViewers } from './chat-viewers';
import { ConversationsService } from './conversations.service';
import { MessageExtrasService } from './message-extras.service';
import { MessagesService } from './messages.service';
import { OrderAccessEvents } from './order-access-events';
import { PresenceService } from './presence.service';
import { ReadStateService } from './read-state.counts';
import { ReadActionsService } from './read-state.service';
import { UnreadEmailHandler } from './unread-email.handler';

/**
 * Chat: conversations between staff, partner people and customer people, who may read and write each, the messages
 * in them, and the publisher that sends their events to Redis. The routes and the socket are `ChatLiveModule`, which
 * only the API runs.
 */
@Module({
  imports: [FilesModule, NotificationsModule, RateLimitModule],
  providers: [
    ChatAccess,
    ChatViewers,
    ChatPublisher,
    PresenceService,
    ReadStateService,
    ConversationsService,
    ChatNotifier,
    ChatUnreadEvents,
    MessagesService,
    MessageExtrasService,
    ChatSearchService,
    ReadActionsService,
    UnreadEmailHandler,
    OrderAccessEvents,
  ],
  exports: [
    OrderAccessEvents,
    MessageExtrasService,
    ChatSearchService,
    ChatAccess,
    ChatViewers,
    ChatPublisher,
    PresenceService,
    ReadStateService,
    ConversationsService,
    MessagesService,
    ChatNotifier,
    ChatUnreadEvents,
    ReadActionsService,
  ],
})
export class ChatModule {}
