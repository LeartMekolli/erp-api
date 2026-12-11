-- A named size has a name beside its key: `product.sizing.sizes[]` gains `name`, and a placed line's or
-- part's `picks.size` copies it. Existing sizes are named after their key, which is all they showed so far.
-- Row-level security is forced even for the table owner, so each tenant is set in turn, as inTenant does.
DO $$
DECLARE
  t uuid;
BEGIN
  FOR t IN SELECT id FROM tenant LOOP
    PERFORM set_config('app.current_tenant_id', t::text, true);

    UPDATE product
    SET sizing = jsonb_set(
      sizing,
      '{sizes}',
      (
        SELECT jsonb_agg(CASE WHEN size ? 'name' THEN size ELSE size || jsonb_build_object('name', size->>'key') END ORDER BY position)
        FROM jsonb_array_elements(sizing->'sizes') WITH ORDINALITY AS sizes(size, position)
      )
    )
    WHERE sizing->>'mode' = 'named';

    UPDATE order_line
    SET picks = jsonb_set(picks, '{size,name}', picks->'size'->'named')
    WHERE jsonb_typeof(picks->'size') = 'object' AND picks->'size' ? 'named' AND NOT picks->'size' ? 'name';

    UPDATE order_line_part
    SET picks = jsonb_set(picks, '{size,name}', picks->'size'->'named')
    WHERE jsonb_typeof(picks->'size') = 'object' AND picks->'size' ? 'named' AND NOT picks->'size' ? 'name';
  END LOOP;

  PERFORM set_config('app.current_tenant_id', '', true);
END
$$;
