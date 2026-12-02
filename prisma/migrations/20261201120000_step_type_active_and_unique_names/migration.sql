-- Hand-written. A step type can be turned off, and defect and step type names are unique per workspace
-- regardless of case, as role and skill names are.
-- Rows whose name only differs in case from an older row (lower id) of the same workspace are renamed
-- "<name> (2)", "<name> (3)"... so the unique index can be built. Keys don't change.

-- AlterTable
ALTER TABLE "step_type" ADD COLUMN "active" BOOLEAN NOT NULL DEFAULT true;

-- Row-level security is forced even for the table owner, so each tenant is set in turn, as inTenant does.
DO $$
DECLARE
  t uuid;
  r record;
  n int;
  candidate text;
BEGIN
  FOR t IN SELECT id FROM tenant LOOP
    PERFORM set_config('app.current_tenant_id', t::text, true);
    FOR r IN SELECT d.id, d.name FROM defect d
      WHERE EXISTS (SELECT 1 FROM defect o WHERE o.tenant_id = d.tenant_id AND lower(o.name) = lower(d.name) AND o.id < d.id)
      ORDER BY d.id LOOP
      n := 2;
      LOOP
        candidate := r.name || ' (' || n || ')';
        EXIT WHEN NOT EXISTS (SELECT 1 FROM defect WHERE lower(name) = lower(candidate));
        n := n + 1;
      END LOOP;
      UPDATE defect SET name = candidate WHERE id = r.id;
    END LOOP;
  END LOOP;
  PERFORM set_config('app.current_tenant_id', '', true);
END
$$;

DO $$
DECLARE
  t uuid;
  r record;
  n int;
  candidate text;
BEGIN
  FOR t IN SELECT id FROM tenant LOOP
    PERFORM set_config('app.current_tenant_id', t::text, true);
    FOR r IN SELECT s.id, s.name FROM step_type s
      WHERE EXISTS (SELECT 1 FROM step_type o WHERE o.tenant_id = s.tenant_id AND lower(o.name) = lower(s.name) AND o.id < s.id)
      ORDER BY s.id LOOP
      n := 2;
      LOOP
        candidate := r.name || ' (' || n || ')';
        EXIT WHEN NOT EXISTS (SELECT 1 FROM step_type WHERE lower(name) = lower(candidate));
        n := n + 1;
      END LOOP;
      UPDATE step_type SET name = candidate WHERE id = r.id;
    END LOOP;
  END LOOP;
  PERFORM set_config('app.current_tenant_id', '', true);
END
$$;

CREATE UNIQUE INDEX defect_tenant_id_lower_name_key ON defect (tenant_id, lower(name));
CREATE UNIQUE INDEX step_type_tenant_id_lower_name_key ON step_type (tenant_id, lower(name));
