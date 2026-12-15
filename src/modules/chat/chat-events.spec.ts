import { CHAT_EVENT_COMPONENTS, CHAT_EVENT_TYPES, chatAckSchema, chatEventSchema, chatReadySchema, chatRefusalSchema } from './chat-events';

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

  it('documents the union, every member, and the handshake and acknowledgement messages as components', () => {
    // The union, one per event, and ChatReady, ChatRefusal and ChatAck.
    expect(Object.keys(CHAT_EVENT_COMPONENTS)).toHaveLength(CHAT_EVENT_TYPES.length + 4);
    expect(CHAT_EVENT_COMPONENTS.ChatEvent).toBe(chatEventSchema);
    expect(CHAT_EVENT_COMPONENTS.ChatReady).toBe(chatReadySchema);
    expect(CHAT_EVENT_COMPONENTS.ChatRefusal).toBe(chatRefusalSchema);
    expect(CHAT_EVENT_COMPONENTS.ChatAck).toBe(chatAckSchema);
  });

  it('accepts every answer the socket sends, and refuses a refusal or an ack with a code it does not know', () => {
    for (const code of ['unauthorized', 'forbidden', 'token_expired', 'revoked', 'unavailable']) {
      expect(chatRefusalSchema.safeParse({ code }).success).toBe(true);
    }
    expect(chatRefusalSchema.safeParse({ code: 'invalid' }).success).toBe(false);
    expect(chatAckSchema.safeParse({ ok: true }).success).toBe(true);
    for (const code of ['invalid', 'forbidden', 'unauthorized', 'unavailable']) {
      expect(chatAckSchema.safeParse({ ok: false, code }).success).toBe(true);
    }
    expect(chatAckSchema.safeParse({ ok: false }).success).toBe(false);
    expect(chatReadySchema.safeParse({ user_id: '0190b1c2-0000-7000-8000-000000000000' }).success).toBe(true);
  });

  it('refuses an event with a member the schema does not know', () => {
    const parsed = chatEventSchema.safeParse({ type: 'conversation.removed', conversation_id: null, data: { extra: 1 } });
    expect(parsed.success).toBe(false);
  });
});
