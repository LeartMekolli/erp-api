import { Module } from '@nestjs/common';
import { RateLimitModule } from '../../common/rate-limit/rate-limiter';
import { FilesModule } from '../files/files.module';
import { ChatAccess } from './chat-access';
import { ChatNotifier } from './chat-notifier';
import { ChatPublisher } from './chat-publisher.service';
import { ChatUnreadEvents } from './chat-unread-events';
import { ChatViewers } from './chat-viewers';
import { ConversationsService } from './conversations.service';
import { MessagesService } from './messages.service';
import { PresenceService } from './presence.service';
import { ReadStateService } from './read-state.counts';
import { ReadActionsService } from './read-state.service';

/**
 * Chat: conversations between staff, partner people and customer people, who may read and write each, the messages
 * in them, and the publisher that sends their events to Redis. The routes and the socket are `ChatLiveModule`, which
 * only the API runs.
 */
@Module({
  imports: [FilesModule, RateLimitModule],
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
    ReadActionsService,
  ],
  exports: [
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
