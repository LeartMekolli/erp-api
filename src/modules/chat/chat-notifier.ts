import { Injectable } from '@nestjs/common';

/**
 * What happens after a message is stored and its events are published: mention notices, the inbox notice for an
 * outsider's message and the delayed unread email. Task 10 replaces this class with the real one; until then it does
 * nothing, so sending and editing already call the seam.
 *
 * Both methods run after the transaction commits and must not fail the request: `MessagesService` logs what they throw.
 */
@Injectable()
export class ChatNotifier {
  /** A message was just created (by a user, never a system line). */
  afterSend(tenantId: string, messageId: string): Promise<void> {
    void tenantId;
    void messageId;
    return Promise.resolve();
  }

  /** A message was edited. `addedUserIds` are the users its new body mentions that the old one did not: only they are notified. */
  afterEdit(tenantId: string, messageId: string, addedUserIds: string[]): Promise<void> {
    void tenantId;
    void messageId;
    void addedUserIds;
    return Promise.resolve();
  }
}
