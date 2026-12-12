import { CHAT_EVENT_COMPONENTS, CHAT_EVENT_TYPES, chatEventSchema } from './chat-events';

describe('chat events', () => {
  const memberTypes = chatEventSchema.options.map((member) => member.shape.type.value as string);

  it('has exactly one union member for every event type', () => {
    for (const type of CHAT_EVENT_TYPES) {
      expect(memberTypes.filter((member) => member === type)).toHaveLength(1);
    }
  });

  it('has no union member that is not a listed event type', () => {
    expect([...memberTypes].sort()).toEqual([...CHAT_EVENT_TYPES].sort());
  });

  it('documents the union and every member as a component', () => {
    expect(Object.keys(CHAT_EVENT_COMPONENTS)).toHaveLength(CHAT_EVENT_TYPES.length + 1);
    expect(CHAT_EVENT_COMPONENTS.ChatEvent).toBe(chatEventSchema);
  });

  it('refuses an event with a member the schema does not know', () => {
    const parsed = chatEventSchema.safeParse({ type: 'conversation.removed', conversation_id: null, data: { extra: 1 } });
    expect(parsed.success).toBe(false);
  });
});
