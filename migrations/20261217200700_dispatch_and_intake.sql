create function private.wave_result(p_drill_id uuid, p_wave_id uuid, p_replayed boolean) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, extensions
as $$
  select jsonb_build_object(
    'ok', true, 'replayed', p_replayed, 'wave_id', w.id, 'idempotency_key', w.idempotency_key,
    'state_version', d.state_version,
    'assignments', coalesce((
      select jsonb_agg(jsonb_build_object(
        'assignment_id', a.id, 'household_id', a.household_id, 'shelter_id', a.shelter_id,
        'intake_token', a.intake_token, 'status', a.status, 'distance_m', round(a.distance_meters::numeric, 1),
        'diverted_from_shelter_id', a.diverted_from_shelter_id,
        'slot_ids', (select jsonb_agg(r.resource_slot_id order by r.resource_slot_id)
          from public.resource_reservations r where r.drill_id = a.drill_id and r.assignment_id = a.id))
        order by a.household_id)
      from public.dispatch_assignments a where a.drill_id = w.drill_id and a.wave_id = w.id), '[]'))
  from public.dispatch_waves w join public.drills d on d.id = w.drill_id
  where w.drill_id = p_drill_id and w.id = p_wave_id
$$;

create function private.confirm_dispatch_wave(
  p_drill_id uuid, p_hazard_id uuid, p_expected_state_version bigint, p_idempotency_key text, p_plan jsonb
) returns jsonb
language plpgsql volatile security definer set search_path = pg_catalog, public, extensions
as $$
declare
  v_uid text := auth.uid();
  v_hz public.hazard_zones;
  v_wave_id uuid;
  v_item jsonb;
  v_household public.household_registry;
  v_shelter public.shelters;
  v_slot_ids uuid[];
  v_slot_kinds text[];
  v_assignment_id uuid;
  v_current text;
  v_constraint text;
  v_bumped bigint;
  v_diverted uuid;
  v_held_for text[];
begin
  perform private.require_lead(p_drill_id);
  if p_idempotency_key is null or char_length(p_idempotency_key) not between 8 and 80 then
    return jsonb_build_object('ok', false, 'code', 'INVALID_IDEMPOTENCY_KEY');
  end if;

  select id into v_wave_id from public.dispatch_waves where drill_id = p_drill_id and idempotency_key = p_idempotency_key;
  if v_wave_id is not null then
    return private.wave_result(p_drill_id, v_wave_id, true);
  end if;

  select * into v_hz from public.hazard_zones where drill_id = p_drill_id and id = p_hazard_id and is_active;
  if v_hz.id is null then
    return jsonb_build_object('ok', false, 'code', 'STALE_STATE_VERSION', 'detail', 'That hazard perimeter is no longer active.',
      'current_state_version', (select state_version from public.drills where id = p_drill_id));
  end if;
  if jsonb_typeof(p_plan) <> 'array' or jsonb_array_length(p_plan) = 0 or jsonb_array_length(p_plan) > 200 then
    return jsonb_build_object('ok', false, 'code', 'INVALID_PLAN', 'detail', 'A wave holds 1–200 placements.');
  end if;
  if (select count(*) from jsonb_array_elements(p_plan) i, jsonb_array_elements_text(i -> 'slot_ids') s)
     <> (select count(distinct s) from jsonb_array_elements(p_plan) i, jsonb_array_elements_text(i -> 'slot_ids') s)
     or (select count(*) from jsonb_array_elements(p_plan))
     <> (select count(distinct i ->> 'household_id') from jsonb_array_elements(p_plan) i) then
    return jsonb_build_object('ok', false, 'code', 'INVALID_PLAN', 'detail', 'A slot or household appears twice.');
  end if;

  for v_item in select value from jsonb_array_elements(p_plan) loop
    select * into v_household from public.household_registry
     where drill_id = p_drill_id and id = (v_item ->> 'household_id')::uuid;
    select * into v_shelter from public.shelters
     where drill_id = p_drill_id and id = (v_item ->> 'shelter_id')::uuid;
    if v_household.id is null or v_shelter.id is null then
      return jsonb_build_object('ok', false, 'code', 'INVALID_PLAN', 'detail', 'Unknown household or shelter for this drill.');
    end if;
    v_diverted := nullif(v_item ->> 'diverted_from_shelter_id', '')::uuid;
    if v_diverted is not null and not exists (select 1 from public.shelters where drill_id = p_drill_id and id = v_diverted) then
      return jsonb_build_object('ok', false, 'code', 'INVALID_PLAN', 'detail', 'Unknown diverted-from shelter for this drill.');
    end if;
    if jsonb_typeof(coalesce(v_item -> 'held_for', '[]')) <> 'array' or exists (
      select 1 from jsonb_array_elements_text(coalesce(v_item -> 'held_for', '[]')) r(case_ref)
       where v_diverted is null
          or not exists (select 1 from public.household_registry h where h.drill_id = p_drill_id and h.case_ref = r.case_ref)
    ) then
      return jsonb_build_object('ok', false, 'code', 'INVALID_PLAN', 'detail', 'A bay is held only for a household of this drill, by a diverted placement.');
    end if;
    if not st_dwithin(v_household.geog, v_hz.geog, v_hz.buffer_meters) then
      return jsonb_build_object('ok', false, 'code', 'HOUSEHOLD_NOT_IN_HAZARD_AREA', 'household_id', v_household.id);
    end if;
    if v_shelter.status <> 'open' then
      return jsonb_build_object('ok', false, 'code', 'SHELTER_CLOSED', 'shelter_id', v_shelter.id);
    end if;
    if st_dwithin(v_shelter.geog, v_hz.geog, v_hz.buffer_meters) then
      return jsonb_build_object('ok', false, 'code', 'SHELTER_IN_HAZARD_BUFFER', 'shelter_id', v_shelter.id);
    end if;
    select array_agg(r.kind order by r.kind) into v_slot_kinds
    from public.shelter_resource_slots r
    where r.drill_id = p_drill_id and r.shelter_id = v_shelter.id
      and r.id in (select value::uuid from jsonb_array_elements_text(v_item -> 'slot_ids'));
    if v_slot_kinds is null
       or cardinality(v_slot_kinds) <> jsonb_array_length(v_item -> 'slot_ids')
       or v_slot_kinds <> (select array_agg(k order by k) from unnest(v_household.needs) k) then
      return jsonb_build_object('ok', false, 'code', 'INCOMPLETE_BUNDLE', 'household_id', v_household.id,
        'detail', format('Needs %s at one site.', array_to_string(v_household.needs, ' + ')));
    end if;
  end loop;

  begin
    insert into public.dispatch_waves (drill_id, hazard_id, idempotency_key, based_on_state_version, created_by)
    values (p_drill_id, p_hazard_id, p_idempotency_key, p_expected_state_version, v_uid)
    returning id into v_wave_id;

    for v_item in select value from jsonb_array_elements(p_plan) order by value ->> 'household_id' loop
      v_current := v_item ->> 'household_id';
      select * into v_household from public.household_registry where drill_id = p_drill_id and id = v_current::uuid;
      select * into v_shelter from public.shelters where drill_id = p_drill_id and id = (v_item ->> 'shelter_id')::uuid;
      v_diverted := nullif(nullif(v_item ->> 'diverted_from_shelter_id', '')::uuid, v_shelter.id);
      select coalesce(array_agg(distinct r.case_ref order by r.case_ref), '{}') into v_held_for
        from jsonb_array_elements_text(coalesce(v_item -> 'held_for', '[]')) r(case_ref)
       where v_diverted is not null;
      insert into public.dispatch_assignments (drill_id, wave_id, household_id, shelter_id, intake_token,
        distance_meters, diverted_from_shelter_id, held_for, explanation)
      values (p_drill_id, v_wave_id, v_household.id, v_shelter.id, private.new_intake_token(),
        st_distance(v_household.geog, v_shelter.geog), v_diverted, v_held_for,
        left(coalesce(v_item ->> 'explanation', ''), 400))
      returning id into v_assignment_id;
      insert into public.resource_reservations (drill_id, assignment_id, resource_slot_id)
      select p_drill_id, v_assignment_id, s::uuid
      from jsonb_array_elements_text(v_item -> 'slot_ids') s order by s::uuid;
    end loop;

    update public.drills set state_version = state_version + 1
     where id = p_drill_id and state_version = p_expected_state_version
    returning state_version into v_bumped;
    if v_bumped is null then
      raise exception 'STALE_STATE_VERSION' using errcode = 'BM409';
    end if;
  exception
    when exclusion_violation then
      return jsonb_build_object('ok', false, 'code', 'CAPACITY_CONFLICT', 'household_id', v_current,
        'detail', 'Another confirmed wave holds one of these slots. Re-preview to get the current plan.');
    when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      if v_constraint = 'dispatch_waves_drill_id_idempotency_key_key' then
        select id into v_wave_id from public.dispatch_waves where drill_id = p_drill_id and idempotency_key = p_idempotency_key;
        return private.wave_result(p_drill_id, v_wave_id, true);
      elsif v_constraint = 'uq_active_household_placement' then
        return jsonb_build_object('ok', false, 'code', 'HOUSEHOLD_ALREADY_PLACED', 'household_id', v_current);
      end if;
      raise;
    when sqlstate 'BM409' then
      return jsonb_build_object('ok', false, 'code', 'STALE_STATE_VERSION',
        'current_state_version', (select state_version from public.drills where id = p_drill_id));
  end;
  return private.wave_result(p_drill_id, v_wave_id, false);
end;
$$;

create function private.require_intake_access(p_drill_id uuid, p_shelter_id uuid) returns void
language plpgsql stable security definer set search_path = pg_catalog, public, extensions
as $$
begin
  if auth.uid() is null or not exists (
    select 1 from public.drill_memberships m join public.drills d on d.id = m.drill_id
    where m.drill_id = p_drill_id and m.user_id = auth.uid() and d.expires_at > now()
      and (m.role = 'dispatch_lead' or (m.role = 'shelter_supervisor' and m.shelter_id = p_shelter_id))
  ) then
    raise exception 'NOT_THIS_SHELTER' using errcode = '42501';
  end if;
end;
$$;

create function private.list_shelter_intake(p_drill_id uuid, p_shelter_id uuid) returns table (
  assignment_id uuid, intake_token text, shelter_id uuid, required_equipment_tags text[], allocated_slot_labels text[],
  status text, checked_in_at timestamptz, token_expires_at timestamptz)
language plpgsql stable security definer set search_path = pg_catalog, public, extensions
as $$
begin
  perform private.require_intake_access(p_drill_id, p_shelter_id);
  return query
  select a.id, a.intake_token, a.shelter_id, h.needs,
    (select array_agg(s.label order by s.label) from public.resource_reservations r
      join public.shelter_resource_slots s on s.id = r.resource_slot_id
      where r.drill_id = a.drill_id and r.assignment_id = a.id),
    a.status, a.checked_in_at, a.token_expires_at
  from public.dispatch_assignments a
  join public.household_registry h on h.drill_id = a.drill_id and h.id = a.household_id
  where a.drill_id = p_drill_id and a.shelter_id = p_shelter_id
    and a.status in ('dispatched', 'in_transit', 'checked_in')
  order by a.status = 'checked_in', a.created_at, a.intake_token;
end;
$$;

create function private.mark_intake_arrived(p_drill_id uuid, p_shelter_id uuid, p_intake_token text) returns jsonb
language plpgsql volatile security definer set search_path = pg_catalog, public, extensions
as $$
declare
  v_id uuid;
  v_expires timestamptz;
begin
  perform private.require_intake_access(p_drill_id, p_shelter_id);
  select id, token_expires_at into v_id, v_expires
    from public.dispatch_assignments
   where drill_id = p_drill_id and shelter_id = p_shelter_id and intake_token = p_intake_token
     and status in ('dispatched', 'in_transit')
     for update;
  if v_id is null then
    return jsonb_build_object('ok', false, 'code', 'TOKEN_NOT_EXPECTED_HERE');
  end if;
  if v_expires <= now() then
    return jsonb_build_object('ok', false, 'code', 'TOKEN_EXPIRED');
  end if;
  update public.dispatch_assignments set status = 'checked_in', checked_in_at = now() where id = v_id;
  return jsonb_build_object('ok', true, 'assignment_id', v_id, 'status', 'checked_in');
end;
$$;

create function private.release_assignment(p_drill_id uuid, p_shelter_id uuid, p_intake_token text) returns jsonb
language plpgsql volatile security definer set search_path = pg_catalog, public, extensions
as $$
declare
  v_id uuid;
  v_released int;
begin
  perform private.require_intake_access(p_drill_id, p_shelter_id);
  update public.dispatch_assignments
     set status = 'released', released_at = now()
   where drill_id = p_drill_id and shelter_id = p_shelter_id and intake_token = p_intake_token
     and status in ('dispatched', 'in_transit', 'checked_in')
  returning id into v_id;
  if v_id is null then
    return jsonb_build_object('ok', false, 'code', 'TOKEN_NOT_ACTIVE_HERE');
  end if;
  update public.resource_reservations
     set active_window = tstzrange(lower(active_window), greatest(now(), lower(active_window) + interval '1 microsecond'), '[)'),
         released_at = now()
   where drill_id = p_drill_id and assignment_id = v_id and released_at is null;
  get diagnostics v_released = row_count;
  update public.drills set capacity_version = capacity_version + 1, state_version = state_version + 1 where id = p_drill_id;
  return jsonb_build_object('ok', true, 'assignment_id', v_id, 'status', 'released', 'slots_released', v_released);
end;
$$;

revoke all on function private.wave_result(uuid, uuid, boolean),
  private.confirm_dispatch_wave(uuid, uuid, bigint, text, jsonb), private.require_intake_access(uuid, uuid),
  private.list_shelter_intake(uuid, uuid), private.mark_intake_arrived(uuid, uuid, text),
  private.release_assignment(uuid, uuid, text) from public;
grant execute on function private.confirm_dispatch_wave(uuid, uuid, bigint, text, jsonb),
  private.list_shelter_intake(uuid, uuid), private.mark_intake_arrived(uuid, uuid, text),
  private.release_assignment(uuid, uuid, text) to authenticated;

create function public.confirm_dispatch_wave(
  p_drill_id uuid, p_hazard_id uuid, p_expected_state_version bigint, p_idempotency_key text, p_plan_json jsonb
) returns jsonb
language sql volatile security invoker set search_path = pg_catalog, public
as $$ select private.confirm_dispatch_wave(p_drill_id, p_hazard_id, p_expected_state_version, p_idempotency_key, p_plan_json) $$;

create function public.list_shelter_intake(p_drill_id uuid, p_shelter_id uuid) returns table (
  assignment_id uuid, intake_token text, shelter_id uuid, required_equipment_tags text[], allocated_slot_labels text[],
  status text, checked_in_at timestamptz, token_expires_at timestamptz)
language sql stable security invoker set search_path = pg_catalog, public
as $$ select * from private.list_shelter_intake(p_drill_id, p_shelter_id) $$;

create function public.mark_intake_arrived(p_drill_id uuid, p_shelter_id uuid, p_intake_token text) returns jsonb
language sql volatile security invoker set search_path = pg_catalog, public
as $$ select private.mark_intake_arrived(p_drill_id, p_shelter_id, p_intake_token) $$;

create function public.release_assignment(p_drill_id uuid, p_shelter_id uuid, p_intake_token text) returns jsonb
language sql volatile security invoker set search_path = pg_catalog, public
as $$ select private.release_assignment(p_drill_id, p_shelter_id, p_intake_token) $$;

create function private.perimeter_presets() returns jsonb
language sql stable security definer set search_path = pg_catalog, public
as $$
  select coalesce(jsonb_agg(jsonb_build_object('key', f.key, 'label', f.label, 'buffer_meters', f.buffer_meters, 'ring', f.ring) order by f.key), '[]')
    from private.fixture_hazards f
$$;

revoke all on function private.perimeter_presets() from public;
grant execute on function private.perimeter_presets() to authenticated;

create function public.drill_snapshot(p_drill_id uuid) returns jsonb
language sql stable security invoker set search_path = pg_catalog, public, extensions
as $$
  select jsonb_build_object(
    'drill', (select to_jsonb(d) from public.drills d where d.id = p_drill_id),
    'hazard', (select jsonb_build_object('id', h.id, 'label', h.label, 'buffer_meters', h.buffer_meters,
        'hazard_version', h.hazard_version,
        'geometry', st_asgeojson(h.geog, 6)::jsonb,
        'buffer_geometry', st_asgeojson(st_buffer(h.geog, h.buffer_meters, 'quad_segs=8'), 6)::jsonb)
      from public.hazard_zones h where h.drill_id = p_drill_id and h.is_active),
    'shelters', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'code', s.code, 'name', s.name, 'short_name', s.short_name,
        'public_address', s.public_address, 'status', s.status, 'lon', st_x(s.geog::geometry), 'lat', st_y(s.geog::geometry),
        'slots', (select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'kind', r.kind, 'label', r.label,
            'held', exists (select 1 from public.resource_reservations rr where rr.resource_slot_id = r.id and rr.released_at is null))
            order by r.label), '[]')
          from public.shelter_resource_slots r where r.shelter_id = s.id)) order by s.code)
      from public.shelters s where s.drill_id = p_drill_id), '[]'),
    'households', coalesce((select jsonb_agg(jsonb_build_object('id', h.id, 'case_ref', h.case_ref,
        'display_name', h.display_name, 'needs', h.needs, 'triage_priority', h.triage_priority,
        'lon', st_x(h.geog::geometry), 'lat', st_y(h.geog::geometry)) order by h.case_ref)
      from public.household_registry h where h.drill_id = p_drill_id), '[]'),
    'assignments', coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'household_id', a.household_id,
        'shelter_id', a.shelter_id, 'intake_token', a.intake_token, 'status', a.status,
        'distance_m', round(a.distance_meters::numeric, 1), 'diverted_from_shelter_id', a.diverted_from_shelter_id,
        'nearest_distance_m', (select round(st_distance(h.geog, s.geog)::numeric, 1)
          from public.household_registry h, public.shelters s
          where h.id = a.household_id and s.id = coalesce(a.diverted_from_shelter_id, a.shelter_id)),
        'held_for', a.held_for,
        'checked_in_at', a.checked_in_at) order by a.created_at, a.intake_token)
      from public.dispatch_assignments a where a.drill_id = p_drill_id), '[]'),
    'briefs', coalesce((select jsonb_agg(jsonb_build_object('id', b.id, 'audience', b.audience, 'shelter_id', b.shelter_id,
        'version', b.version, 'title', b.title, 'body_markdown', b.body_markdown) order by b.audience, b.title)
      from public.incident_briefs b where b.drill_id = p_drill_id), '[]'),
    'perimeter_presets', private.perimeter_presets(),
    'my_roles', coalesce((select jsonb_agg(jsonb_build_object('role', m.role, 'shelter_id', m.shelter_id,
        'household_id', m.household_id)) from public.drill_memberships m
      where m.drill_id = p_drill_id and m.user_id = (select auth.uid())), '[]'))
$$;

revoke all on function public.confirm_dispatch_wave(uuid, uuid, bigint, text, jsonb),
  public.list_shelter_intake(uuid, uuid), public.mark_intake_arrived(uuid, uuid, text),
  public.release_assignment(uuid, uuid, text), public.drill_snapshot(uuid) from public;
grant execute on function public.confirm_dispatch_wave(uuid, uuid, bigint, text, jsonb),
  public.list_shelter_intake(uuid, uuid), public.mark_intake_arrived(uuid, uuid, text),
  public.release_assignment(uuid, uuid, text), public.drill_snapshot(uuid) to authenticated;
