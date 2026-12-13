import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { pageSchema, paginationQuerySchema } from '../../common/pagination/page';
import type { Page, PaginationQuery } from '../../common/pagination/page';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { ApiDoc } from '../../docs/api-doc';
import { downloadUrlResponseSchema } from '../files/file-response';
import { CurrentPartner } from '../identity/auth-context';
import type { PartnerAuth } from '../identity/auth-context';
import { PartnerAccess } from '../identity/route-markers';
import { ChatSearchService, searchQuerySchema } from './chat-search.service';
import type { SearchQuery } from './chat-search.service';
import { viewerFromPartner } from './chat-viewer';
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
import {
  ConversationsService,
  conversationListQuerySchema,
  directInputSchema,
  muteSchema,
  peopleQuerySchema,
} from './conversations.service';
import type { DirectInput, Mute, PeopleQuery } from './conversations.service';
import { MessageExtrasService, emojiSchema, reactionPeopleSchema } from './message-extras.service';
import type { ReactionPeople } from './message-extras.service';
import { MessagesService, editSchema, historyQuerySchema, sendSchema } from './messages.service';
import type { EditMessage, HistoryQuery, SendMessage } from './messages.service';
import { ReadActionsService, readPointerSchema, unreadFilterQuerySchema } from './read-state.service';
import type { ReadPointer, UnreadFilterQuery } from './read-state.service';

const idParam = new ZodValidationPipe(z.uuid());
const emojiParam = new ZodValidationPipe(emojiSchema);
const readOnly = { status: 409, schema: conversationReadOnlyResponseSchema };

/** The staff list, without the unanswered inbox (for staff) and `order_id`, which would let a partner probe order ids. */
const partnerListQuerySchema = conversationListQuerySchema.omit({ unanswered: true, order_id: true });
type PartnerListQuery = z.infer<typeof partnerListQuerySchema>;

const PRIVACY =
  'A partner never receives an order number or id: an order token in a text reads `<#order>`, `references` is empty, and a conversation ' +
  'has `order: null` and `jobs` instead.';

/**
 * Chat for the people of one partner: the conversation about each job they hold, and direct conversations with staff. Their access is
 * `ChatAccess`'s decision, so a conversation they may not read is a 404. All routes work while the partner is suspended, so it can
 * talk about the jobs it is finishing.
 */
@Controller('partner-portal/partners/:partnerId/chat')
export class PartnerChatController {
  constructor(
    private readonly conversations: ConversationsService,
    private readonly messages: MessagesService,
    private readonly extras: MessageExtrasService,
    private readonly reads: ReadActionsService,
    private readonly search: ChatSearchService,
  ) {}

  // Conversations

  @ApiDoc({
    summary: "The partner person's conversations, most recently active first, a page at a time.",
    description:
      'The `order_partner` conversation of every job the partner holds or held, and the direct conversations with staff. ' +
      '`kind=order` keeps the job conversations. `archived` defaults to `false`. `need_you=true` keeps the conversations with an ' +
      `unread mention of the caller. ${PRIVACY}`,
    query: partnerListQuerySchema,
    response: pageSchema(conversationSchema),
    errors: [400, 404],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Get('conversations')
  list(
    @CurrentPartner() partner: PartnerAuth,
    @Query(new ZodValidationPipe(partnerListQuerySchema)) query: PartnerListQuery,
  ): Promise<Page<ChatConversationView>> {
    return this.conversations.list(viewerFromPartner(partner), query);
  }

  @ApiDoc({
    summary: 'One conversation as the partner person sees it.',
    description: `A conversation the caller may not read is a 404. ${PRIVACY}`,
    response: conversationSchema,
    errors: [400, 404],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Get('conversations/:id')
  get(@CurrentPartner() partner: PartnerAuth, @Param('id', idParam) id: string): Promise<ChatConversationView> {
    return this.conversations.get(viewerFromPartner(partner), id);
  }

  @ApiDoc({
    summary: 'The staff the partner person may start a direct conversation with, a page at a time.',
    description: 'Staff who have written in a conversation of the partner.',
    query: peopleQuerySchema,
    response: pageSchema(chatPersonSchema),
    errors: [400, 404],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Get('people')
  people(
    @CurrentPartner() partner: PartnerAuth,
    @Query(new ZodValidationPipe(peopleQuerySchema)) query: PeopleQuery,
  ): Promise<Page<ChatPerson>> {
    return this.conversations.people(viewerFromPartner(partner), query);
  }

  @ApiDoc({
    summary: 'Open the direct conversation with a staff member, or get the one that exists.',
    description: 'An existing one is a 200, a new one a 201. A person who is not in `GET .../chat/people` is a 404.',
    body: directInputSchema,
    response: conversationSchema,
    responses: [{ status: 200, schema: conversationSchema }],
    errors: [400, 404],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Post('direct')
  async direct(
    @CurrentPartner() partner: PartnerAuth,
    @Body(new ZodValidationPipe(directInputSchema)) body: DirectInput,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ChatConversationView> {
    const { conversation, created } = await this.conversations.direct(viewerFromPartner(partner), body);
    res.status(created ? 201 : 200);
    return conversation;
  }

  @ApiDoc({
    summary: 'Mute a conversation until a time, or unmute it with `until: null`.',
    description: 'Only the caller is affected.',
    body: muteSchema,
    response: conversationSchema,
    errors: [400, 404],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Post('conversations/:id/mute')
  @HttpCode(200)
  mute(
    @CurrentPartner() partner: PartnerAuth,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(muteSchema)) body: Mute,
  ): Promise<ChatConversationView> {
    return this.conversations.mute(viewerFromPartner(partner), id, body);
  }

  @ApiDoc({ summary: 'Archive a conversation for the caller.', response: conversationSchema, errors: [400, 404] })
  @PartnerAccess('member', { whileSuspended: true })
  @Post('conversations/:id/archive')
  @HttpCode(200)
  archive(@CurrentPartner() partner: PartnerAuth, @Param('id', idParam) id: string): Promise<ChatConversationView> {
    return this.conversations.archive(viewerFromPartner(partner), id, true);
  }

  @ApiDoc({ summary: "Bring an archived conversation back to the caller's list.", response: conversationSchema, errors: [400, 404] })
  @PartnerAccess('member', { whileSuspended: true })
  @Post('conversations/:id/unarchive')
  @HttpCode(200)
  unarchive(@CurrentPartner() partner: PartnerAuth, @Param('id', idParam) id: string): Promise<ChatConversationView> {
    return this.conversations.archive(viewerFromPartner(partner), id, false);
  }

  // Messages

  @ApiDoc({
    summary: 'Search the messages the partner person can read.',
    description:
      'As `GET /chat/search`. A partner has no order id, so `order_id` gives an empty result, and hits carry `<#order>` and no references.',
    query: searchQuerySchema,
    response: searchPageSchema,
    errors: [400, 404],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Get('search')
  find(@CurrentPartner() partner: PartnerAuth, @Query(new ZodValidationPipe(searchQuerySchema)) query: SearchQuery): Promise<ChatSearchPage> {
    return this.search.search(viewerFromPartner(partner), query);
  }

  @ApiDoc({
    summary: "A page of a conversation's messages, newest first unless `after` or `around` is given.",
    description: `The same query and page as \`GET /chat/conversations/:id/messages\`. ${PRIVACY} A conversation the caller may not read is a 404.`,
    query: historyQuerySchema,
    response: historyPageSchema,
    errors: [400, 404],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Get('conversations/:id/messages')
  history(
    @CurrentPartner() partner: PartnerAuth,
    @Param('id', idParam) id: string,
    @Query(new ZodValidationPipe(historyQuerySchema)) query: HistoryQuery,
  ): Promise<HistoryPage> {
    return this.messages.history(viewerFromPartner(partner), id, query);
  }

  @ApiDoc({
    summary: 'A thread: its root message and the replies, oldest first, a page at a time.',
    query: paginationQuerySchema,
    response: pageSchema(chatMessageSchema),
    errors: [400, 404],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Get('messages/:id/thread')
  thread(
    @CurrentPartner() partner: PartnerAuth,
    @Param('id', idParam) id: string,
    @Query(new ZodValidationPipe(paginationQuerySchema)) query: PaginationQuery,
  ): Promise<Page<ChatMessageView>> {
    return this.messages.thread(viewerFromPartner(partner), id, query);
  }

  @ApiDoc({
    summary: 'Send a message to a conversation.',
    description:
      'As `POST /chat/conversations/:id/messages`. Attachments are file versions uploaded through the partner files routes. A job ' +
      'conversation the partner no longer holds as accepted is read-only (409 `conversation_read_only`).',
    body: sendSchema,
    response: chatMessageSchema,
    responses: [{ status: 200, schema: chatMessageSchema }],
    errors: [400, 404, 429, readOnly],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Post('conversations/:id/messages')
  async send(
    @CurrentPartner() partner: PartnerAuth,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(sendSchema)) body: SendMessage,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ChatMessageView> {
    const { message, created } = await this.messages.send(viewerFromPartner(partner), id, body);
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
  @PartnerAccess('member', { whileSuspended: true })
  @Patch('messages/:id')
  edit(
    @CurrentPartner() partner: PartnerAuth,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(editSchema)) body: EditMessage,
  ): Promise<ChatMessageView> {
    return this.messages.edit(viewerFromPartner(partner), id, body);
  }

  @ApiDoc({
    summary: 'Delete an own message.',
    description: 'The row stays as a placeholder with `deleted_at`. Deleting a deleted message is a 204 too. Another person\'s message is a 403.',
    errors: [400, 404],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Delete('messages/:id')
  @HttpCode(204)
  async remove(@CurrentPartner() partner: PartnerAuth, @Param('id', idParam) id: string): Promise<void> {
    await this.messages.remove(viewerFromPartner(partner), id);
  }

  @ApiDoc({
    summary: "A short-lived download link for a message's attachment.",
    response: downloadUrlResponseSchema,
    errors: [400, 404],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Get('messages/:id/attachments/:fileVersionId/url')
  url(
    @CurrentPartner() partner: PartnerAuth,
    @Param('id', idParam) id: string,
    @Param('fileVersionId', idParam) fileVersionId: string,
  ): Promise<{ url: string; expires_at: string }> {
    return this.messages.attachmentUrl(viewerFromPartner(partner), id, fileVersionId);
  }

  // Read state

  @ApiDoc({
    summary: 'Mark a conversation read up to a message.',
    body: readPointerSchema,
    errors: [400, 404],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Post('conversations/:id/read')
  @HttpCode(204)
  async read(
    @CurrentPartner() partner: PartnerAuth,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(readPointerSchema)) body: ReadPointer,
  ): Promise<void> {
    await this.reads.markRead(viewerFromPartner(partner), id, body);
  }

  @ApiDoc({
    summary: 'Mark a conversation unread from a message.',
    body: readPointerSchema,
    errors: [400, 404],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Post('conversations/:id/unread')
  @HttpCode(204)
  async unread(
    @CurrentPartner() partner: PartnerAuth,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(readPointerSchema)) body: ReadPointer,
  ): Promise<void> {
    await this.reads.markUnread(viewerFromPartner(partner), id, body);
  }

  @ApiDoc({
    summary: 'Mark a thread read up to a reply.',
    body: readPointerSchema,
    errors: [400, 404],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Post('messages/:id/thread/read')
  @HttpCode(204)
  async threadRead(
    @CurrentPartner() partner: PartnerAuth,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(readPointerSchema)) body: ReadPointer,
  ): Promise<void> {
    await this.reads.markThreadRead(viewerFromPartner(partner), id, body);
  }

  @ApiDoc({
    summary: 'Who has seen a message.',
    description: 'The people who read this conversation and whose pointer is at or past the message, the author left out, by name.',
    response: z.array(chatPersonSchema),
    errors: [400, 404],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Get('messages/:id/seen-by')
  seenBy(@CurrentPartner() partner: PartnerAuth, @Param('id', idParam) id: string): Promise<ChatPerson[]> {
    return this.reads.seenBy(viewerFromPartner(partner), id);
  }

  @ApiDoc({
    summary: "The caller's unread totals.",
    description: '`unanswered` and `waiting` are always 0 for a partner person.',
    response: unreadTotalsSchema,
    errors: [400, 404],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Get('unread')
  totals(@CurrentPartner() partner: PartnerAuth): Promise<UnreadTotals> {
    return this.reads.totals(viewerFromPartner(partner));
  }

  @ApiDoc({
    summary: 'The threads the caller follows, the newest reply first.',
    query: unreadFilterQuerySchema,
    response: pageSchema(threadItemSchema),
    errors: [400, 404],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Get('threads')
  threads(
    @CurrentPartner() partner: PartnerAuth,
    @Query(new ZodValidationPipe(unreadFilterQuerySchema)) query: UnreadFilterQuery,
  ): Promise<Page<ThreadItem>> {
    return this.reads.threads(viewerFromPartner(partner), query);
  }

  @ApiDoc({
    summary: 'The messages that mention the caller, newest first.',
    query: unreadFilterQuerySchema,
    response: pageSchema(mentionItemSchema),
    errors: [400, 404],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Get('mentions')
  mentions(
    @CurrentPartner() partner: PartnerAuth,
    @Query(new ZodValidationPipe(unreadFilterQuerySchema)) query: UnreadFilterQuery,
  ): Promise<Page<MentionItem>> {
    return this.reads.mentions(viewerFromPartner(partner), query);
  }

  // Reactions, pins and saved messages

  @ApiDoc({
    summary: 'React to a message with an emoji.',
    description: 'One grapheme of at most 16 bytes, URL-encoded in the path. A read-only conversation is a 409 `conversation_read_only`.',
    errors: [400, 404, readOnly],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Put('messages/:id/reactions/:emoji')
  @HttpCode(204)
  async react(@CurrentPartner() partner: PartnerAuth, @Param('id', idParam) id: string, @Param('emoji', emojiParam) emoji: string): Promise<void> {
    await this.extras.react(viewerFromPartner(partner), id, emoji);
  }

  @ApiDoc({
    summary: 'Take back the own reaction with an emoji.',
    errors: [400, 404, readOnly],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Delete('messages/:id/reactions/:emoji')
  @HttpCode(204)
  async unreact(@CurrentPartner() partner: PartnerAuth, @Param('id', idParam) id: string, @Param('emoji', emojiParam) emoji: string): Promise<void> {
    await this.extras.unreact(viewerFromPartner(partner), id, emoji);
  }

  @ApiDoc({
    summary: 'Who reacted to a message, by emoji.',
    response: z.array(reactionPeopleSchema),
    errors: [400, 404],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Get('messages/:id/reactions')
  reactors(@CurrentPartner() partner: PartnerAuth, @Param('id', idParam) id: string): Promise<ReactionPeople[]> {
    return this.extras.reactors(viewerFromPartner(partner), id);
  }

  @ApiDoc({
    summary: 'Pin a message to its conversation.',
    description: 'At most 50 pins per conversation (409 `pin_limit`); a read-only conversation is a 409 `conversation_read_only`.',
    errors: [400, 404, 409],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Post('messages/:id/pin')
  @HttpCode(204)
  async pin(@CurrentPartner() partner: PartnerAuth, @Param('id', idParam) id: string): Promise<void> {
    await this.extras.pin(viewerFromPartner(partner), id);
  }

  @ApiDoc({ summary: 'Unpin a message.', errors: [400, 404, 409] })
  @PartnerAccess('member', { whileSuspended: true })
  @Delete('messages/:id/pin')
  @HttpCode(204)
  async unpin(@CurrentPartner() partner: PartnerAuth, @Param('id', idParam) id: string): Promise<void> {
    await this.extras.unpin(viewerFromPartner(partner), id);
  }

  @ApiDoc({
    summary: "A conversation's pinned messages, newest pin first.",
    query: paginationQuerySchema,
    response: pageSchema(chatMessageSchema),
    errors: [400, 404],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Get('conversations/:id/pins')
  pins(
    @CurrentPartner() partner: PartnerAuth,
    @Param('id', idParam) id: string,
    @Query(new ZodValidationPipe(paginationQuerySchema)) query: PaginationQuery,
  ): Promise<Page<ChatMessageView>> {
    return this.extras.pins(viewerFromPartner(partner), id, query);
  }

  @ApiDoc({ summary: 'Save a message for later.', description: 'Private to the caller.', errors: [400, 404] })
  @PartnerAccess('member', { whileSuspended: true })
  @Put('messages/:id/save')
  @HttpCode(204)
  async save(@CurrentPartner() partner: PartnerAuth, @Param('id', idParam) id: string): Promise<void> {
    await this.extras.save(viewerFromPartner(partner), id);
  }

  @ApiDoc({ summary: 'Remove a message from the saved ones.', errors: [400, 404] })
  @PartnerAccess('member', { whileSuspended: true })
  @Delete('messages/:id/save')
  @HttpCode(204)
  async unsave(@CurrentPartner() partner: PartnerAuth, @Param('id', idParam) id: string): Promise<void> {
    await this.extras.unsave(viewerFromPartner(partner), id);
  }

  @ApiDoc({
    summary: "The caller's saved messages, newest save first.",
    query: paginationQuerySchema,
    response: pageSchema(chatMessageSchema),
    errors: [400, 404],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Get('saved')
  saved(
    @CurrentPartner() partner: PartnerAuth,
    @Query(new ZodValidationPipe(paginationQuerySchema)) query: PaginationQuery,
  ): Promise<Page<ChatMessageView>> {
    return this.extras.saved(viewerFromPartner(partner), query);
  }
}

/** The way from a job page to its conversation. */
@Controller('partner-portal/partners/:partnerId/jobs')
export class PartnerJobConversationController {
  constructor(private readonly conversations: ConversationsService) {}

  @ApiDoc({
    summary: "The conversation about a job's order with the workspace.",
    description:
      'The `order_partner` conversation of the order the job belongs to. A job the partner was only offered, never accepted, has none: ' +
      `a 404, like a job that is not the partner's. ${PRIVACY}`,
    response: conversationSchema,
    errors: [400, 404],
  })
  @PartnerAccess('member', { whileSuspended: true })
  @Get(':groupId/conversation')
  conversation(@CurrentPartner() partner: PartnerAuth, @Param('groupId', idParam) groupId: string): Promise<ChatConversationView> {
    return this.conversations.forPartnerJob(viewerFromPartner(partner), groupId);
  }
}
