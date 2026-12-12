import { Module } from '@nestjs/common';
import { ChatAccess } from './chat-access';
import { ChatPublisher } from './chat-publisher.service';
import { ChatViewers } from './chat-viewers';
import { PresenceService } from './presence.service';

/**
 * Chat: conversations between staff, partner people and customer people, who may read and write each, and the
 * publisher that sends their events to Redis. The socket itself is `ChatLiveModule`, which only the API runs.
 */
@Module({
  providers: [ChatAccess, ChatViewers, ChatPublisher, PresenceService],
  exports: [ChatAccess, ChatViewers, ChatPublisher, PresenceService],
})
export class ChatModule {}
