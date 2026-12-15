import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { pageSchema, paginationQuerySchema } from '../../common/pagination/page';
import type { Page, PaginationQuery } from '../../common/pagination/page';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { ApiDoc } from '../../docs/api-doc';
import { downloadUrlResponseSchema } from '../files/file-response';
import { CurrentCustomer } from '../identity/auth-context';
import type { CustomerAuth } from '../identity/auth-context';
import { CustomerAccess } from '../identity/route-markers';
import { ChatSearchService, searchQuerySchema } from './chat-search.service';
import type { SearchQuery } from './chat-search.service';
import { viewerFromCustomer } from './chat-viewer';
import {
  chatMessageSchema,
  chatPersonSchema,
  conversationReadOnlyResponseSchema,
  conversationSchema,
  historyPageSchema,
  mentionItemSchema,
  searchPageSchema,
  threadItemSchema,
  unreadTotalsSchema,
} from './chat-response';
import type {
  ChatConversationView,
  ChatMessageView,
  ChatPerson,
  ChatSearchPage,
  HistoryPage,
  MentionItem,
  ThreadItem,
  UnreadTotals,
} from './chat-response';
import { ConversationsService, conversationListQuerySchema, muteSchema } from './conversations.service';
import type { Mute } from './conversations.service';
import { MessageExtrasService, emojiSchema, reactionPeopleSchema } from './message-extras.service';
import type { ReactionPeople } from './message-extras.service';
import { MessagesService, editSchema, historyQuerySchema, sendSchema } from './messages.service';
import type { EditMessage, HistoryQuery, SendMessage } from './messages.service';
import { ReadActionsService, readPointerSchema, unreadFilterQuerySchema } from './read-state.service';
import type { ReadPointer, UnreadFilterQuery } from './read-state.service';

const idParam = new ZodValidationPipe(z.uuid());
const emojiParam = new ZodValidationPipe(emojiSchema);
const readOnly = { status: 409, schema: conversationReadOnlyResponseSchema };

/** The staff list, without the unanswered inbox, which is for staff. */
const portalListQuerySchema = conversationListQuerySchema.omit({ unanswered: true });
type PortalListQuery = z.infer<typeof portalListQuerySchema>;

/**
 * Chat for the people of one customer: the conversation about each of the customer's orders with the workspace. Their access is
 * `ChatAccess`'s decision, so a conversation they may not read is a 404. Every person at the customer may read, and keep their own
 * state (read pointers, saves, mute, archive); sending, editing, deleting, reacting and pinning need a buyer or above (403 below).
 */
@Controller('portal/customers/:customerId/chat')
export class PortalChatController {
  constructor(
    private readonly conversations: ConversationsService,
    private readonly messages: MessagesService,
    private readonly extras: MessageExtrasService,
    private readonly reads: ReadActionsService,
    private readonly search: ChatSearchService,
  ) {}

  // Conversations

  @ApiDoc({
    summary: "The customer person's conversations, most recently active first, a page at a time.",
    description:
      'The `order_customer` conversation of each of the customer\'s orders. `archived` defaults to `false`. `need_you=true` keeps the ' +
      'conversations with an unread mention of the caller. A conversation has `order: { id, number }` and no partner.',
    query: portalListQuerySchema,
    response: pageSchema(conversationSchema),
    errors: [400, 404],
  })
  @CustomerAccess('viewer')
  @Get('conversations')
  list(
    @CurrentCustomer() customer: CustomerAuth,
    @Query(new ZodValidationPipe(portalListQuerySchema)) query: PortalListQuery,
  ): Promise<Page<ChatConversationView>> {
    return this.conversations.list(viewerFromCustomer(customer), query);
  }

  @ApiDoc({
    summary: 'One conversation as the customer person sees it.',
    description: 'A conversation the caller may not read is a 404.',
    response: conversationSchema,
    errors: [400, 404],
  })
  @CustomerAccess('viewer')
  @Get('conversations/:id')
  get(@CurrentCustomer() customer: CustomerAuth, @Param('id', idParam) id: string): Promise<ChatConversationView> {
    return this.conversations.get(viewerFromCustomer(customer), id);
  }

  @ApiDoc({
    summary: 'Mute a conversation until a time, or unmute it with `until: null`.',
    description: 'Only the caller is affected.',
    body: muteSchema,
    response: conversationSchema,
    errors: [400, 404],
  })
  @CustomerAccess('viewer')
  @Post('conversations/:id/mute')
  @HttpCode(200)
  mute(
    @CurrentCustomer() customer: CustomerAuth,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(muteSchema)) body: Mute,
  ): Promise<ChatConversationView> {
    return this.conversations.mute(viewerFromCustomer(customer), id, body);
  }

  @ApiDoc({ summary: 'Archive a conversation for the caller.', response: conversationSchema, errors: [400, 404] })
  @CustomerAccess('viewer')
  @Post('conversations/:id/archive')
  @HttpCode(200)
  archive(@CurrentCustomer() customer: CustomerAuth, @Param('id', idParam) id: string): Promise<ChatConversationView> {
    return this.conversations.archive(viewerFromCustomer(customer), id, true);
  }

  @ApiDoc({ summary: "Bring an archived conversation back to the caller's list.", response: conversationSchema, errors: [400, 404] })
  @CustomerAccess('viewer')
  @Post('conversations/:id/unarchive')
  @HttpCode(200)
  unarchive(@CurrentCustomer() customer: CustomerAuth, @Param('id', idParam) id: string): Promise<ChatConversationView> {
    return this.conversations.archive(viewerFromCustomer(customer), id, false);
  }

  // Messages

  @ApiDoc({
    summary: 'Search the messages the customer person can read.',
    description: 'As `GET /chat/search`.',
    query: searchQuerySchema,
    response: searchPageSchema,
    errors: [400, 404],
  })
  @CustomerAccess('viewer')
  @Get('search')
  find(@CurrentCustomer() customer: CustomerAuth, @Query(new ZodValidationPipe(searchQuerySchema)) query: SearchQuery): Promise<ChatSearchPage> {
    return this.search.search(viewerFromCustomer(customer), query);
  }

  @ApiDoc({
    summary: "A page of a conversation's messages, newest first unless `after` or `around` is given.",
    description: 'The same query and page as `GET /chat/conversations/:id/messages`. A conversation the caller may not read is a 404.',
    query: historyQuerySchema,
    response: historyPageSchema,
    errors: [400, 404],
  })
  @CustomerAccess('viewer')
  @Get('conversations/:id/messages')
  history(
    @CurrentCustomer() customer: CustomerAuth,
    @Param('id', idParam) id: string,
    @Query(new ZodValidationPipe(historyQuerySchema)) query: HistoryQuery,
  ): Promise<HistoryPage> {
    return this.messages.history(viewerFromCustomer(customer), id, query);
  }

  @ApiDoc({
    summary: 'A thread: its root message and the replies, oldest first, a page at a time.',
    query: paginationQuerySchema,
    response: pageSchema(chatMessageSchema),
    errors: [400, 404],
  })
  @CustomerAccess('viewer')
  @Get('messages/:id/thread')
  thread(
    @CurrentCustomer() customer: CustomerAuth,
    @Param('id', idParam) id: string,
    @Query(new ZodValidationPipe(paginationQuerySchema)) query: PaginationQuery,
  ): Promise<Page<ChatMessageView>> {
    return this.messages.thread(viewerFromCustomer(customer), id, query);
  }

  @ApiDoc({
    summary: 'Send a message to a conversation.',
    description:
      'As `POST /chat/conversations/:id/messages`. Attachments are file versions uploaded through the customer files routes. A ' +
      'conversation the caller may read but not write is a 409 `conversation_read_only`.',
    body: sendSchema,
    response: chatMessageSchema,
    responses: [{ status: 200, schema: chatMessageSchema }],
    errors: [400, 404, 429, readOnly],
  })
  @CustomerAccess('buyer')
  @Post('conversations/:id/messages')
  async send(
    @CurrentCustomer() customer: CustomerAuth,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(sendSchema)) body: SendMessage,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ChatMessageView> {
    const { message, created } = await this.messages.send(viewerFromCustomer(customer), id, body);
    res.status(created ? 201 : 200);
    return message;
  }

  @ApiDoc({
    summary: "Change a message's text.",
    description: 'The author only, while the message is not deleted.',
    body: editSchema,
    response: chatMessageSchema,
    errors: [400, 404, 409],
  })
  @CustomerAccess('buyer')
  @Patch('messages/:id')
  edit(
    @CurrentCustomer() customer: CustomerAuth,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(editSchema)) body: EditMessage,
  ): Promise<ChatMessageView> {
    return this.messages.edit(viewerFromCustomer(customer), id, body);
  }

  @ApiDoc({
    summary: 'Delete an own message.',
    description: 'The row stays as a placeholder with `deleted_at`. Deleting a deleted message is a 204 too. Another person\'s message is a 403.',
    errors: [400, 404],
  })
  @CustomerAccess('buyer')
  @Delete('messages/:id')
  @HttpCode(204)
  async remove(@CurrentCustomer() customer: CustomerAuth, @Param('id', idParam) id: string): Promise<void> {
    await this.messages.remove(viewerFromCustomer(customer), id);
  }

  @ApiDoc({
    summary: "A short-lived download link for a message's attachment.",
    response: downloadUrlResponseSchema,
    errors: [400, 404],
  })
  @CustomerAccess('viewer')
  @Get('messages/:id/attachments/:fileVersionId/url')
  url(
    @CurrentCustomer() customer: CustomerAuth,
    @Param('id', idParam) id: string,
    @Param('fileVersionId', idParam) fileVersionId: string,
  ): Promise<{ url: string; expires_at: string }> {
    return this.messages.attachmentUrl(viewerFromCustomer(customer), id, fileVersionId);
  }

  // Read state

  @ApiDoc({ summary: 'Mark a conversation read up to a message.', body: readPointerSchema, errors: [400, 404] })
  @CustomerAccess('viewer')
  @Post('conversations/:id/read')
  @HttpCode(204)
  async read(
    @CurrentCustomer() customer: CustomerAuth,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(readPointerSchema)) body: ReadPointer,
  ): Promise<void> {
    await this.reads.markRead(viewerFromCustomer(customer), id, body);
  }

  @ApiDoc({ summary: 'Mark a conversation unread from a message.', body: readPointerSchema, errors: [400, 404] })
  @CustomerAccess('viewer')
  @Post('conversations/:id/unread')
  @HttpCode(204)
  async unread(
    @CurrentCustomer() customer: CustomerAuth,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(readPointerSchema)) body: ReadPointer,
  ): Promise<void> {
    await this.reads.markUnread(viewerFromCustomer(customer), id, body);
  }

  @ApiDoc({ summary: 'Mark a thread read up to a reply.', body: readPointerSchema, errors: [400, 404] })
  @CustomerAccess('viewer')
  @Post('messages/:id/thread/read')
  @HttpCode(204)
  async threadRead(
    @CurrentCustomer() customer: CustomerAuth,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(readPointerSchema)) body: ReadPointer,
  ): Promise<void> {
    await this.reads.markThreadRead(viewerFromCustomer(customer), id, body);
  }

  @ApiDoc({
    summary: 'Who has seen a message.',
    description: 'The people who read this conversation and whose pointer is at or past the message, the author left out, by name.',
    response: z.array(chatPersonSchema),
    errors: [400, 404],
  })
  @CustomerAccess('viewer')
  @Get('messages/:id/seen-by')
  seenBy(@CurrentCustomer() customer: CustomerAuth, @Param('id', idParam) id: string): Promise<ChatPerson[]> {
    return this.reads.seenBy(viewerFromCustomer(customer), id);
  }

  @ApiDoc({
    summary: "The caller's unread totals.",
    description: '`unanswered` and `waiting` are always 0 for a customer person.',
    response: unreadTotalsSchema,
    errors: [400, 404],
  })
  @CustomerAccess('viewer')
  @Get('unread')
  totals(@CurrentCustomer() customer: CustomerAuth): Promise<UnreadTotals> {
    return this.reads.totals(viewerFromCustomer(customer));
  }

  @ApiDoc({
    summary: 'The threads the caller follows, the newest reply first.',
    query: unreadFilterQuerySchema,
    response: pageSchema(threadItemSchema),
    errors: [400, 404],
  })
  @CustomerAccess('viewer')
  @Get('threads')
  threads(
    @CurrentCustomer() customer: CustomerAuth,
    @Query(new ZodValidationPipe(unreadFilterQuerySchema)) query: UnreadFilterQuery,
  ): Promise<Page<ThreadItem>> {
    return this.reads.threads(viewerFromCustomer(customer), query);
  }

  @ApiDoc({
    summary: 'The messages that mention the caller, newest first.',
    query: unreadFilterQuerySchema,
    response: pageSchema(mentionItemSchema),
    errors: [400, 404],
  })
  @CustomerAccess('viewer')
  @Get('mentions')
  mentions(
    @CurrentCustomer() customer: CustomerAuth,
    @Query(new ZodValidationPipe(unreadFilterQuerySchema)) query: UnreadFilterQuery,
  ): Promise<Page<MentionItem>> {
    return this.reads.mentions(viewerFromCustomer(customer), query);
  }

  // Reactions, pins and saved messages

  @ApiDoc({
    summary: 'React to a message with an emoji.',
    description: 'One grapheme of at most 16 bytes, URL-encoded in the path. A read-only conversation is a 409 `conversation_read_only`.',
    errors: [400, 404, readOnly],
  })
  @CustomerAccess('buyer')
  @Put('messages/:id/reactions/:emoji')
  @HttpCode(204)
  async react(@CurrentCustomer() customer: CustomerAuth, @Param('id', idParam) id: string, @Param('emoji', emojiParam) emoji: string): Promise<void> {
    await this.extras.react(viewerFromCustomer(customer), id, emoji);
  }

  @ApiDoc({ summary: 'Take back the own reaction with an emoji.', errors: [400, 404, readOnly] })
  @CustomerAccess('buyer')
  @Delete('messages/:id/reactions/:emoji')
  @HttpCode(204)
  async unreact(@CurrentCustomer() customer: CustomerAuth, @Param('id', idParam) id: string, @Param('emoji', emojiParam) emoji: string): Promise<void> {
    await this.extras.unreact(viewerFromCustomer(customer), id, emoji);
  }

  @ApiDoc({ summary: 'Who reacted to a message, by emoji.', response: z.array(reactionPeopleSchema), errors: [400, 404] })
  @CustomerAccess('viewer')
  @Get('messages/:id/reactions')
  reactors(@CurrentCustomer() customer: CustomerAuth, @Param('id', idParam) id: string): Promise<ReactionPeople[]> {
    return this.extras.reactors(viewerFromCustomer(customer), id);
  }

  @ApiDoc({
    summary: 'Pin a message to its conversation.',
    description: 'At most 50 pins per conversation (409 `pin_limit`); a read-only conversation is a 409 `conversation_read_only`.',
    errors: [400, 404, 409],
  })
  @CustomerAccess('buyer')
  @Post('messages/:id/pin')
  @HttpCode(204)
  async pin(@CurrentCustomer() customer: CustomerAuth, @Param('id', idParam) id: string): Promise<void> {
    await this.extras.pin(viewerFromCustomer(customer), id);
  }

  @ApiDoc({ summary: 'Unpin a message.', errors: [400, 404, 409] })
  @CustomerAccess('buyer')
  @Delete('messages/:id/pin')
  @HttpCode(204)
  async unpin(@CurrentCustomer() customer: CustomerAuth, @Param('id', idParam) id: string): Promise<void> {
    await this.extras.unpin(viewerFromCustomer(customer), id);
  }

  @ApiDoc({
    summary: "A conversation's pinned messages, newest pin first.",
    query: paginationQuerySchema,
    response: pageSchema(chatMessageSchema),
    errors: [400, 404],
  })
  @CustomerAccess('viewer')
  @Get('conversations/:id/pins')
  pins(
    @CurrentCustomer() customer: CustomerAuth,
    @Param('id', idParam) id: string,
    @Query(new ZodValidationPipe(paginationQuerySchema)) query: PaginationQuery,
  ): Promise<Page<ChatMessageView>> {
    return this.extras.pins(viewerFromCustomer(customer), id, query);
  }

  @ApiDoc({ summary: 'Save a message for later.', description: 'Private to the caller.', errors: [400, 404] })
  @CustomerAccess('viewer')
  @Put('messages/:id/save')
  @HttpCode(204)
  async save(@CurrentCustomer() customer: CustomerAuth, @Param('id', idParam) id: string): Promise<void> {
    await this.extras.save(viewerFromCustomer(customer), id);
  }

  @ApiDoc({ summary: 'Remove a message from the saved ones.', errors: [400, 404] })
  @CustomerAccess('viewer')
  @Delete('messages/:id/save')
  @HttpCode(204)
  async unsave(@CurrentCustomer() customer: CustomerAuth, @Param('id', idParam) id: string): Promise<void> {
    await this.extras.unsave(viewerFromCustomer(customer), id);
  }

  @ApiDoc({
    summary: "The caller's saved messages, newest save first.",
    query: paginationQuerySchema,
    response: pageSchema(chatMessageSchema),
    errors: [400, 404],
  })
  @CustomerAccess('viewer')
  @Get('saved')
  saved(
    @CurrentCustomer() customer: CustomerAuth,
    @Query(new ZodValidationPipe(paginationQuerySchema)) query: PaginationQuery,
  ): Promise<Page<ChatMessageView>> {
    return this.extras.saved(viewerFromCustomer(customer), query);
  }
}
