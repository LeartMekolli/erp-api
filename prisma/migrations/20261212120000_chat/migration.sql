-- AlterTable
ALTER TABLE "app_user" ADD COLUMN "last_seen_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "chat_conversation" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL DEFAULT (current_setting('app.current_tenant_id'::text))::uuid,
    "kind" TEXT NOT NULL,
    "order_id" UUID,
    "partner_id" UUID,
    "title" TEXT,
    "direct_key" TEXT,
    "created_by_user_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_message_id" UUID,
    "last_message_at" TIMESTAMP(3),
    "closed_at" TIMESTAMP(3),
    "unanswered_since" TIMESTAMP(3),
    "inbox_notified_at" TIMESTAMP(3),

    CONSTRAINT "chat_conversation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_member" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL DEFAULT (current_setting('app.current_tenant_id'::text))::uuid,
    "conversation_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "added_by_user_id" UUID,
    "joined_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "left_at" TIMESTAMP(3),

    CONSTRAINT "chat_member_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_user_state" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL DEFAULT (current_setting('app.current_tenant_id'::text))::uuid,
    "conversation_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "last_read_message_id" UUID,
    "last_read_at" TIMESTAMP(3),
    "muted_until" TIMESTAMP(3),
    "archived_at" TIMESTAMP(3),
    "following" BOOLEAN NOT NULL DEFAULT false,
    "follow_reason" TEXT,

    CONSTRAINT "chat_user_state_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_message" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL DEFAULT (current_setting('app.current_tenant_id'::text))::uuid,
    "conversation_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "author_user_id" UUID,
    "body" TEXT NOT NULL DEFAULT '',
    "mentions_everyone" BOOLEAN NOT NULL DEFAULT false,
    "reply_to_message_id" UUID,
    "thread_root_id" UUID,
    "thread_reply_count" INTEGER NOT NULL DEFAULT 0,
    "thread_last_reply_at" TIMESTAMP(3),
    "client_message_id" UUID,
    "system_event" TEXT,
    "system_actor_user_id" UUID,
    "system_subject_user_id" UUID,
    "system_old_title" TEXT,
    "system_new_title" TEXT,
    "edited_at" TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "search" tsvector GENERATED ALWAYS AS (to_tsvector('simple', body)) STORED,

    CONSTRAINT "chat_message_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_message_attachment" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL DEFAULT (current_setting('app.current_tenant_id'::text))::uuid,
    "message_id" UUID NOT NULL,
    "file_version_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "chat_message_attachment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_mention" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL DEFAULT (current_setting('app.current_tenant_id'::text))::uuid,
    "message_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,

    CONSTRAINT "chat_mention_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_reaction" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL DEFAULT (current_setting('app.current_tenant_id'::text))::uuid,
    "message_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "emoji" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chat_reaction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_pin" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL DEFAULT (current_setting('app.current_tenant_id'::text))::uuid,
    "conversation_id" UUID NOT NULL,
    "message_id" UUID NOT NULL,
    "pinned_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chat_pin_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_saved" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL DEFAULT (current_setting('app.current_tenant_id'::text))::uuid,
    "user_id" UUID NOT NULL,
    "message_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chat_saved_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_thread_state" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL DEFAULT (current_setting('app.current_tenant_id'::text))::uuid,
    "root_message_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "last_read_message_id" UUID,
    "following" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "chat_thread_state_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "chat_conversation_tenant_id_order_id_idx" ON "chat_conversation"("tenant_id", "order_id");

-- CreateIndex
CREATE UNIQUE INDEX "chat_conversation_tenant_id_id_key" ON "chat_conversation"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "chat_member_tenant_id_user_id_idx" ON "chat_member"("tenant_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "chat_member_conversation_id_user_id_key" ON "chat_member"("conversation_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "chat_member_tenant_id_id_key" ON "chat_member"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "chat_user_state_conversation_id_user_id_key" ON "chat_user_state"("conversation_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "chat_user_state_tenant_id_id_key" ON "chat_user_state"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "chat_message_tenant_id_id_key" ON "chat_message"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "chat_message_author_user_id_client_message_id_key" ON "chat_message"("author_user_id", "client_message_id");

-- CreateIndex
CREATE INDEX "chat_message_tenant_id_conversation_id_thread_root_id_id_idx" ON "chat_message"("tenant_id", "conversation_id", "thread_root_id", "id");

-- CreateIndex
CREATE INDEX "chat_message_attachment_tenant_id_file_version_id_idx" ON "chat_message_attachment"("tenant_id", "file_version_id");

-- CreateIndex
CREATE UNIQUE INDEX "chat_message_attachment_message_id_position_key" ON "chat_message_attachment"("message_id", "position");

-- CreateIndex
CREATE UNIQUE INDEX "chat_message_attachment_message_id_file_version_id_key" ON "chat_message_attachment"("message_id", "file_version_id");

-- CreateIndex
CREATE INDEX "chat_mention_tenant_id_user_id_idx" ON "chat_mention"("tenant_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "chat_mention_message_id_user_id_key" ON "chat_mention"("message_id", "user_id");

-- CreateIndex
CREATE INDEX "chat_reaction_tenant_id_user_id_idx" ON "chat_reaction"("tenant_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "chat_reaction_message_id_user_id_emoji_key" ON "chat_reaction"("message_id", "user_id", "emoji");

-- CreateIndex
CREATE UNIQUE INDEX "chat_pin_message_id_key" ON "chat_pin"("message_id");

-- CreateIndex
CREATE INDEX "chat_pin_tenant_id_conversation_id_idx" ON "chat_pin"("tenant_id", "conversation_id");

-- CreateIndex
CREATE INDEX "chat_saved_tenant_id_message_id_idx" ON "chat_saved"("tenant_id", "message_id");

-- CreateIndex
CREATE UNIQUE INDEX "chat_saved_user_id_message_id_key" ON "chat_saved"("user_id", "message_id");

-- CreateIndex
CREATE INDEX "chat_thread_state_tenant_id_user_id_idx" ON "chat_thread_state"("tenant_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "chat_thread_state_root_message_id_user_id_key" ON "chat_thread_state"("root_message_id", "user_id");

-- AddForeignKey
ALTER TABLE "chat_conversation" ADD CONSTRAINT "chat_conversation_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_conversation" ADD CONSTRAINT "chat_conversation_tenant_id_order_id_fkey" FOREIGN KEY ("tenant_id", "order_id") REFERENCES "order"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_conversation" ADD CONSTRAINT "chat_conversation_tenant_id_partner_id_fkey" FOREIGN KEY ("tenant_id", "partner_id") REFERENCES "partner"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "chat_conversation" ADD CONSTRAINT "chat_conversation_tenant_id_created_by_user_id_fkey" FOREIGN KEY ("tenant_id", "created_by_user_id") REFERENCES "app_user"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "chat_conversation" ADD CONSTRAINT "chat_conversation_tenant_id_last_message_id_fkey" FOREIGN KEY ("tenant_id", "last_message_id") REFERENCES "chat_message"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "chat_member" ADD CONSTRAINT "chat_member_tenant_id_conversation_id_fkey" FOREIGN KEY ("tenant_id", "conversation_id") REFERENCES "chat_conversation"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_member" ADD CONSTRAINT "chat_member_tenant_id_user_id_fkey" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "app_user"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "chat_member" ADD CONSTRAINT "chat_member_tenant_id_added_by_user_id_fkey" FOREIGN KEY ("tenant_id", "added_by_user_id") REFERENCES "app_user"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "chat_user_state" ADD CONSTRAINT "chat_user_state_tenant_id_conversation_id_fkey" FOREIGN KEY ("tenant_id", "conversation_id") REFERENCES "chat_conversation"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_user_state" ADD CONSTRAINT "chat_user_state_tenant_id_user_id_fkey" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "app_user"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "chat_user_state" ADD CONSTRAINT "chat_user_state_tenant_id_last_read_message_id_fkey" FOREIGN KEY ("tenant_id", "last_read_message_id") REFERENCES "chat_message"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "chat_message" ADD CONSTRAINT "chat_message_tenant_id_conversation_id_fkey" FOREIGN KEY ("tenant_id", "conversation_id") REFERENCES "chat_conversation"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_message" ADD CONSTRAINT "chat_message_tenant_id_author_user_id_fkey" FOREIGN KEY ("tenant_id", "author_user_id") REFERENCES "app_user"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "chat_message" ADD CONSTRAINT "chat_message_tenant_id_system_actor_user_id_fkey" FOREIGN KEY ("tenant_id", "system_actor_user_id") REFERENCES "app_user"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "chat_message" ADD CONSTRAINT "chat_message_tenant_id_system_subject_user_id_fkey" FOREIGN KEY ("tenant_id", "system_subject_user_id") REFERENCES "app_user"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "chat_message" ADD CONSTRAINT "chat_message_tenant_id_reply_to_message_id_fkey" FOREIGN KEY ("tenant_id", "reply_to_message_id") REFERENCES "chat_message"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "chat_message" ADD CONSTRAINT "chat_message_tenant_id_thread_root_id_fkey" FOREIGN KEY ("tenant_id", "thread_root_id") REFERENCES "chat_message"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "chat_message_attachment" ADD CONSTRAINT "chat_message_attachment_tenant_id_message_id_fkey" FOREIGN KEY ("tenant_id", "message_id") REFERENCES "chat_message"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_message_attachment" ADD CONSTRAINT "chat_message_attachment_tenant_id_file_version_id_fkey" FOREIGN KEY ("tenant_id", "file_version_id") REFERENCES "file_version"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "chat_mention" ADD CONSTRAINT "chat_mention_tenant_id_message_id_fkey" FOREIGN KEY ("tenant_id", "message_id") REFERENCES "chat_message"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_mention" ADD CONSTRAINT "chat_mention_tenant_id_user_id_fkey" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "app_user"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "chat_reaction" ADD CONSTRAINT "chat_reaction_tenant_id_message_id_fkey" FOREIGN KEY ("tenant_id", "message_id") REFERENCES "chat_message"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_reaction" ADD CONSTRAINT "chat_reaction_tenant_id_user_id_fkey" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "app_user"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "chat_pin" ADD CONSTRAINT "chat_pin_tenant_id_conversation_id_fkey" FOREIGN KEY ("tenant_id", "conversation_id") REFERENCES "chat_conversation"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_pin" ADD CONSTRAINT "chat_pin_tenant_id_message_id_fkey" FOREIGN KEY ("tenant_id", "message_id") REFERENCES "chat_message"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_pin" ADD CONSTRAINT "chat_pin_tenant_id_pinned_by_user_id_fkey" FOREIGN KEY ("tenant_id", "pinned_by_user_id") REFERENCES "app_user"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "chat_saved" ADD CONSTRAINT "chat_saved_tenant_id_user_id_fkey" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "app_user"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "chat_saved" ADD CONSTRAINT "chat_saved_tenant_id_message_id_fkey" FOREIGN KEY ("tenant_id", "message_id") REFERENCES "chat_message"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_thread_state" ADD CONSTRAINT "chat_thread_state_tenant_id_root_message_id_fkey" FOREIGN KEY ("tenant_id", "root_message_id") REFERENCES "chat_message"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_thread_state" ADD CONSTRAINT "chat_thread_state_tenant_id_user_id_fkey" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "app_user"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "chat_thread_state" ADD CONSTRAINT "chat_thread_state_tenant_id_last_read_message_id_fkey" FOREIGN KEY ("tenant_id", "last_read_message_id") REFERENCES "chat_message"("tenant_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- Every key that is not a cascade is checked at commit (added by hand: Prisma cannot express it and
-- ignores it). Deleting a tenant removes users, orders, partners and messages in an order of its own;
-- checked immediately, a user or a last message could be reached before the rows that name it are gone.

-- Tenant-owned (src/database/rls.sql.md).
ALTER TABLE chat_conversation ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_conversation FORCE ROW LEVEL SECURITY;

CREATE POLICY chat_conversation_isolation ON chat_conversation
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

ALTER TABLE chat_conversation
  ALTER COLUMN tenant_id SET DEFAULT (current_setting('app.current_tenant_id'::text))::uuid;

ALTER TABLE chat_member ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_member FORCE ROW LEVEL SECURITY;

CREATE POLICY chat_member_isolation ON chat_member
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

ALTER TABLE chat_member
  ALTER COLUMN tenant_id SET DEFAULT (current_setting('app.current_tenant_id'::text))::uuid;

ALTER TABLE chat_user_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_user_state FORCE ROW LEVEL SECURITY;

CREATE POLICY chat_user_state_isolation ON chat_user_state
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

ALTER TABLE chat_user_state
  ALTER COLUMN tenant_id SET DEFAULT (current_setting('app.current_tenant_id'::text))::uuid;

ALTER TABLE chat_message ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_message FORCE ROW LEVEL SECURITY;

CREATE POLICY chat_message_isolation ON chat_message
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

ALTER TABLE chat_message
  ALTER COLUMN tenant_id SET DEFAULT (current_setting('app.current_tenant_id'::text))::uuid;

ALTER TABLE chat_message_attachment ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_message_attachment FORCE ROW LEVEL SECURITY;

CREATE POLICY chat_message_attachment_isolation ON chat_message_attachment
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

ALTER TABLE chat_message_attachment
  ALTER COLUMN tenant_id SET DEFAULT (current_setting('app.current_tenant_id'::text))::uuid;

ALTER TABLE chat_mention ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_mention FORCE ROW LEVEL SECURITY;

CREATE POLICY chat_mention_isolation ON chat_mention
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

ALTER TABLE chat_mention
  ALTER COLUMN tenant_id SET DEFAULT (current_setting('app.current_tenant_id'::text))::uuid;

ALTER TABLE chat_reaction ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_reaction FORCE ROW LEVEL SECURITY;

CREATE POLICY chat_reaction_isolation ON chat_reaction
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

ALTER TABLE chat_reaction
  ALTER COLUMN tenant_id SET DEFAULT (current_setting('app.current_tenant_id'::text))::uuid;

ALTER TABLE chat_pin ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_pin FORCE ROW LEVEL SECURITY;

CREATE POLICY chat_pin_isolation ON chat_pin
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

ALTER TABLE chat_pin
  ALTER COLUMN tenant_id SET DEFAULT (current_setting('app.current_tenant_id'::text))::uuid;

ALTER TABLE chat_saved ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_saved FORCE ROW LEVEL SECURITY;

CREATE POLICY chat_saved_isolation ON chat_saved
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

ALTER TABLE chat_saved
  ALTER COLUMN tenant_id SET DEFAULT (current_setting('app.current_tenant_id'::text))::uuid;

ALTER TABLE chat_thread_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_thread_state FORCE ROW LEVEL SECURITY;

CREATE POLICY chat_thread_state_isolation ON chat_thread_state
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

ALTER TABLE chat_thread_state
  ALTER COLUMN tenant_id SET DEFAULT (current_setting('app.current_tenant_id'::text))::uuid;

-- What Prisma's schema cannot hold, kept here (as the lower(name) indexes are).
-- One team room and one customer room per order, one partner room per order and partner, one direct
-- room per pair of people.
CREATE UNIQUE INDEX chat_conversation_order_kind_key ON chat_conversation (tenant_id, order_id, kind)
  WHERE kind IN ('order_team', 'order_customer');
CREATE UNIQUE INDEX chat_conversation_order_partner_key ON chat_conversation (tenant_id, order_id, partner_id)
  WHERE kind = 'order_partner';
CREATE UNIQUE INDEX chat_conversation_direct_key_key ON chat_conversation (tenant_id, direct_key)
  WHERE kind = 'direct';

-- A room names what makes it that kind of room; a message has at most 10 attachments, counted from 0.
ALTER TABLE chat_conversation
  ADD CONSTRAINT chat_conversation_kind_valid CHECK (kind IN ('order_team', 'order_customer', 'order_partner', 'direct', 'group')),
  ADD CONSTRAINT chat_conversation_order_has_order CHECK (kind NOT IN ('order_team', 'order_customer', 'order_partner') OR order_id IS NOT NULL),
  ADD CONSTRAINT chat_conversation_partner_has_partner CHECK (kind <> 'order_partner' OR partner_id IS NOT NULL),
  ADD CONSTRAINT chat_conversation_direct_has_key CHECK (kind <> 'direct' OR direct_key IS NOT NULL),
  ADD CONSTRAINT chat_conversation_group_has_title CHECK (kind <> 'group' OR title IS NOT NULL);

ALTER TABLE chat_message
  ADD CONSTRAINT chat_message_kind_valid CHECK (kind IN ('user', 'system'));

ALTER TABLE chat_message_attachment
  ADD CONSTRAINT chat_message_attachment_position_valid CHECK (position BETWEEN 0 AND 9);

-- Full-text search over the generated column `search` (to_tsvector('simple', body), above).
CREATE INDEX chat_message_search_idx ON chat_message USING GIN (search);

-- The order rooms are made by the database, so no writer of orders or jobs can forget them. Both run as
-- the caller, inside its tenant setting, and never fail the write that fired them.
-- Ids come from gen_random_uuid(): Postgres 16 has no uuidv7() (the application's ids are v7).
CREATE OR REPLACE FUNCTION chat_order_conversations() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
  INSERT INTO chat_conversation (id, tenant_id, kind, order_id)
  SELECT gen_random_uuid(), NEW.tenant_id, k.kind, NEW.id
  FROM (VALUES ('order_team'), ('order_customer')) AS k(kind)
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;

CREATE TRIGGER chat_order_conversations
  AFTER INSERT ON "order"
  FOR EACH ROW EXECUTE FUNCTION chat_order_conversations();

-- A partner gets a room on an order from the moment it accepts a job of it: the line's own group, or an
-- assembly part's. A job that belongs to no order (in-house work, say) makes none.
CREATE OR REPLACE FUNCTION chat_partner_conversation() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  found_order uuid;
BEGIN
  SELECT l.order_id INTO found_order
  FROM order_line l
  WHERE l.tenant_id = NEW.tenant_id AND l.group_id = NEW.group_id;

  IF found_order IS NULL THEN
    SELECT l.order_id INTO found_order
    FROM order_line_part p
    JOIN order_line l ON l.tenant_id = p.tenant_id AND l.id = p.line_id
    WHERE p.tenant_id = NEW.tenant_id AND p.group_id = NEW.group_id;
  END IF;

  IF found_order IS NOT NULL THEN
    INSERT INTO chat_conversation (id, tenant_id, kind, order_id, partner_id)
    VALUES (gen_random_uuid(), NEW.tenant_id, 'order_partner', found_order, NEW.partner_id)
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER chat_partner_conversation
  AFTER INSERT OR UPDATE OF status ON job_assignment
  FOR EACH ROW WHEN (NEW.status = 'accepted')
  EXECUTE FUNCTION chat_partner_conversation();

-- Backfill and the new permissions, for the workspaces that exist. Row-level security is forced even for
-- the table owner, so each tenant is set in turn, as inTenant does.
DO $$
DECLARE
  t uuid;
BEGIN
  FOR t IN SELECT id FROM tenant LOOP
    PERFORM set_config('app.current_tenant_id', t::text, true);

    INSERT INTO chat_conversation (id, tenant_id, kind, order_id)
    SELECT gen_random_uuid(), o.tenant_id, k.kind, o.id
    FROM "order" o
    CROSS JOIN (VALUES ('order_team'), ('order_customer')) AS k(kind)
    ON CONFLICT DO NOTHING;

    -- A partner room for every order a partner took a job of, still held or handed on.
    INSERT INTO chat_conversation (id, tenant_id, kind, order_id, partner_id)
    SELECT gen_random_uuid(), x.tenant_id, 'order_partner', x.order_id, x.partner_id
    FROM (
      SELECT a.tenant_id, l.order_id, a.partner_id
      FROM job_assignment a
      JOIN order_line l ON l.tenant_id = a.tenant_id AND l.group_id = a.group_id
      WHERE a.status IN ('accepted', 'replaced')
      UNION
      SELECT a.tenant_id, l.order_id, a.partner_id
      FROM job_assignment a
      JOIN order_line_part p ON p.tenant_id = a.tenant_id AND p.group_id = a.group_id
      JOIN order_line l ON l.tenant_id = p.tenant_id AND l.id = p.line_id
      WHERE a.status IN ('accepted', 'replaced')
    ) AS x
    ON CONFLICT DO NOTHING;

    INSERT INTO role_permission (tenant_id, role_id, permission)
    SELECT r.tenant_id, r.id, 'chat.moderate'
    FROM role r
    WHERE r.is_system AND r.name = 'owner'
    ON CONFLICT DO NOTHING;

    INSERT INTO role_permission (tenant_id, role_id, permission)
    SELECT r.tenant_id, r.id, 'chat.inbox'
    FROM role r
    WHERE r.is_system AND r.name = 'owner'
    ON CONFLICT DO NOTHING;
  END LOOP;

  PERFORM set_config('app.current_tenant_id', '', true);
END
$$;
