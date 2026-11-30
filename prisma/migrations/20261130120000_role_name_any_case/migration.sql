-- Hand-written: a role name is unique per workspace regardless of case, as skill names are.
-- A workspace that already has two names differing only in case stops the index build, which names the key.
DROP INDEX "role_tenant_id_name_key";
CREATE UNIQUE INDEX role_tenant_id_lower_name_key ON role (tenant_id, lower(name));
