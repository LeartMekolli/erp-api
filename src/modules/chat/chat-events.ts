import { z } from 'zod';
import { chatMessageSchema, conversationSchema, reactionGroupEventSchema, unreadTotalsSchema } from './chat-response';

export const CHAT_EVENT_TYPES = [
  'message.created',
  'message.updated',
  'message.deleted',
  'reaction.changed',
  'pin.changed',
  'read.updated',
  'conversation.created',
  'conversation.updated',
  'conversation.removed',
  'unread.changed',
  'typing',
  'presence',
] as const;
export type ChatEventType = (typeof CHAT_EVENT_TYPES)[number];

/** Every socket event is `{ type, conversation_id, data }`; the schemas below are the only source of their shapes. */
function event<Type extends ChatEventType, Data extends z.ZodType>(type: Type, data: Data) {
  return z.strictObject({ type: z.literal(type), conversation_id: z.uuid().nullable(), data });
}

export const ChatMessageCreatedEvent = event('message.created', z.strictObject({ message: chatMessageSchema }));
export const ChatMessageUpdatedEvent = event('message.updated', z.strictObject({ message: chatMessageSchema }));
/** `message` is the placeholder of a deleted message. */
export const ChatMessageDeletedEvent = event('message.deleted', z.strictObject({ message: chatMessageSchema }));
export const ChatReactionChangedEvent = event(
  'reaction.changed',
  z.strictObject({ message_id: z.uuid(), reactions: z.array(reactionGroupEventSchema) }),
);
export const ChatPinChangedEvent = event('pin.changed', z.strictObject({ message_id: z.uuid(), pinned: z.boolean() }));
export const ChatReadUpdatedEvent = event(
  'read.updated',
  z.strictObject({ user_id: z.uuid(), last_read_message_id: z.uuid() }),
);
export const ChatConversationCreatedEvent = event('conversation.created', z.strictObject({ conversation: conversationSchema }));
export const ChatConversationUpdatedEvent = event('conversation.updated', z.strictObject({ conversation: conversationSchema }));
export const ChatConversationRemovedEvent = event('conversation.removed', z.strictObject({}));
/**
 * `conversation_id` is null: the totals cover every conversation the person reads as one organisation. A person of
 * several partners or customers gets one event per organisation, each with its `organisation_id`; staff get one, with null.
 */
export const ChatUnreadChangedEvent = event(
  'unread.changed',
  z.strictObject({ organisation_id: z.uuid().nullable(), totals: unreadTotalsSchema }),
);
export const ChatTypingEvent = event(
  'typing',
  z.strictObject({ user_id: z.uuid(), name: z.string(), expires_in_ms: z.number().int() }),
);
/** `conversation_id` is null: presence belongs to a person, not a conversation. */
export const ChatPresenceEvent = event(
  'presence',
  z.strictObject({ user_id: z.uuid(), online: z.boolean(), last_seen_at: z.string().nullable() }),
);

export const chatEventSchema = z.discriminatedUnion('type', [
  ChatMessageCreatedEvent,
  ChatMessageUpdatedEvent,
  ChatMessageDeletedEvent,
  ChatReactionChangedEvent,
  ChatPinChangedEvent,
  ChatReadUpdatedEvent,
  ChatConversationCreatedEvent,
  ChatConversationUpdatedEvent,
  ChatConversationRemovedEvent,
  ChatUnreadChangedEvent,
  ChatTypingEvent,
  ChatPresenceEvent,
]);
export type ChatEvent = z.infer<typeof chatEventSchema>;

/** The handshake answer: sent once, when the socket is ready for client events. */
export const chatReadySchema = z.strictObject({ user_id: z.uuid() });
export type ChatReady = z.infer<typeof chatReadySchema>;

/** Why the server is about to disconnect a socket (the `error` message). `unavailable` means a server failure: try again later. */
export const CHAT_REFUSAL_CODES = ['unauthorized', 'forbidden', 'token_expired', 'revoked', 'unavailable'] as const;
export const chatRefusalSchema = z.strictObject({ code: z.enum(CHAT_REFUSAL_CODES) });
export type ChatRefusal = z.infer<typeof chatRefusalSchema>;

/** The answer to `auth.refresh`, `typing` and `presence.ping` when the client asks for an acknowledgement. */
export const CHAT_ACK_CODES = ['invalid', 'forbidden', 'unauthorized', 'unavailable'] as const;
export const chatAckSchema = z.union([
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({ ok: z.literal(false), code: z.enum(CHAT_ACK_CODES) }),
]);
export type ChatAck = z.infer<typeof chatAckSchema>;

/** What `buildOpenApiDocument` adds to `components.schemas`: the union and each member by name. */
export const CHAT_EVENT_COMPONENTS: Record<string, z.ZodType> = {
  ChatReady: chatReadySchema,
  ChatRefusal: chatRefusalSchema,
  ChatAck: chatAckSchema,
  ChatEvent: chatEventSchema,
  ChatMessageCreatedEvent,
  ChatMessageUpdatedEvent,
  ChatMessageDeletedEvent,
  ChatReactionChangedEvent,
  ChatPinChangedEvent,
  ChatReadUpdatedEvent,
  ChatConversationCreatedEvent,
  ChatConversationUpdatedEvent,
  ChatConversationRemovedEvent,
  ChatUnreadChangedEvent,
  ChatTypingEvent,
  ChatPresenceEvent,
};
