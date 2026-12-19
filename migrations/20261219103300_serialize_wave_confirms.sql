create or replace function public.confirm_dispatch_wave(
  p_drill_id uuid, p_hazard_id uuid, p_expected_state_version bigint, p_idempotency_key text, p_plan_json jsonb
) returns jsonb
language sql volatile security invoker set search_path = pg_catalog, public
as $$
  select pg_advisory_xact_lock(hashtextextended(d.id::text, 0))
  from public.drills d where d.id = p_drill_id;
  select private.confirm_dispatch_wave(p_drill_id, p_hazard_id, p_expected_state_version, p_idempotency_key, p_plan_json)
$$;
