import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { pageSchema } from '../../common/pagination/page';
import type { Page } from '../../common/pagination/page';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { ApiDoc } from '../../docs/api-doc';
import { CurrentUser } from '../identity/auth-context';
import type { TenantAuth } from '../identity/auth-context';
import { Authenticated } from '../identity/route-markers';
import { chatPersonSchema, mentionItemSchema, threadItemSchema, unreadTotalsSchema } from './chat-response';
import type { ChatPerson, MentionItem, ThreadItem, UnreadTotals } from './chat-response';
import { MessagesService } from './messages.service';
import { ReadActionsService, readPointerSchema, unreadFilterQuerySchema } from './read-state.service';
import type { ReadPointer, UnreadFilterQuery } from './read-state.service';

const idParam = new ZodValidationPipe(z.uuid());

/** Read pointers, unread totals, who has seen a message, and the threads and mentions that are the caller's. */
@Controller('chat')
export class ReadStateController {
  constructor(
    private readonly reads: ReadActionsService,
    private readonly messages: MessagesService,
  ) {}

  @ApiDoc({
    summary: 'Mark a conversation read up to a message.',
    description:
      'Moves the caller\'s read pointer forward to `message_id`, a main-timeline message of the conversation (a thread reply or a ' +
      'message of another conversation is a 404). The same or an older message is a no-op that sends nothing. Everyone who reads ' +
      'the conversation gets `read.updated`, and the caller gets `unread.changed`.',
    body: readPointerSchema,
    errors: [400, 404],
  })
  @Authenticated()
  @Post('conversations/:id/read')
  @HttpCode(204)
  async read(
    @CurrentUser() auth: TenantAuth,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(readPointerSchema)) body: ReadPointer,
  ): Promise<void> {
    await this.reads.markRead(await this.messages.viewerOf(auth), id, body);
  }

  @ApiDoc({
    summary: 'Mark a conversation unread from a message.',
    description:
      'Puts the caller\'s read pointer on the main-timeline message just before `message_id` (or on nothing when it is the first), so ' +
      'that message and everything after it counts as unread again. The caller gets `unread.changed`, and the readers get ' +
      '`read.updated` when the pointer lands on a message.',
    body: readPointerSchema,
    errors: [400, 404],
  })
  @Authenticated()
  @Post('conversations/:id/unread')
  @HttpCode(204)
  async unread(
    @CurrentUser() auth: TenantAuth,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(readPointerSchema)) body: ReadPointer,
  ): Promise<void> {
    await this.reads.markUnread(await this.messages.viewerOf(auth), id, body);
  }

  @ApiDoc({
    summary: 'Mark a thread read up to a reply.',
    description:
      "Moves the caller's pointer in the thread forward to `message_id`, a reply of this thread. The same or an older reply is a " +
      'no-op. Reading does not make the caller follow the thread. Only the caller gets `unread.changed`.',
    body: readPointerSchema,
    errors: [400, 404],
  })
  @Authenticated()
  @Post('messages/:id/thread/read')
  @HttpCode(204)
  async threadRead(
    @CurrentUser() auth: TenantAuth,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(readPointerSchema)) body: ReadPointer,
  ): Promise<void> {
    await this.reads.markThreadRead(await this.messages.viewerOf(auth), id, body);
  }

  @ApiDoc({
    summary: 'Who has seen a message.',
    description:
      "The people who read this conversation (this thread, for a reply) and whose pointer is at or past the message, the author " +
      'left out, by name. A deleted message has none. A message the caller cannot read is a 404.',
    response: z.array(chatPersonSchema),
    errors: [400, 404],
  })
  @Authenticated()
  @Get('messages/:id/seen-by')
  async seenBy(@CurrentUser() auth: TenantAuth, @Param('id', idParam) id: string): Promise<ChatPerson[]> {
    return this.reads.seenBy(await this.messages.viewerOf(auth), id);
  }

  @ApiDoc({
    summary: "The caller's unread totals.",
    description:
      'Over the conversations the caller lists. `conversations` and `messages` count the unread main-timeline messages of others, ' +
      'and `threads` the unread replies in followed threads, skipping muted and archived conversations. `mentions` counts unread ' +
      "mentions (direct or `@everyone`) in main timelines and threads, muted conversations included. `unanswered` is the inbox of " +
      'customer and partner rooms waiting for staff (0 without `chat.inbox`) and `waiting` the ones the caller follows (staff only). ' +
      'The same numbers arrive as `unread.changed`.',
    response: unreadTotalsSchema,
    errors: [400],
  })
  @Authenticated()
  @Get('unread')
  async totals(@CurrentUser() auth: TenantAuth): Promise<UnreadTotals> {
    return this.reads.totals(await this.messages.viewerOf(auth));
  }

  @ApiDoc({
    summary: 'The threads the caller follows, the newest reply first.',
    description:
      'A thread is followed by whoever started it, wrote in it or was mentioned in it, in the conversations the caller lists. Each ' +
      'item has the root, its conversation, the two latest replies (oldest first) and the caller\'s unread replies. ' +
      '`unread=true` keeps the threads with unread replies.',
    query: unreadFilterQuerySchema,
    response: pageSchema(threadItemSchema),
    errors: [400],
  })
  @Authenticated()
  @Get('threads')
  async threads(
    @CurrentUser() auth: TenantAuth,
    @Query(new ZodValidationPipe(unreadFilterQuerySchema)) query: UnreadFilterQuery,
  ): Promise<Page<ThreadItem>> {
    return this.reads.threads(await this.messages.viewerOf(auth), query);
  }

  @ApiDoc({
    summary: 'The messages that mention the caller, newest first.',
    description:
      'Messages that name the caller or `@everyone` in the conversations the caller lists, thread replies included. `unread` is ' +
      "whether the message is after the caller's pointer for its timeline (the conversation, or its thread); `unread=true` keeps those.",
    query: unreadFilterQuerySchema,
    response: pageSchema(mentionItemSchema),
    errors: [400],
  })
  @Authenticated()
  @Get('mentions')
  async mentions(
    @CurrentUser() auth: TenantAuth,
    @Query(new ZodValidationPipe(unreadFilterQuerySchema)) query: UnreadFilterQuery,
  ): Promise<Page<MentionItem>> {
    return this.reads.mentions(await this.messages.viewerOf(auth), query);
  }
}
