import { z } from 'zod';
import { pageSchema } from '../../common/pagination/page';

/** What chat responses and socket events say about a person. Partners and customers see only the people their access table allows. */
export const chatPersonSchema = z.strictObject({
  id: z.uuid(),
  kind: z.enum(['staff', 'partner', 'customer']),
  name: z.string(),
  active: z.boolean(),
  online: z.boolean(),
  last_seen_at: z.string().nullable(),
});
export type ChatPerson = z.infer<typeof chatPersonSchema>;

export const CONVERSATION_KINDS = ['direct', 'group', 'order_team', 'order_partner', 'order_customer'] as const;
export const READ_ONLY_REASONS = ['job_ended', 'left_group', 'group_closed', 'person_inactive'] as const;

export const conversationSchema = z.strictObject({
  id: z.uuid(),
  kind: z.enum(CONVERSATION_KINDS),
  title: z.string().nullable(),
  // A partner's view has no order: `jobs` says what the conversation is about.
  order: z.strictObject({ id: z.uuid(), number: z.number().int() }).nullable(),
  partner: z.strictObject({ id: z.uuid(), name: z.string() }).nullable(),
  customer: z.strictObject({ id: z.uuid(), name: z.string() }).nullable(),
  jobs: z
    .array(
      z.strictObject({
        group_id: z.uuid(),
        product: z.strictObject({ name: z.string() }).nullable(),
        quantity: z.number(),
      }),
    )
    .nullable(),
  participants: z.array(chatPersonSchema),
  other_person: chatPersonSchema.nullable(),
  members: z.array(chatPersonSchema),
  /** Whether the caller may remove a group's members: its creator or a moderator. Always false outside groups. */
  can_remove_members: z.boolean(),
  last_message: z
    .strictObject({
      id: z.uuid(),
      author_name: z.string().nullable(),
      preview: z.string(),
      deleted: z.boolean(),
      has_attachments: z.boolean(),
      created_at: z.string(),
    })
    .nullable(),
  unread_count: z.number().int().min(0),
  mention_count: z.number().int().min(0),
  following: z.boolean().nullable(),
  muted_until: z.string().nullable(),
  archived: z.boolean(),
  read_only: z.boolean(),
  read_only_reason: z.enum(READ_ONLY_REASONS).nullable(),
  unanswered: z.boolean(),
  last_activity_at: z.string(),
});
export type ChatConversationView = z.infer<typeof conversationSchema>;

/** 409 when writing to a conversation the caller can read but not write: a problem response with `code` and `reason` as extension members. */
export const conversationReadOnlyResponseSchema = z.strictObject({
  type: z.string(),
  title: z.string(),
  status: z.literal(409),
  detail: z.string(),
  code: z.literal('conversation_read_only'),
  reason: z.enum(READ_ONLY_REASONS).nullable(),
});

/** The reactions on a message as one reader sees them: `mine` is theirs, `user_ids` lists at most 10. */
export const reactionGroupSchema = z.strictObject({
  emoji: z.string(),
  count: z.number().int(),
  mine: z.boolean(),
  user_ids: z.array(z.uuid()).max(10),
});
export type ReactionGroup = z.infer<typeof reactionGroupSchema>;

/** The same groups as a socket event carries them: the same for every reader, so no `mine` and no cap. */
export const reactionGroupEventSchema = z.strictObject({
  emoji: z.string(),
  count: z.number().int(),
  user_ids: z.array(z.uuid()),
});
export type ReactionGroupEvent = z.infer<typeof reactionGroupEventSchema>;

export const chatMessageSchema = z.strictObject({
  id: z.uuid(),
  conversation_id: z.uuid(),
  kind: z.enum(['user', 'system']),
  author: chatPersonSchema.nullable(),
  body: z.string(),
  mentions: z.array(z.strictObject({ user_id: z.uuid(), name: z.string() })),
  mentions_everyone: z.boolean(),
  // A partner's view has `number: null`: partners never receive an order number.
  references: z.array(z.strictObject({ type: z.literal('order'), id: z.uuid(), number: z.number().int().nullable() })),
  attachments: z.array(
    z.strictObject({ file_version_id: z.uuid(), name: z.string(), content_type: z.string(), size: z.number() }),
  ),
  reply_to: z
    .strictObject({ id: z.uuid(), author_name: z.string().nullable(), preview: z.string(), deleted: z.boolean() })
    .nullable(),
  thread_root_id: z.uuid().nullable(),
  thread: z
    .strictObject({
      reply_count: z.number().int(),
      last_reply_at: z.string().nullable(),
      participant_ids: z.array(z.uuid()).max(5),
      unread_count: z.number().int(),
    })
    .nullable(),
  reactions: z.array(reactionGroupSchema),
  pinned: z.boolean(),
  saved: z.boolean(),
  seen_count: z.number().int(),
  system: z
    .strictObject({
      event: z.enum(['group_created', 'renamed', 'member_added', 'member_removed', 'member_left']),
      actor_name: z.string().nullable(),
      subject_name: z.string().nullable(),
      old_title: z.string().nullable(),
      new_title: z.string().nullable(),
    })
    .nullable(),
  client_message_id: z.string().nullable(),
  edited_at: z.string().nullable(),
  deleted_at: z.string().nullable(),
  created_at: z.string(),
});
export type ChatMessageView = z.infer<typeof chatMessageSchema>;

/** A page of a conversation's main timeline, with where the caller's unread part starts. */
export const historyPageSchema = pageSchema(chatMessageSchema).extend({ first_unread_message_id: z.uuid().nullable() });
export type HistoryPage = z.infer<typeof historyPageSchema>;

/** A thread the caller follows: its root, the conversation it is in, its two latest replies (oldest first) and the caller's unread replies. */
export const threadItemSchema = z.strictObject({
  root: chatMessageSchema,
  conversation: conversationSchema,
  latest_replies: z.array(chatMessageSchema).max(2),
  unread_count: z.number().int().min(0),
});
export type ThreadItem = z.infer<typeof threadItemSchema>;

/** A message that mentions the caller; `unread` is whether it is after the caller's pointer for its timeline (main or thread). */
export const mentionItemSchema = z.strictObject({
  message: chatMessageSchema,
  conversation: conversationSchema,
  unread: z.boolean(),
});
export type MentionItem = z.infer<typeof mentionItemSchema>;

/** A search hit: the message, its conversation, and a snippet whose matches sit between `<<` and `>>`. */
export const searchHitSchema = z.strictObject({ message: chatMessageSchema, conversation: conversationSchema, snippet: z.string() });
export const searchPageSchema = pageSchema(searchHitSchema);
export type ChatSearchPage = z.infer<typeof searchPageSchema>;

export const unreadTotalsSchema =z.strictObject({
  conversations: z.number().int().min(0),
  messages: z.number().int().min(0),
  mentions: z.number().int().min(0),
  threads: z.number().int().min(0),
  unanswered: z.number().int().min(0),
  waiting: z.number().int().min(0),
});
export type UnreadTotals = z.infer<typeof unreadTotalsSchema>;
