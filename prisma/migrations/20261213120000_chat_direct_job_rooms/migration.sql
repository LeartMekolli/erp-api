-- A workshop the customer picked holds its job before the order line knows its group: the line is made,
-- the job is started and handed over (the assignment is inserted as accepted), and only then is the
-- group written onto the line. `chat_partner_conversation` on job_assignment finds no order at that
-- moment, so the group's arrival on a line or an assembly part makes the room for every partner that
-- already holds a job of it.
CREATE OR REPLACE FUNCTION chat_partner_conversation_for_group() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  found_order uuid;
BEGIN
  IF TG_TABLE_NAME = 'order_line' THEN
    found_order := NEW.order_id;
  ELSE
    SELECT l.order_id INTO found_order
    FROM order_line l
    WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.line_id;
  END IF;

  IF found_order IS NOT NULL THEN
    INSERT INTO chat_conversation (id, tenant_id, kind, order_id, partner_id)
    SELECT DISTINCT ON (a.partner_id) gen_random_uuid(), a.tenant_id, 'order_partner', found_order, a.partner_id
    FROM job_assignment a
    WHERE a.tenant_id = NEW.tenant_id AND a.group_id = NEW.group_id AND a.status IN ('accepted', 'replaced')
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER chat_partner_conversation_for_line
  AFTER INSERT OR UPDATE OF group_id ON order_line
  FOR EACH ROW WHEN (NEW.group_id IS NOT NULL)
  EXECUTE FUNCTION chat_partner_conversation_for_group();

CREATE TRIGGER chat_partner_conversation_for_part
  AFTER INSERT OR UPDATE OF group_id ON order_line_part
  FOR EACH ROW WHEN (NEW.group_id IS NOT NULL)
  EXECUTE FUNCTION chat_partner_conversation_for_group();

-- Backfill the picked workshops' rooms missed since the chat migration. Row-level security is forced even
-- for the table owner, so each tenant is set in turn, as inTenant does.
DO $$
DECLARE
  t uuid;
BEGIN
  FOR t IN SELECT id FROM tenant LOOP
    PERFORM set_config('app.current_tenant_id', t::text, true);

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
  END LOOP;
  PERFORM set_config('app.current_tenant_id', '', true);
END;
$$;
