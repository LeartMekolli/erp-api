import { ForbiddenException, HttpException, Injectable, Logger, OnModuleDestroy, OnModuleInit, UnauthorizedException } from '@nestjs/common';
import type { OnGatewayConnection, OnGatewayDisconnect } from '@nestjs/websockets';
import { WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import type Redis from 'ioredis';
import type { DefaultEventsMap, Namespace, Socket } from 'socket.io';
import { z } from 'zod';
import { RateLimiter } from '../../common/rate-limit/rate-limiter';
import { ConfigService } from '../../config/config.service';
import { PrismaService } from '../../database/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { AccessTokenService } from '../identity/access-token.service';
import { TokenAuthenticator } from '../identity/token-authenticator';
import { ChatAccess } from './chat-access';
import { chatAckSchema, chatReadySchema, chatRefusalSchema } from './chat-events';
import type { ChatAck, ChatReady, ChatRefusal } from './chat-events';
import { CHAT_EVENTS_CHANNEL, ChatPublisher, chatEnvelopeSchema } from './chat-publisher.service';
import { ChatViewers } from './chat-viewers';
import { PresenceService } from './presence.service';

/** What the gateway remembers about a connected socket. `jti` and `expiresAt` change on `auth.refresh`. */
interface SocketIdentity {
  tenantId: string;
  userId: string;
  jti: string;
  expiresAt: Date;
}

/** `socket.data`: empty until the token is checked; `online` once the person is counted as present. */
interface SocketState extends Partial<SocketIdentity> {
  online?: boolean;
}

type ChatSocket = Socket<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, SocketState>;

export const TYPING_EXPIRES_MS = 6000;
const TYPING_THROTTLE_SECONDS = 3;

const refreshBody = z.object({ token: z.string().min(1) });
const typingBody = z.object({ conversation_id: z.uuid() });

/** The room every socket of one person joins. */
export const userRoom = (userId: string) => `user:${userId}`;

/**
 * The live channel of chat, namespace `/chat`. A socket proves who it is with an access token in
 * `handshake.auth.token`, joins its person's room, and receives every event published for that person.
 *
 * Client events are registered here, not with `@SubscribeMessage`: Nest's global guards and interceptors (the
 * HTTP auth guard, idempotency) are written for requests and would refuse every socket message. The socket
 * has already authenticated, and `ChatAccess` decides what it may do.
 *
 * A client waits for the `ready` event before it sends anything: messages sent before it are dropped.
 */
@Injectable()
@WebSocketGateway({ namespace: '/chat' })
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect, OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ChatGateway.name);
  private subscriber: Redis | undefined;
  private timer: NodeJS.Timeout | undefined;
  private rechecking = false;
  /** Set while the app shuts down: from then on the database may be gone, so a disconnect writes nothing. */
  private closing = false;
  /** Disconnects still recording last-seen, awaited on shutdown before the database closes. */
  private readonly leaving = new Set<Promise<void>>();

  @WebSocketServer()
  private server!: Namespace;

  constructor(
    private readonly authenticator: TokenAuthenticator,
    private readonly tokens: AccessTokenService,
    private readonly redis: RedisService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly access: ChatAccess,
    private readonly viewers: ChatViewers,
    private readonly publisher: ChatPublisher,
    private readonly presence: PresenceService,
    private readonly limiter: RateLimiter,
  ) {}

  async onModuleInit(): Promise<void> {
    // A connection in subscriber mode can run no other command, so the gateway has one of its own.
    const subscriber = this.redis.client.duplicate();
    subscriber.on('error', () => undefined);
    subscriber.on('message', (_channel: string, message: string) => this.deliver(message));
    await subscriber.subscribe(CHAT_EVENTS_CHANNEL);
    this.subscriber = subscriber;

    this.timer = setInterval(() => void this.recheck(), this.config.get('CHAT_RECHECK_SECONDS') * 1000);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    // Nest destroys this module before the database and Redis modules, so pending writes can still finish.
    this.closing = true;
    if (this.timer) clearInterval(this.timer);
    await Promise.allSettled(this.leaving);
    const subscriber = this.subscriber;
    if (!subscriber) return;
    try {
      await subscriber.quit();
    } catch {
      subscriber.disconnect();
    }
  }

  async handleConnection(socket: ChatSocket): Promise<void> {
    const token: unknown = (socket.handshake.auth as Record<string, unknown> | undefined)?.token;
    try {
      if (typeof token !== 'string' || token === '') throw new UnauthorizedException();
      const auth = await this.authenticator.authenticate(token);
      // A platform admin has no workspace, so no chat.
      if (auth.scope !== 'tenant') throw new ForbiddenException();

      socket.data = { tenantId: auth.tenantId, userId: auth.userId, jti: auth.jti, expiresAt: auth.expiresAt };
    } catch (error) {
      // A bad, denied or expired token, or an inactive person, is the client's to fix; anything else (Redis or the
      // database down) is ours, and the client should try again later.
      const code = refusalFor(error);
      if (code === 'unavailable') this.logger.error(`Could not check a chat socket's token: ${describe(error)}`);
      this.refuse(socket, code);
      return;
    }
    // The client may have left while the token was checked.
    if (socket.disconnected) return;

    const { tenantId, userId } = socket.data as SocketIdentity;
    await socket.join(userRoom(userId));
    this.bindClientEvents(socket);
    const first = await this.presence.online(tenantId, userId).catch(() => false);
    socket.data.online = true;
    // Gone while it was counted: the disconnect handler ran before `online` was set, so undo it here.
    if (socket.disconnected) {
      await this.handleDisconnect(socket);
      return;
    }
    const ready: ChatReady = chatReadySchema.parse({ user_id: userId });
    socket.emit('ready', ready);
    if (first) void this.announce(tenantId, userId, true, null);
  }

  async handleDisconnect(socket: ChatSocket): Promise<void> {
    if (this.closing || !socket.data.online || !socket.data.tenantId || !socket.data.userId) return;
    const { tenantId, userId } = socket.data as SocketIdentity;
    socket.data.online = false;
    const work = this.recordLeft(tenantId, userId);
    this.leaving.add(work);
    try {
      await work;
    } finally {
      this.leaving.delete(work);
    }
  }

  private async recordLeft(tenantId: string, userId: string): Promise<void> {
    try {
      const lastSeen = await this.presence.offline(tenantId, userId);
      if (lastSeen) await this.presence.announce(tenantId, userId, false, lastSeen);
    } catch (error) {
      this.logger.warn(`Could not record that a person left the chat: ${describe(error)}`);
    }
  }

  private refuse(socket: ChatSocket, code: ChatRefusal['code']): void {
    const refusal: ChatRefusal = chatRefusalSchema.parse({ code });
    socket.emit('error', refusal);
    socket.disconnect(true);
  }

  private bindClientEvents(socket: ChatSocket): void {
    socket.on('auth.refresh', (body: unknown, ack?: unknown) => void this.refreshToken(socket, body, ack));
    socket.on('typing', (body: unknown, ack?: unknown) => void this.typing(socket, body, ack));
    socket.on('presence.ping', (_body?: unknown, ack?: unknown) => {
      const { tenantId, userId } = socket.data as SocketIdentity;
      this.presence.refresh(tenantId, userId).then(
        () => reply(ack, { ok: true }),
        (error: unknown) => {
          this.logger.error(`A presence ping failed: ${describe(error)}`);
          reply(ack, { ok: false, code: 'unavailable' });
        },
      );
    });
  }

  /** A client swaps in a fresh token before the old one expires. It must be the same person in the same workspace. */
  private async refreshToken(socket: ChatSocket, body: unknown, ack: unknown): Promise<void> {
    const parsed = refreshBody.safeParse(body);
    if (!parsed.success) return reply(ack, { ok: false, code: 'invalid' });
    try {
      const auth = await this.authenticator.authenticate(parsed.data.token);
      const identity = socket.data as SocketIdentity;
      if (auth.scope !== 'tenant' || auth.tenantId !== identity.tenantId || auth.userId !== identity.userId) {
        return reply(ack, { ok: false, code: 'forbidden' });
      }
      socket.data.jti = auth.jti;
      socket.data.expiresAt = auth.expiresAt;
      reply(ack, { ok: true });
    } catch (error) {
      const code = refusalFor(error);
      if (code === 'unavailable') this.logger.error(`Could not check a refreshed chat token: ${describe(error)}`);
      reply(ack, { ok: false, code: code === 'forbidden' ? 'forbidden' : code === 'unavailable' ? 'unavailable' : 'unauthorized' });
    }
  }

  /**
   * Tells the other readers of a conversation that this person is typing. A conversation the person cannot
   * write to gets nothing, and at most one event goes out per person and conversation every 3 seconds.
   */
  private async typing(socket: ChatSocket, body: unknown, ack: unknown): Promise<void> {
    const parsed = typingBody.safeParse(body);
    if (!parsed.success) return reply(ack, { ok: false, code: 'invalid' });
    const { tenantId, userId } = socket.data as SocketIdentity;
    const conversationId = parsed.data.conversation_id;
    try {
      // The throttle comes first, so a burst of typing events costs no database work.
      if (!(await this.limiter.hit('chat.typing', `${userId}:${conversationId}`, 1, TYPING_THROTTLE_SECONDS))) {
        return reply(ack, { ok: true });
      }
      const name = await this.prisma.inTenant(tenantId, async (tx) => {
        const viewer = await this.viewers.forConversation(tx, tenantId, userId, conversationId);
        if (!viewer) return null;
        await this.access.requireWritable(tx, viewer, conversationId);
        return (await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { name: true } })).name;
      });
      if (name === null) return reply(ack, { ok: false, code: 'forbidden' });
      await this.publisher.toReaders(
        tenantId,
        conversationId,
        () => ({
          type: 'typing',
          conversation_id: conversationId,
          data: { user_id: userId, name, expires_in_ms: TYPING_EXPIRES_MS },
        }),
        { except: userId },
      );
      reply(ack, { ok: true });
    } catch (error) {
      if (error instanceof HttpException) {
        // A conversation the person cannot read or write looks the same as one that does not exist.
        reply(ack, { ok: false, code: 'forbidden' });
      } else {
        this.logger.error(`A typing event failed: ${describe(error)}`);
        reply(ack, { ok: false, code: 'unavailable' });
      }
    }
  }

  /** One message from the Redis channel: hand the event to every socket of each person it is for. */
  private deliver(message: string): void {
    // An app started without an HTTP server (a script, a test module) has no socket server, so no one to deliver to.
    if (!this.server) return;
    let envelope: z.infer<typeof chatEnvelopeSchema>;
    try {
      envelope = chatEnvelopeSchema.parse(JSON.parse(message));
    } catch (error) {
      this.logger.warn(`Dropped a chat event that does not match its schema: ${describe(error)}`);
      return;
    }
    for (const userId of envelope.user_ids) {
      this.server.to(userRoom(userId)).emit('event', envelope.event);
    }
  }

  /** Presence is told in the background: a failure must not hold up the connection. */
  private async announce(tenantId: string, userId: string, online: boolean, lastSeen: Date | null): Promise<void> {
    try {
      await this.presence.announce(tenantId, userId, online, lastSeen);
    } catch (error) {
      this.logger.warn(`Could not announce presence: ${describe(error)}`);
    }
  }

  /** Every `CHAT_RECHECK_SECONDS`: drops each socket whose token ran out, was revoked, or whose person is no longer active. */
  private async recheck(): Promise<void> {
    if (this.rechecking) return;
    this.rechecking = true;
    try {
      // The person and their workspace are judged as the HTTP guard does (`TokenAuthenticator`): 401 for an inactive
      // person, 403 for a suspended workspace.
      const standing = new Map<string, Promise<'active' | 'inactive' | 'suspended'>>();
      const standingOf = (tenantId: string, userId: string) => {
        const key = `${tenantId}:${userId}`;
        let found = standing.get(key);
        if (!found) {
          found = this.prisma
            .inTenant(tenantId, (tx) => tx.user.findUnique({ where: { id: userId }, select: { status: true, tenant: { select: { status: true } } } }))
            .then((user) => (!user || user.status !== 'active' ? 'inactive' : user.tenant.status !== 'active' ? 'suspended' : 'active'));
          standing.set(key, found);
        }
        return found;
      };

      for (const socket of this.server.sockets.values() as Iterable<ChatSocket>) {
        const identity = socket.data as Partial<SocketIdentity>;
        if (!identity.tenantId || !identity.userId || !identity.jti || !identity.expiresAt) continue;
        try {
          if (identity.expiresAt.getTime() <= Date.now()) {
            this.refuse(socket, 'token_expired');
          } else if (await this.tokens.isDenied(identity.jti)) {
            this.refuse(socket, 'revoked');
          } else {
            const state = await standingOf(identity.tenantId, identity.userId);
            if (state === 'inactive') this.refuse(socket, 'revoked');
            else if (state === 'suspended') this.refuse(socket, 'forbidden');
          }
        } catch (error) {
          // Redis or the database is down: keep the socket and look again next time.
          this.logger.warn(`Could not re-check a chat socket: ${describe(error)}`);
        }
      }
    } finally {
      this.rechecking = false;
    }
  }
}

/** Answers a client that asked for an acknowledgement; a client that did not gets nothing. The body is checked against `chatAckSchema`. */
function reply(ack: unknown, body: ChatAck): void {
  if (typeof ack === 'function') (ack as (body: ChatAck) => void)(chatAckSchema.parse(body));
}

/** The 401 and 403 of the authenticator are the client's; any other error is a failure of the server. */
function refusalFor(error: unknown): 'unauthorized' | 'forbidden' | 'unavailable' {
  if (error instanceof ForbiddenException) return 'forbidden';
  if (error instanceof UnauthorizedException) return 'unauthorized';
  return 'unavailable';
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
