import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { pageSchema, paginationQuerySchema } from '../../common/pagination/page';
import type { Page, PaginationQuery } from '../../common/pagination/page';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { ApiDoc } from '../../docs/api-doc';
import { downloadUrlResponseSchema } from '../files/file-response';
import { CurrentUser } from '../identity/auth-context';
import type { TenantAuth } from '../identity/auth-context';
import { Authenticated } from '../identity/route-markers';
import { ChatSearchService, searchQuerySchema } from './chat-search.service';
import type { SearchQuery } from './chat-search.service';
import { chatMessageSchema, conversationReadOnlyResponseSchema, historyPageSchema, searchPageSchema } from './chat-response';
import type { ChatMessageView, ChatSearchPage, HistoryPage } from './chat-response';
import { MessagesService, editSchema, historyQuerySchema, sendSchema } from './messages.service';
import type { EditMessage, HistoryQuery, SendMessage } from './messages.service';

const idParam = new ZodValidationPipe(z.uuid());

/**
 * Sending, editing and deleting messages, and a message's attachments. Every route is for whoever is signed in: what
 * they may read or write in a conversation is `ChatAccess`'s decision, and a message they may not read is a 404.
 */
@Controller('chat')
export class MessagesController {
  constructor(
    private readonly messages: MessagesService,
    private readonly search: ChatSearchService,
  ) {}

  @ApiDoc({
    summary: 'Search the messages the caller can read.',
    description:
      'Words in `q` (1 to 200 characters) must all appear in the text of a message, matched whole and without regard to ' +
      'case. Newest first, a page at a time. Deleted messages and system lines are never found, and neither is anything ' +
      'in a conversation the caller may not read or, for a group they left, said after they left. Narrow with ' +
      '`conversation_id`, `author_id`, `order_id` (the order of an order conversation; a partner has no order id, so ' +
      'their result is empty), `from` and `to` (inclusive date-times) and `has` (`file`, `mention` or `pin`, as in ' +
      'history). Each hit has the message, its conversation, and a `snippet` with the matches between `<<` and `>>`. ' +
      "A partner's hits carry `<#order>` for an order token and no references, in the snippet too.",
    query: searchQuerySchema,
    response: searchPageSchema,
    errors: [400],
  })
  @Authenticated()
  @Get('search')
  async find(@CurrentUser() auth: TenantAuth, @Query(new ZodValidationPipe(searchQuerySchema)) query: SearchQuery): Promise<ChatSearchPage> {
    return this.search.search(await this.messages.viewerOf(auth), query);
  }

  @ApiDoc({
    summary: "A page of a conversation's messages, newest first unless `after` or `around` is given.",
    description:
      'The main timeline only: thread replies are read through the thread route. By default and with `before` (a message id) ' +
      'the page runs newest first and `next_cursor` goes further back; `after` runs oldest first from that id and `next_cursor` ' +
      'goes forward; `around` returns `limit / 2` messages either side of that one, itself included, oldest first, with no ' +
      '`next_cursor` and no `cursor` (a 404 when it is not in the main timeline of this conversation, a 400 with a cursor). At most ' +
      'one of `before`, `after` and `around`. `has` keeps messages with files, mentioning the caller or `@everyone`, or ' +
      'pinned. A deleted message stays as a placeholder with `deleted_at`. Someone who left a group reads only what was ' +
      "said before they left. `first_unread_message_id` is the first message after the caller's read pointer that is not " +
      "theirs (null when all is read), whatever the page. A partner's messages carry `<#order>` for an order token and no references. " +
      'A conversation the caller may not read is a 404.',
    query: historyQuerySchema,
    response: historyPageSchema,
    errors: [400, 404],
  })
  @Authenticated()
  @Get('conversations/:id/messages')
  async history(
    @CurrentUser() auth: TenantAuth,
    @Param('id', idParam) id: string,
    @Query(new ZodValidationPipe(historyQuerySchema)) query: HistoryQuery,
  ): Promise<HistoryPage> {
    return this.messages.history(await this.messages.viewerOf(auth), id, query);
  }

  @ApiDoc({
    summary: 'A thread: its root message and the replies, oldest first, a page at a time.',
    description:
      'The first page starts with the root, then up to `limit` replies; later pages hold replies only. A message that is not ' +
      'a main-timeline message is a 404, like one the caller may not read.',
    query: paginationQuerySchema,
    response: pageSchema(chatMessageSchema),
    errors: [400, 404],
  })
  @Authenticated()
  @Get('messages/:id/thread')
  async thread(
    @CurrentUser() auth: TenantAuth,
    @Param('id', idParam) id: string,
    @Query(new ZodValidationPipe(paginationQuerySchema)) query: PaginationQuery,
  ): Promise<Page<ChatMessageView>> {
    return this.messages.thread(await this.messages.viewerOf(auth), id, query);
  }

  @ApiDoc({
    summary: 'Send a message to a conversation.',
    description:
      'The body is 1 to 4000 characters after trimming, or empty with at least one attachment (at most 10 uploaded file ' +
      'versions, a missing or not yet uploaded one is a 404 on `attachments.N`). Tokens in the body: `<@user-uuid>` ' +
      '(the person must be able to read the conversation), `<!everyone>` (not in a direct conversation) and ' +
      '`<#order:order-uuid>` (an order the author can read); a bad token is a 400 on `body` naming it. `thread_root_id` ' +
      'makes a thread reply: the root must be a main-timeline message, so a reply to a reply is a 400. `reply_to_message_id` ' +
      'quotes a message of the same conversation, and inside a thread one of that thread. With `client_message_id`, a ' +
      'second send by the same author returns the first message with a 200 and sends nothing again. A new message is a 201. ' +
      'More than 30 messages in 10 seconds is a 429. A conversation the caller may read but not write is a 409 ' +
      '`conversation_read_only`.',
    body: sendSchema,
    response: chatMessageSchema,
    responses: [{ status: 200, schema: chatMessageSchema }],
    errors: [400, 404, 429, { status: 409, schema: conversationReadOnlyResponseSchema }],
  })
  @Authenticated()
  @Post('conversations/:id/messages')
  async send(
    @CurrentUser() auth: TenantAuth,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(sendSchema)) body: SendMessage,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ChatMessageView> {
    const viewer = await this.messages.viewerOf(auth);
    const { message, created } = await this.messages.send(viewer, id, body);
    res.status(created ? 201 : 200);
    return message;
  }

  @ApiDoc({
    summary: "Change a message's text.",
    description:
      'The author only (another reader is a 403), while the message is not deleted (409 `message_deleted`). Files cannot ' +
      'change. Mentions follow the new text; only a mention the old text did not have is notified. Sets `edited_at`. ' +
      'The same text is a no-op that changes nothing.',
    body: editSchema,
    response: chatMessageSchema,
    errors: [400, 404, 409],
  })
  @Authenticated()
  @Patch('messages/:id')
  async edit(
    @CurrentUser() auth: TenantAuth,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(editSchema)) body: EditMessage,
  ): Promise<ChatMessageView> {
    return this.messages.edit(await this.messages.viewerOf(auth), id, body);
  }

  @ApiDoc({
    summary: 'Delete a message.',
    description:
      'The author, or staff holding `chat.moderate` in a group or an order conversation (in a direct conversation anyone ' +
      'else is a 403). The row stays as a placeholder with `deleted_at`: its text, files, mentions, reactions, pin and ' +
      'saves are removed. Deleting a deleted message is a 204 too.',
    errors: [400, 404],
  })
  @Authenticated()
  @Delete('messages/:id')
  @HttpCode(204)
  async remove(@CurrentUser() auth: TenantAuth, @Param('id', idParam) id: string): Promise<void> {
    await this.messages.remove(await this.messages.viewerOf(auth), id);
  }

  @ApiDoc({
    summary: "A short-lived download link for a message's attachment.",
    response: downloadUrlResponseSchema,
    errors: [400, 404],
  })
  @Authenticated()
  @Get('messages/:id/attachments/:fileVersionId/url')
  async url(
    @CurrentUser() auth: TenantAuth,
    @Param('id', idParam) id: string,
    @Param('fileVersionId', idParam) fileVersionId: string,
  ): Promise<{ url: string; expires_at: string }> {
    return this.messages.attachmentUrl(await this.messages.viewerOf(auth), id, fileVersionId);
  }
}
