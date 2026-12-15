-- Queries by thread root alone (thread, unread replies, latest replies, participants) cannot use the tenant, conversation and root index well.
CREATE INDEX "chat_message_thread_root_id_id_idx" ON "chat_message"("thread_root_id", "id");
