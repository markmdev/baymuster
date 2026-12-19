create or replace function private.start_live_drill() returns jsonb
language plpgsql volatile security definer set search_path = pg_catalog, public, extensions
as $$
declare
  v_uid text := auth.uid();
  v_drill_id uuid;
begin
  if v_uid is null then
    raise exception 'SIGN_IN_REQUIRED' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('public.start_live_drill', 0));
  if (select count(*) from public.drills where expires_at > now() and not is_public_replay) >= 2000 then
    return jsonb_build_object('ok', false, 'code', 'DRILL_CAPACITY', 'detail', 'Too many live drills right now.');
  end if;
  if (select count(*) from public.drills where created_by = v_uid and expires_at > now()) >= 5 then
    return jsonb_build_object('ok', false, 'code', 'DRILL_LIMIT', 'detail', 'Five live drills per session. Reuse one or wait for it to expire.');
  end if;

  insert into public.drills (title, fixture_version, created_by)
  values ('Sonoma tabletop drill', 'sonoma-2026-12-08', v_uid)
  returning id into v_drill_id;
  perform private.seed_drill(v_drill_id);
  insert into public.drill_memberships (drill_id, user_id, role) values (v_drill_id, v_uid, 'dispatch_lead');

  return jsonb_build_object('ok', true, 'drill_id', v_drill_id,
    'hazard_id', (select id from public.hazard_zones where drill_id = v_drill_id and is_active));
end;
$$;

alter table public.drill_invites alter column expires_at drop default;

create or replace function private.create_drill_invite(p_drill_id uuid, p_role text, p_shelter_id uuid, p_household_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = pg_catalog, public, extensions
as $$
declare
  v_limit constant int := 50;
  v_token text := encode(uuid_send(gen_random_uuid()), 'hex') || encode(uuid_send(gen_random_uuid()), 'hex');
  v_expires timestamptz;
  v_id uuid;
begin
  perform private.require_lead(p_drill_id);
  if p_role is null or p_role not in ('shelter_supervisor', 'resident') then
    return jsonb_build_object('ok', false, 'code', 'INVALID_ROLE');
  end if;
  if p_role = 'shelter_supervisor' and not exists (select 1 from public.shelters where drill_id = p_drill_id and id = p_shelter_id) then
    return jsonb_build_object('ok', false, 'code', 'UNKNOWN_SHELTER');
  end if;
  if p_role = 'resident' and not exists (select 1 from public.household_registry where drill_id = p_drill_id and id = p_household_id) then
    return jsonb_build_object('ok', false, 'code', 'UNKNOWN_HOUSEHOLD');
  end if;
  select least(expires_at, now() + interval '2 hours') into v_expires
  from public.drills where id = p_drill_id for no key update;
  if (select count(*) from public.drill_invites where drill_id = p_drill_id) >= v_limit then
    return jsonb_build_object('ok', false, 'code', 'INVITE_LIMIT',
      'detail', format('All %s links for this drill have been issued. Unused links still work until they expire.', v_limit));
  end if;

  insert into public.drill_invites (drill_id, role, shelter_id, household_id, token_hash, created_by, expires_at)
  values (p_drill_id, p_role,
    case when p_role = 'shelter_supervisor' then p_shelter_id end,
    case when p_role = 'resident' then p_household_id end,
    sha256(convert_to(v_token, 'UTF8')), auth.uid(), v_expires)
  returning id into v_id;
  return jsonb_build_object('ok', true, 'id', v_id, 'token', v_token, 'expires_at', v_expires);
end;
$$;
