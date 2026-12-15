import type { ChatMessageView } from './chat-response';

export const SYSTEM_EVENTS = ['group_created', 'renamed', 'member_added', 'member_removed', 'member_left'] as const;
export type SystemEvent = (typeof SYSTEM_EVENTS)[number];

/** What a system line is about: who did it, to whom, and for a rename the titles. */
export interface SystemFields {
  actorUserId?: string;
  subjectUserId?: string;
  oldTitle?: string;
  newTitle?: string;
}

/** The names a system line shows. Null is a person who no longer exists. */
export interface SystemNames {
  actor: string | null;
  subject: string | null;
  oldTitle: string | null;
  newTitle: string | null;
}

/**
 * One plain sentence for a system line, for a conversation's `last_message.preview`. The line itself carries only
 * its `system` fields: clients word it in their own language.
 */
export function systemText(event: SystemEvent, names: SystemNames): string {
  const actor = names.actor ?? 'Someone';
  const subject = names.subject ?? 'someone';
  switch (event) {
    case 'group_created':
      return `${actor} created the group`;
    case 'renamed':
      return `${actor} renamed the group to ${names.newTitle ?? ''}`.trim();
    case 'member_added':
      return `${actor} added ${subject}`;
    case 'member_removed':
      return `${actor} removed ${subject}`;
    case 'member_left':
      return `${subject === 'someone' ? actor : subject} left the group`;
  }
}

/** A system line as a message: no author, no body, and every reader sees the same. */
export function systemMessageView(
  message: { id: string; conversationId: string; createdAt: Date },
  event: SystemEvent,
  names: SystemNames,
): ChatMessageView {
  return {
    id: message.id,
    conversation_id: message.conversationId,
    kind: 'system',
    author: null,
    body: '',
    mentions: [],
    mentions_everyone: false,
    references: [],
    attachments: [],
    reply_to: null,
    thread_root_id: null,
    thread: null,
    reactions: [],
    pinned: false,
    saved: false,
    seen_count: 0,
    system: {
      event,
      actor_name: names.actor,
      subject_name: names.subject,
      old_title: names.oldTitle,
      new_title: names.newTitle,
    },
    client_message_id: null,
    edited_at: null,
    deleted_at: null,
    created_at: message.createdAt.toISOString(),
  };
}
