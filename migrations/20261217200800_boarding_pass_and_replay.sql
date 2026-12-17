create function private.boarding_pass(p_drill_id uuid) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, extensions
as $$
declare
  v_uid text := auth.uid();
  v_household public.household_registry;
  v_assignment public.dispatch_assignments;
  v_shelter public.shelters;
  v_hz public.hazard_zones;
  v_clearance double precision;
begin
  select h.* into v_household
  from public.drill_memberships m
  join public.drills d on d.id = m.drill_id
  join public.household_registry h on h.drill_id = m.drill_id and h.id = m.household_id
  where m.drill_id = p_drill_id and m.user_id = v_uid and m.role = 'resident' and d.expires_at > now();
  if v_uid is null or v_household.id is null then
    raise exception 'NOT_THIS_HOUSEHOLD' using errcode = '42501';
  end if;

  select a.* into v_assignment
  from public.dispatch_assignments a
  where a.drill_id = p_drill_id and a.household_id = v_household.id
  order by (a.status in ('dispatched', 'in_transit', 'checked_in')) desc, a.created_at desc
  limit 1;

  if v_assignment.id is null then
    return jsonb_build_object('ok', true, 'placement', null,
      'needs', to_jsonb(v_household.needs),
      'notice', (select jsonb_build_object('title', b.title, 'body_markdown', b.body_markdown)
        from public.incident_briefs b where b.drill_id = p_drill_id and b.audience = 'resident_notice'
        order by b.version desc limit 1));
  end if;

  select * into v_shelter from public.shelters where drill_id = p_drill_id and id = v_assignment.shelter_id;
  select * into v_hz from public.hazard_zones where drill_id = p_drill_id and is_active;
  v_clearance := st_distance(v_shelter.geog, v_hz.geog);

  return jsonb_build_object('ok', true,
    'placement', jsonb_build_object(
      'intake_token', v_assignment.intake_token,
      'status', v_assignment.status,
      'checked_in_at', v_assignment.checked_in_at,
      'token_expires_at', v_assignment.token_expires_at,
      'distance_m', round(v_assignment.distance_meters::numeric, 1),
      'shelter', jsonb_build_object('code', v_shelter.code, 'name', v_shelter.name, 'public_address', v_shelter.public_address),
      'shelter_status', v_shelter.status,
      'perimeter_clearance_m', round(v_clearance::numeric, 0),
      'warning_buffer_m', v_hz.buffer_meters,
      'outside_warning_area', v_clearance > v_hz.buffer_meters,
      'prepared', coalesce((
        select jsonb_agg(jsonb_build_object('kind', s.kind, 'label', s.label, 'held', r.released_at is null) order by s.kind, s.label)
        from public.resource_reservations r
        join public.shelter_resource_slots s on s.drill_id = r.drill_id and s.id = r.resource_slot_id
        where r.drill_id = p_drill_id and r.assignment_id = v_assignment.id), '[]')),
    'needs', to_jsonb(v_household.needs),
    'notice', (select jsonb_build_object('title', b.title, 'body_markdown', b.body_markdown)
      from public.incident_briefs b where b.drill_id = p_drill_id and b.audience = 'resident_notice'
      order by b.version desc limit 1));
end;
$$;

revoke all on function private.boarding_pass(uuid) from public;
grant execute on function private.boarding_pass(uuid) to authenticated;

create function public.my_boarding_pass(p_drill_id uuid) returns jsonb
language sql stable security invoker set search_path = pg_catalog, public
as $$ select private.boarding_pass(p_drill_id) $$;

revoke all on function public.my_boarding_pass(uuid) from public;
grant execute on function public.my_boarding_pass(uuid) to authenticated;

create function private.replay_summary(p_drill_id uuid, p_hazard_id uuid) returns jsonb
language plpgsql volatile security invoker set search_path = pg_catalog, public, extensions
as $$
declare
  v_plan jsonb;
begin
  v_plan := private.plan_with_baseline(p_drill_id, p_hazard_id,
    array['dialysis_transfer', 'oxygen_bay', 'ada_cot', 'animal_bay', 'general_cot']);
  return jsonb_build_object(
    'fixture_version', (select fixture_version from public.drills where id = p_drill_id),
    'hazard', (select jsonb_build_object('label', h.label, 'buffer_meters', h.buffer_meters,
        'geometry', st_asgeojson(h.geog, 6)::jsonb,
        'buffer_geometry', st_asgeojson(st_buffer(h.geog, h.buffer_meters, 'quad_segs=8'), 6)::jsonb)
      from public.hazard_zones h where h.drill_id = p_drill_id and h.id = p_hazard_id),
    'shelters', (select jsonb_agg(jsonb_build_object('code', s.code, 'name', s.name, 'short_name', s.short_name,
        'public_address', s.public_address, 'status', s.status,
        'lon', st_x(s.geog::geometry), 'lat', st_y(s.geog::geometry),
        'capacity', (select jsonb_object_agg(k.kind, k.n) from (
          select r.kind, count(*) as n from public.shelter_resource_slots r where r.shelter_id = s.id group by r.kind) k))
        order by s.code)
      from public.shelters s where s.drill_id = p_drill_id),
    'households', (select jsonb_agg(jsonb_build_object('case_ref', h.case_ref, 'needs', h.needs,
        'lon', round(st_x(h.geog::geometry)::numeric, 3), 'lat', round(st_y(h.geog::geometry)::numeric, 3))
        order by h.case_ref)
      from public.household_registry h where h.drill_id = p_drill_id),
    'plan', jsonb_build_object(
      'eligible_count', v_plan -> 'eligible_count', 'placed_count', v_plan -> 'placed_count',
      'upper_bound', v_plan -> 'upper_bound', 'greedy_baseline', v_plan -> 'greedy_baseline',
      'elapsed_ms', v_plan -> 'elapsed_ms',
      'unplaced', (select coalesce(jsonb_agg(u - 'household_id'), '[]') from jsonb_array_elements(v_plan -> 'unplaced') u),
      'excluded_shelters', (select coalesce(jsonb_agg(x - 'shelter_id'), '[]') from jsonb_array_elements(v_plan -> 'excluded_shelters') x),
      'assignments', (select coalesce(jsonb_agg(jsonb_build_object(
          'case_ref', a -> 'case_ref', 'needs', a -> 'needs', 'shelter_code', a -> 'shelter_code',
          'distance_m', a -> 'distance_m', 'nearest_distance_m', a -> 'nearest_distance_m',
          'diverted_from_code', (select s.code from public.shelters s where s.id::text = a ->> 'diverted_from_shelter_id'),
          'held_for', a -> 'held_for', 'explanation', a -> 'explanation')), '[]')
        from jsonb_array_elements(v_plan -> 'assignments') a)));
end;
$$;

revoke all on function private.replay_summary(uuid, uuid) from public;

do $$
declare
  v_drill_id uuid;
  v_hazard_id uuid;
begin
  insert into public.drills (title, fixture_version, created_by, expires_at, is_public_replay)
  values ('Published drill replay', 'sonoma-2026-12-08', null, 'infinity', true)
  returning id into v_drill_id;
  perform private.seed_drill(v_drill_id);
  select id into v_hazard_id from public.hazard_zones where drill_id = v_drill_id and is_active;
  insert into public.replay_snapshots (fixture_version, source_commit, summary)
  values ('sonoma-2026-12-08', 'computed-at-migration', private.replay_summary(v_drill_id, v_hazard_id));
end;
$$;
