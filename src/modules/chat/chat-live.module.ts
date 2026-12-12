import { Module } from '@nestjs/common';
import { RateLimitModule } from '../../common/rate-limit/rate-limiter';
import { IdentityModule } from '../identity/identity.module';
import { ChatGateway } from './chat.gateway';
import { ChatModule } from './chat.module';

/** The chat socket. Only the API process imports it: a worker has no HTTP server for Socket.IO to attach to. */
@Module({
  imports: [ChatModule, IdentityModule, RateLimitModule],
  providers: [ChatGateway],
})
export class ChatLiveModule {}
