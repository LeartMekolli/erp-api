import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { pageSchema } from '../../common/pagination/page';
import type { Page } from '../../common/pagination/page';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { ApiDoc } from '../../docs/api-doc';
import { CurrentUser } from '../identity/auth-context';
import type { TenantAuth } from '../identity/auth-context';
import { Authenticated, RequirePermission } from '../identity/route-markers';
import { chatPersonSchema, conversationReadOnlyResponseSchema, conversationSchema } from './chat-response';
import type { ChatConversationView, ChatPerson } from './chat-response';
import {
  ConversationsService,
  addMembersSchema,
  conversationListQuerySchema,
  createGroupSchema,
  directInputSchema,
  muteSchema,
  peopleQuerySchema,
  renameGroupSchema,
} from './conversations.service';
import type {
  AddMembers,
  ConversationListQuery,
  CreateGroup,
  DirectInput,
  Mute,
  PeopleQuery,
  RenameGroup,
} from './conversations.service';

const idParam = new ZodValidationPipe(z.uuid());
const readOnly = { status: 409, schema: conversationReadOnlyResponseSchema };

/**
 * The chat conversations of whoever is signed in: staff, a partner's person or a customer's. Who may read or write
 * each is `ChatAccess`'s decision, so a conversation the caller cannot read is a 404, like one that does not exist.
 */
@Controller('chat')
export class ConversationsController {
  constructor(private readonly conversations: ConversationsService) {}

  @ApiDoc({
    summary: "The caller's conversations, most recently active first, a page at a time.",
    description:
      'Staff list their direct conversations, their groups and the order conversations they follow; partner and customer people ' +
      'list every conversation they may read. `kind=order` is any of the three order kinds. `archived` defaults to `false`: ' +
      'archived conversations are left out. `unanswered=true` is the inbox of customer and partner conversations waiting for ' +
      'staff, followed or not, and needs `chat.inbox` (else 403). `need_you=true` keeps the conversations with an unread mention ' +
      'of the caller and, for staff, the unanswered customer and partner ones in the list. `unread=true` keeps those whose last ' +
      "main timeline holds a message of somebody else's after what the caller has read (`unread_count` above 0). `q` searches titles and people, and for staff customer " +
      'names and order numbers, for partners and customers product names.',
    query: conversationListQuerySchema,
    response: pageSchema(conversationSchema),
    errors: [400],
  })
  @Authenticated()
  @Get('conversations')
  list(
    @CurrentUser() auth: TenantAuth,
    @Query(new ZodValidationPipe(conversationListQuerySchema)) query: ConversationListQuery,
  ): Promise<Page<ChatConversationView>> {
    return this.conversations.list(auth, query);
  }

  @ApiDoc({
    summary: 'One conversation as the caller sees it.',
    description:
      "A partner's view has `order: null` and never an order number; `jobs` says what the conversation is about. A group the " +
      'caller left is still readable, with `read_only_reason: left_group`. A conversation the caller may not read is a 404.',
    response: conversationSchema,
    errors: [400, 404],
  })
  @Authenticated()
  @Get('conversations/:id')
  get(@CurrentUser() auth: TenantAuth, @Param('id', idParam) id: string): Promise<ChatConversationView> {
    return this.conversations.get(auth, id);
  }

  @ApiDoc({
    summary: 'The people the caller may start a direct conversation with, a page at a time.',
    description:
      'Staff may write to every active staff member and partner person. A partner person may write to the staff who have ' +
      'written in a conversation of theirs. Customer people have none.',
    query: peopleQuerySchema,
    response: pageSchema(chatPersonSchema),
    errors: [400],
  })
  @Authenticated()
  @Get('people')
  people(
    @CurrentUser() auth: TenantAuth,
    @Query(new ZodValidationPipe(peopleQuerySchema)) query: PeopleQuery,
  ): Promise<Page<ChatPerson>> {
    return this.conversations.people(auth, query);
  }

  @ApiDoc({
    summary: 'Open the direct conversation with a person, or get the one that exists.',
    description:
      'There is one per pair, whoever asks first: an existing one is a 200, a new one a 201. A person who is not in `GET /chat/people` is a 404.',
    body: directInputSchema,
    response: conversationSchema,
    responses: [{ status: 200, schema: conversationSchema }],
    errors: [400, 404],
  })
  @Authenticated()
  @Post('direct')
  async direct(
    @CurrentUser() auth: TenantAuth,
    @Body(new ZodValidationPipe(directInputSchema)) body: DirectInput,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ChatConversationView> {
    const { conversation, created } = await this.conversations.direct(auth, body);
    res.status(created ? 201 : 200);
    return conversation;
  }

  @ApiDoc({
    summary: 'Create a group of staff, with a title.',
    description:
      'The caller is a member and the creator. `member_ids` are other active staff members, 1 to 100; anyone else is a 400. ' +
      'Writes the `group_created` line.',
    body: createGroupSchema,
    response: conversationSchema,
    errors: [400],
  })
  @Authenticated()
  @Post('groups')
  createGroup(
    @CurrentUser() auth: TenantAuth,
    @Body(new ZodValidationPipe(createGroupSchema)) body: CreateGroup,
  ): Promise<ChatConversationView> {
    return this.conversations.createGroup(auth, body);
  }

  @ApiDoc({
    summary: 'Rename a group.',
    description: 'Any current member. Writes a `renamed` line with the old and the new title.',
    body: renameGroupSchema,
    response: conversationSchema,
    errors: [400, 404, { status: 409, schema: conversationReadOnlyResponseSchema }],
  })
  @Authenticated()
  @Patch('groups/:id')
  rename(
    @CurrentUser() auth: TenantAuth,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(renameGroupSchema)) body: RenameGroup,
  ): Promise<ChatConversationView> {
    return this.conversations.rename(auth, id, body);
  }

  @ApiDoc({
    summary: 'Add staff to a group.',
    description:
      'Any current member. Writes a `member_added` line per person who was not in the group; people already in it are skipped. ' +
      'Someone who left, or was removed, may be added again.',
    body: addMembersSchema,
    response: conversationSchema,
    errors: [400, 404, readOnly],
  })
  @Authenticated()
  @Post('groups/:id/members')
  addMembers(
    @CurrentUser() auth: TenantAuth,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(addMembersSchema)) body: AddMembers,
  ): Promise<ChatConversationView> {
    return this.conversations.addMembers(auth, id, body);
  }

  @ApiDoc({
    summary: 'Remove a member from a group.',
    description:
      'The group\'s creator, or anyone holding `chat.moderate`; another member is a 403. The removed person loses the group ' +
      'altogether: it is a 404 for them afterwards. Writes a `member_removed` line.',
    response: conversationSchema,
    errors: [400, 404],
  })
  @Authenticated()
  @Delete('groups/:id/members/:userId')
  removeMember(
    @CurrentUser() auth: TenantAuth,
    @Param('id', idParam) id: string,
    @Param('userId', idParam) userId: string,
  ): Promise<ChatConversationView> {
    return this.conversations.removeMember(auth, id, userId);
  }

  @ApiDoc({
    summary: 'Leave a group.',
    description:
      'Writes a `member_left` line. The caller keeps reading the group up to now, read-only. The last member to leave closes the group.',
    response: conversationSchema,
    errors: [400, 404, readOnly],
  })
  @Authenticated()
  @Post('groups/:id/leave')
  @HttpCode(200)
  leave(@CurrentUser() auth: TenantAuth, @Param('id', idParam) id: string): Promise<ChatConversationView> {
    return this.conversations.leave(auth, id);
  }

  @ApiDoc({
    summary: 'Follow an order conversation, so it shows in the caller\'s list.',
    description: 'Staff only, on order conversations; any other conversation is a 400.',
    response: conversationSchema,
    errors: [400, 404],
  })
  @Authenticated()
  @Post('conversations/:id/follow')
  @HttpCode(200)
  follow(@CurrentUser() auth: TenantAuth, @Param('id', idParam) id: string): Promise<ChatConversationView> {
    return this.conversations.follow(auth, id, true);
  }

  @ApiDoc({
    summary: 'Stop following an order conversation.',
    response: conversationSchema,
    errors: [400, 404],
  })
  @Authenticated()
  @Post('conversations/:id/unfollow')
  @HttpCode(200)
  unfollow(@CurrentUser() auth: TenantAuth, @Param('id', idParam) id: string): Promise<ChatConversationView> {
    return this.conversations.follow(auth, id, false);
  }

  @ApiDoc({
    summary: 'Mute a conversation until a time, or unmute it with `until: null`.',
    description: 'Only the caller is affected. For a mute with no end, send a date far ahead.',
    body: muteSchema,
    response: conversationSchema,
    errors: [400, 404],
  })
  @Authenticated()
  @Post('conversations/:id/mute')
  @HttpCode(200)
  mute(
    @CurrentUser() auth: TenantAuth,
    @Param('id', idParam) id: string,
    @Body(new ZodValidationPipe(muteSchema)) body: Mute,
  ): Promise<ChatConversationView> {
    return this.conversations.mute(auth, id, body);
  }

  @ApiDoc({
    summary: 'Archive a conversation for the caller.',
    response: conversationSchema,
    errors: [400, 404],
  })
  @Authenticated()
  @Post('conversations/:id/archive')
  @HttpCode(200)
  archive(@CurrentUser() auth: TenantAuth, @Param('id', idParam) id: string): Promise<ChatConversationView> {
    return this.conversations.archive(auth, id, true);
  }

  @ApiDoc({
    summary: 'Bring an archived conversation back to the caller\'s list.',
    response: conversationSchema,
    errors: [400, 404],
  })
  @Authenticated()
  @Post('conversations/:id/unarchive')
  @HttpCode(200)
  unarchive(@CurrentUser() auth: TenantAuth, @Param('id', idParam) id: string): Promise<ChatConversationView> {
    return this.conversations.archive(auth, id, false);
  }
}

/** An order's conversations, for the order's page. */
@Controller('orders/:id/conversations')
export class OrderConversationsController {
  constructor(private readonly conversations: ConversationsService) {}

  @ApiDoc({
    summary: "An order's conversations as the caller sees them: team first, then customer, then the partners by name.",
    description: 'Every conversation of the order, followed or not. `following` says which the caller follows.',
    response: z.array(conversationSchema),
    errors: [400, 404],
  })
  @RequirePermission('order.read')
  @Get()
  list(@CurrentUser() auth: TenantAuth, @Param('id', idParam) id: string): Promise<ChatConversationView[]> {
    return this.conversations.forOrder(auth, id);
  }
}
