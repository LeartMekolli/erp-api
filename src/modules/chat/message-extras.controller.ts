import { Controller, Delete, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { pageSchema, paginationQuerySchema } from '../../common/pagination/page';
import type { Page, PaginationQuery } from '../../common/pagination/page';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { ApiDoc } from '../../docs/api-doc';
import { CurrentUser } from '../identity/auth-context';
import type { TenantAuth } from '../identity/auth-context';
import { Authenticated } from '../identity/route-markers';
import { chatMessageSchema, conversationReadOnlyResponseSchema } from './chat-response';
import type { ChatMessageView } from './chat-response';
import { MessageExtrasService, emojiSchema, reactionPeopleSchema } from './message-extras.service';
import type { ReactionPeople } from './message-extras.service';
import { MessagesService } from './messages.service';

const idParam = new ZodValidationPipe(z.uuid());
const emojiParam = new ZodValidationPipe(emojiSchema);
const readOnly = { status: 409, schema: conversationReadOnlyResponseSchema };

/** Reactions, pins and saved messages. Every route is for whoever is signed in; `ChatAccess` decides what they may read and write. */
@Controller('chat')
export class MessageExtrasController {
  constructor(
    private readonly extras: MessageExtrasService,
    private readonly messages: MessagesService,
  ) {}

  @ApiDoc({
    summary: 'React to a message with an emoji.',
    description:
      'The path holds the emoji, URL-encoded: one grapheme (a flag or a family counts as one) of at most 16 bytes, anything else ' +
      'is a 400. The same person and emoji twice is one reaction, and the repeat sends nothing. Everyone who reads the conversation ' +
      'gets `reaction.changed` with every group and all its `user_ids`. Reacting is a write: a conversation the caller may read but ' +
      'not write is a 409 `conversation_read_only`. A deleted message is a 404.',
    errors: [400, 404, readOnly],
  })
  @Authenticated()
  @Put('messages/:id/reactions/:emoji')
  @HttpCode(204)
  async react(@CurrentUser() auth: TenantAuth, @Param('id', idParam) id: string, @Param('emoji', emojiParam) emoji: string): Promise<void> {
    await this.extras.react(await this.messages.viewerOf(auth), id, emoji);
  }

  @ApiDoc({
    summary: 'Take back the own reaction with an emoji.',
    description: 'A no-op when the caller has no such reaction. Sends `reaction.changed` when one was removed. Like reacting, it is a write.',
    errors: [400, 404, readOnly],
  })
  @Authenticated()
  @Delete('messages/:id/reactions/:emoji')
  @HttpCode(204)
  async unreact(@CurrentUser() auth: TenantAuth, @Param('id', idParam) id: string, @Param('emoji', emojiParam) emoji: string): Promise<void> {
    await this.extras.unreact(await this.messages.viewerOf(auth), id, emoji);
  }

  @ApiDoc({
    summary: 'Who reacted to a message, by emoji.',
    description:
      'Every reacting person, where the message itself lists at most 10 `user_ids` per emoji. Emoji come in the order they first appeared.',
    response: z.array(reactionPeopleSchema),
    errors: [400, 404],
  })
  @Authenticated()
  @Get('messages/:id/reactions')
  async reactors(@CurrentUser() auth: TenantAuth, @Param('id', idParam) id: string): Promise<ReactionPeople[]> {
    return this.extras.reactors(await this.messages.viewerOf(auth), id);
  }

  @ApiDoc({
    summary: 'Pin a message to its conversation.',
    description:
      'For people who may write in the conversation: a read-only one is a 409 `conversation_read_only`. A conversation holds at ' +
      'most 50 pins, and the 51st is a 409 `pin_limit`. Pinning a pinned message is a no-op. Everyone who reads the conversation ' +
      'gets `pin.changed`. A deleted message is a 404.',
    errors: [400, 404, 409],
  })
  @Authenticated()
  @Post('messages/:id/pin')
  @HttpCode(204)
  async pin(@CurrentUser() auth: TenantAuth, @Param('id', idParam) id: string): Promise<void> {
    await this.extras.pin(await this.messages.viewerOf(auth), id);
  }

  @ApiDoc({
    summary: 'Unpin a message.',
    description: 'For people who may write in the conversation. A no-op when the message is not pinned. Sends `pin.changed` when it was.',
    errors: [400, 404, 409],
  })
  @Authenticated()
  @Delete('messages/:id/pin')
  @HttpCode(204)
  async unpin(@CurrentUser() auth: TenantAuth, @Param('id', idParam) id: string): Promise<void> {
    await this.extras.unpin(await this.messages.viewerOf(auth), id);
  }

  @ApiDoc({
    summary: "A conversation's pinned messages, newest pin first.",
    description: 'Someone who left a group sees only pins of messages from before they left. A conversation the caller may not read is a 404.',
    query: paginationQuerySchema,
    response: pageSchema(chatMessageSchema),
    errors: [400, 404],
  })
  @Authenticated()
  @Get('conversations/:id/pins')
  async pins(
    @CurrentUser() auth: TenantAuth,
    @Param('id', idParam) id: string,
    @Query(new ZodValidationPipe(paginationQuerySchema)) query: PaginationQuery,
  ): Promise<Page<ChatMessageView>> {
    return this.extras.pins(await this.messages.viewerOf(auth), id, query);
  }

  @ApiDoc({
    summary: 'Save a message for later.',
    description: 'Private to the caller, and a read is enough. Saving a saved message is a no-op. A deleted message is a 404.',
    errors: [400, 404],
  })
  @Authenticated()
  @Put('messages/:id/save')
  @HttpCode(204)
  async save(@CurrentUser() auth: TenantAuth, @Param('id', idParam) id: string): Promise<void> {
    await this.extras.save(await this.messages.viewerOf(auth), id);
  }

  @ApiDoc({
    summary: 'Remove a message from the saved ones.',
    description: 'A no-op when it is not saved.',
    errors: [400, 404],
  })
  @Authenticated()
  @Delete('messages/:id/save')
  @HttpCode(204)
  async unsave(@CurrentUser() auth: TenantAuth, @Param('id', idParam) id: string): Promise<void> {
    await this.extras.unsave(await this.messages.viewerOf(auth), id);
  }

  @ApiDoc({
    summary: "The caller's saved messages, newest save first.",
    description:
      'Only messages the caller can still read: one from a conversation they lost access to, from after they left a group, or one ' +
      'that was deleted is not listed (it comes back if access does).',
    query: paginationQuerySchema,
    response: pageSchema(chatMessageSchema),
    errors: [400],
  })
  @Authenticated()
  @Get('saved')
  async saved(
    @CurrentUser() auth: TenantAuth,
    @Query(new ZodValidationPipe(paginationQuerySchema)) query: PaginationQuery,
  ): Promise<Page<ChatMessageView>> {
    return this.extras.saved(await this.messages.viewerOf(auth), query);
  }
}
