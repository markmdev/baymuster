create type private.plan_shelter as (
  sid text, code text, name text, status text, in_buffer boolean,
  hazard_distance_m double precision, usable boolean, geog extensions.geography
);
create type private.plan_household as (
  hid text, case_ref text, needs text[], needs_json jsonb,
  triage smallint, geog extensions.geography, class_rank int
);
create type private.plan_pair as (
  hid text, sid text, distance_m double precision, static_fit boolean, usable boolean
);

create function private.alloc_fits(p_free jsonb, p_sid text, p_needs jsonb) returns boolean
language sql immutable set search_path = pg_catalog
as $$
  select coalesce(bool_and(coalesce((p_free #>> array[p_sid, k])::int, 0) >= n::int), true)
  from jsonb_each_text(p_needs) as e(k, n)
$$;

create function private.alloc_shift(p_free jsonb, p_sid text, p_needs jsonb, p_sign int) returns jsonb
language plpgsql immutable set search_path = pg_catalog
as $$
declare
  v_kind text;
  v_n int;
  v_free jsonb := p_free;
begin
  for v_kind, v_n in select key, value::int from jsonb_each_text(p_needs) loop
    v_free := jsonb_set(v_free, array[p_sid, v_kind],
      to_jsonb(coalesce((v_free #>> array[p_sid, v_kind])::int, 0) - p_sign * v_n), true);
  end loop;
  return v_free;
end;
$$;

create function private.alloc_try(p_state jsonb, p_ctx jsonb, p_hid text, p_depth int, p_visited text[]) returns jsonb
language plpgsql immutable set search_path = pg_catalog
as $$
declare
  v_needs jsonb := p_ctx #> array['needs', p_hid];
  v_sid text;
  v_other text;
  v_other_needs jsonb;
  v_free jsonb;
  v_trial jsonb;
  v_result jsonb;
begin
  for v_sid in select value from jsonb_array_elements_text(p_ctx #> array['compat', p_hid]) with ordinality e(value, ord) order by ord loop
    if private.alloc_fits(p_state -> 'free', v_sid, v_needs) then
      return jsonb_build_object(
        'free', private.alloc_shift(p_state -> 'free', v_sid, v_needs, 1),
        'assign', (p_state -> 'assign') || jsonb_build_object(p_hid, v_sid));
    end if;
  end loop;
  if p_depth <= 0 then
    return null;
  end if;
  for v_sid in select value from jsonb_array_elements_text(p_ctx #> array['compat', p_hid]) with ordinality e(value, ord) order by ord loop
    for v_other in
      select key from jsonb_each_text(p_state -> 'assign') where value = v_sid and not (key = any (p_visited)) order by key
    loop
      v_other_needs := p_ctx #> array['needs', v_other];
      v_free := private.alloc_shift(p_state -> 'free', v_sid, v_other_needs, -1);
      if private.alloc_fits(v_free, v_sid, v_needs) then
        v_trial := jsonb_build_object(
          'free', private.alloc_shift(v_free, v_sid, v_needs, 1),
          'assign', ((p_state -> 'assign') - v_other) || jsonb_build_object(p_hid, v_sid));
        v_result := private.alloc_try(v_trial, p_ctx, v_other, p_depth - 1, p_visited || array[p_hid, v_other]);
        if v_result is not null then
          return v_result;
        end if;
      end if;
    end loop;
  end loop;
  return null;
end;
$$;

create function private.plan_wave(p_drill_id uuid, p_hazard_id uuid, p_priority_order text[], p_strategy text) returns jsonb
language plpgsql volatile security invoker set search_path = pg_catalog, public, extensions
as $$
declare
  v_started timestamptz := clock_timestamp();
  v_drill public.drills;
  v_hz public.hazard_zones;
  v_s private.plan_shelter[];
  v_h private.plan_household[];
  v_p private.plan_pair[];
  v_held_for text[];
  v_free jsonb := '{}';
  v_slots jsonb := '{}';
  v_ctx jsonb;
  v_state jsonb;
  v_next jsonb;
  v_rec record;
  v_order text[];
  v_hid text;
  v_assign jsonb;
  v_assignments jsonb := '[]';
  v_unplaced jsonb := '[]';
  v_kind text;
  v_n int;
  v_slot_ids text[];
  v_slot_kinds text[];
  v_picked text;
  v_nearest text;
  v_explanation text;
  v_reason text;
  v_detail text;
  v_placed int := 0;
  v_upper_bound int;
  v_depth int := case when p_strategy = 'greedy_nearest' then 0 else 3 end;
begin
  select * into v_drill from public.drills where id = p_drill_id;
  select * into v_hz from public.hazard_zones where drill_id = p_drill_id and id = p_hazard_id;
  if v_drill.id is null or v_hz.id is null then
    return jsonb_build_object('ok', false, 'code', 'UNKNOWN_HAZARD');
  end if;

  -- WHY: arrays of row types instead of temp tables, so the planner needs no TEMP privilege on the database.
  select coalesce(array_agg(row(s.id::text, s.code, s.name, s.status, st_dwithin(s.geog, v_hz.geog, v_hz.buffer_meters),
      st_distance(s.geog, v_hz.geog), s.status = 'open' and not st_dwithin(s.geog, v_hz.geog, v_hz.buffer_meters),
      s.geog)::private.plan_shelter order by s.code), '{}')
    into v_s
  from public.shelters s where s.drill_id = p_drill_id;

  select coalesce(array_agg(row(h.id::text, h.case_ref, h.needs,
      (select jsonb_object_agg(k, c) from (select k, count(*) c from unnest(h.needs) k group by k) x),
      h.triage_priority, h.geog,
      coalesce((select min(array_position(p_priority_order, k)) from unnest(h.needs) k), 99))::private.plan_household
      order by h.case_ref), '{}')
    into v_h
  from public.household_registry h
  where h.drill_id = p_drill_id
    and st_dwithin(h.geog, v_hz.geog, v_hz.buffer_meters)
    and not exists (
      select 1 from public.dispatch_assignments a
      where a.drill_id = p_drill_id and a.household_id = h.id and a.status in ('dispatched', 'in_transit', 'checked_in'));

  select coalesce(array_agg(row(h.hid, s.sid, st_distance(h.geog, s.geog),
      not exists (
        select 1 from jsonb_each_text(h.needs_json) e(k, n)
        where (select count(*) from public.shelter_resource_slots r where r.shelter_id = s.sid::uuid and r.kind = e.k) < e.n::int),
      s.usable)::private.plan_pair), '{}')
    into v_p
  from unnest(v_h) h cross join unnest(v_s) s;

  for v_rec in
    select s.sid, r.kind, array_agg(r.id::text order by r.label) as free_ids
    from unnest(v_s) s
    join public.shelter_resource_slots r on r.shelter_id = s.sid::uuid
    where s.usable and not exists (
      select 1 from public.resource_reservations rr
      where rr.drill_id = p_drill_id and rr.resource_slot_id = r.id and rr.released_at is null)
    group by s.sid, r.kind
  loop
    v_slots := v_slots || jsonb_build_object(v_rec.sid || '|' || v_rec.kind, to_jsonb(v_rec.free_ids));
  end loop;
  select coalesce(jsonb_object_agg(s.sid, coalesce((
      select jsonb_object_agg(split_part(k, '|', 2), jsonb_array_length(v_slots -> k))
      from jsonb_object_keys(v_slots) k where split_part(k, '|', 1) = s.sid), '{}')), '{}')
    into v_free
  from unnest(v_s) s where s.usable;

  select jsonb_build_object(
    'needs', coalesce((select jsonb_object_agg(hid, needs_json) from unnest(v_h)), '{}'),
    'compat', coalesce((select jsonb_object_agg(hid, sids) from (
      select h.hid, coalesce((select jsonb_agg(p.sid order by p.distance_m, p.sid) from unnest(v_p) p
        where p.hid = h.hid and p.static_fit and p.usable), '[]') sids
      from unnest(v_h) h) c), '{}'))
  into v_ctx;

  if p_strategy = 'greedy_nearest' then
    select array_agg(h.hid order by h.class_rank, h.triage, h.case_ref) into v_order from unnest(v_h) h;
  else
    select array_agg(h.hid order by h.class_rank,
      jsonb_array_length(v_ctx #> array['compat', h.hid]),
      h.triage,
      (select min(p.distance_m) from unnest(v_p) p where p.hid = h.hid and p.static_fit and p.usable),
      h.case_ref) into v_order from unnest(v_h) h;
  end if;

  v_state := jsonb_build_object('free', v_free, 'assign', '{}'::jsonb);
  foreach v_hid in array coalesce(v_order, '{}') loop
    if jsonb_array_length(v_ctx #> array['compat', v_hid]) > 0 then
      v_next := private.alloc_try(v_state, v_ctx, v_hid, v_depth, array[]::text[]);
      if v_next is not null then
        v_state := v_next;
      end if;
    end if;
  end loop;
  v_assign := v_state -> 'assign';

  for v_rec in
    select h.*, (v_assign ->> h.hid) as sid from unnest(v_h) h
    order by h.class_rank, h.triage, h.case_ref
  loop
    if v_rec.sid is not null then
      v_placed := v_placed + 1;
      v_slot_ids := '{}';
      v_slot_kinds := '{}';
      for v_kind, v_n in select key, value::int from jsonb_each_text(v_rec.needs_json) order by key loop
        for i in 1..v_n loop
          v_picked := v_slots #>> array[v_rec.sid || '|' || v_kind, '0'];
          v_slots := jsonb_set(v_slots, array[v_rec.sid || '|' || v_kind], (v_slots -> (v_rec.sid || '|' || v_kind)) - 0);
          v_slot_ids := v_slot_ids || v_picked;
          v_slot_kinds := v_slot_kinds || v_kind;
        end loop;
      end loop;
      v_nearest := v_ctx #>> array['compat', v_rec.hid, '0'];
      v_explanation := '';
      v_held_for := '{}';
      if v_nearest is distinct from v_rec.sid then
        select case
            when sole.refs is not null then format('%s (%s km) is the only compatible site for %s, so %s goes to %s (%s km) and both are placed.',
              ns.name, round((np.distance_m / 1000)::numeric, 1), sole.refs, v_rec.case_ref, ss.name, round((sp.distance_m / 1000)::numeric, 1))
            else format('%s (%s km) has no free %s left; next compatible site is %s (%s km).',
              ns.name, round((np.distance_m / 1000)::numeric, 1),
              (select string_agg(private.slot_kind_phrase(k), ' + ') from unnest(v_rec.needs) k), ss.name, round((sp.distance_m / 1000)::numeric, 1))
          end, coalesce(sole.ref_list, '{}')
          into v_explanation, v_held_for
        from unnest(v_s) ns, unnest(v_p) np, unnest(v_s) ss, unnest(v_p) sp,
          lateral (select string_agg(h2.case_ref, ', ' order by h2.case_ref) as refs,
              array_agg(h2.case_ref order by h2.case_ref) as ref_list from unnest(v_h) h2
            where v_assign ->> h2.hid = v_nearest and h2.needs && v_rec.needs
              and jsonb_array_length(v_ctx #> array['compat', h2.hid]) = 1) sole
        where ns.sid = v_nearest and np.hid = v_rec.hid and np.sid = v_nearest
          and ss.sid = v_rec.sid and sp.hid = v_rec.hid and sp.sid = v_rec.sid;
      end if;
      v_assignments := v_assignments || jsonb_build_object(
        'household_id', v_rec.hid, 'case_ref', v_rec.case_ref, 'needs', to_jsonb(v_rec.needs),
        'shelter_id', v_rec.sid, 'shelter_code', (select code from unnest(v_s) where sid = v_rec.sid),
        'slot_ids', to_jsonb(v_slot_ids), 'slot_kinds', to_jsonb(v_slot_kinds),
        'distance_m', (select round(distance_m::numeric, 1) from unnest(v_p) where hid = v_rec.hid and sid = v_rec.sid),
        'nearest_compatible_shelter_id', v_nearest,
        'diverted_from_shelter_id', case when v_nearest is distinct from v_rec.sid then v_nearest end,
        'nearest_distance_m', (select round(distance_m::numeric, 1) from unnest(v_p) where hid = v_rec.hid and sid = v_nearest),
        'held_for', to_jsonb(v_held_for),
        'explanation', v_explanation);
    else
      v_detail := null;
      if not exists (select 1 from unnest(v_p) p where p.hid = v_rec.hid and p.static_fit) then
        v_reason := 'NO_COMPATIBLE_BUNDLE';
        v_detail := format('No site in this drill has %s together.', array_to_string(v_rec.needs, ' + '));
      elsif not exists (select 1 from unnest(v_p) p where p.hid = v_rec.hid and p.static_fit and p.usable) then
        if exists (select 1 from unnest(v_p) p join unnest(v_s) s on s.sid = p.sid
                   where p.hid = v_rec.hid and p.static_fit and s.status = 'closed') then
          v_reason := 'SHELTER_CLOSED';
        else
          v_reason := 'SHELTER_IN_HAZARD_BUFFER';
        end if;
        select 'Only compatible: ' || string_agg(s.name || ' (' || case when s.status = 'closed' then 'closed' else 'inside hazard buffer' end || ')', ', ' order by s.code)
          into v_detail
        from unnest(v_p) p join unnest(v_s) s on s.sid = p.sid
        where p.hid = v_rec.hid and p.static_fit;
      else
        select k into v_kind from (
          select e.k, sum(coalesce((v_state #>> array['free', c.sid, e.k])::int, 0)) as left_over
          from jsonb_each_text(v_rec.needs_json) e(k, n)
          cross join jsonb_array_elements_text(v_ctx #> array['compat', v_rec.hid]) c(sid)
          group by e.k order by 2, 1 limit 1) x;
        v_reason := 'CAPACITY_EXHAUSTED:' || v_kind;
        v_detail := format('Every open, hazard-clear %s is committed to a higher-priority or scarcer case.', private.slot_kind_phrase(v_kind));
      end if;
      v_unplaced := v_unplaced || jsonb_build_object(
        'household_id', v_rec.hid, 'case_ref', v_rec.case_ref, 'needs', to_jsonb(v_rec.needs),
        'reason_code', v_reason, 'detail', v_detail);
    end if;
  end loop;

  with compat_h as (
    select h.hid, h.needs_json from unnest(v_h) h
    where jsonb_array_length(v_ctx #> array['compat', h.hid]) > 0),
  demand as (
    select e.k, sum(e.n::int) as d from compat_h, jsonb_each_text(compat_h.needs_json) e(k, n) group by e.k),
  supply as (
    select x.key as k, sum(x.value::int) as s from jsonb_each(v_free) f, jsonb_each_text(f.value) x group by x.key)
  select (select count(*) from compat_h)
    - coalesce((select max(greatest(demand.d - coalesce(supply.s, 0), 0)) from demand left join supply using (k)), 0)
  into v_upper_bound;

  return jsonb_build_object(
    'ok', true,
    'drill_id', p_drill_id, 'hazard_id', p_hazard_id,
    'state_version', v_drill.state_version, 'hazard_version', v_drill.hazard_version, 'capacity_version', v_drill.capacity_version,
    'strategy', case when p_strategy = 'greedy_nearest' then 'greedy_nearest' else 'scarcity_first_augmenting' end,
    'priority_order', to_jsonb(p_priority_order),
    'eligible_count', (select count(*) from unnest(v_h)),
    'already_placed_count', (select count(*) from public.dispatch_assignments a
      where a.drill_id = p_drill_id and a.status in ('dispatched', 'in_transit', 'checked_in')),
    'placed_count', v_placed,
    'unplaced_count', jsonb_array_length(v_unplaced),
    'upper_bound', v_upper_bound,
    'assignments', v_assignments,
    'unplaced', v_unplaced,
    'excluded_shelters', coalesce((select jsonb_agg(jsonb_build_object('shelter_id', sid, 'code', code, 'name', name,
        'reason', case when status = 'closed' then 'SHELTER_CLOSED' else 'SHELTER_IN_HAZARD_BUFFER' end,
        'hazard_distance_m', round(hazard_distance_m::numeric, 0)) order by code)
      from unnest(v_s) where not usable), '[]'),
    'elapsed_ms', round((extract(epoch from clock_timestamp() - v_started) * 1000)::numeric, 2));
end;
$$;

create function private.plan_with_baseline(p_drill_id uuid, p_hazard_id uuid, p_priority_order text[]) returns jsonb
language plpgsql volatile security invoker set search_path = pg_catalog, public
as $$
declare
  v_plan jsonb;
  v_greedy jsonb;
begin
  v_plan := private.plan_wave(p_drill_id, p_hazard_id, p_priority_order, 'scarcity_first_augmenting');
  if (v_plan ->> 'ok')::boolean then
    v_greedy := private.plan_wave(p_drill_id, p_hazard_id, p_priority_order, 'greedy_nearest');
    v_plan := v_plan || jsonb_build_object('greedy_baseline', jsonb_build_object(
      'placed_count', v_greedy -> 'placed_count',
      'stranded_case_refs', coalesce((select jsonb_agg(u ->> 'case_ref' order by u ->> 'case_ref')
        from jsonb_array_elements(v_greedy -> 'unplaced') u), '[]')));
  end if;
  return v_plan;
end;
$$;

revoke all on function private.alloc_fits(jsonb, text, jsonb), private.alloc_shift(jsonb, text, jsonb, int),
  private.alloc_try(jsonb, jsonb, text, int, text[]), private.plan_wave(uuid, uuid, text[], text),
  private.plan_with_baseline(uuid, uuid, text[]) from public;
grant execute on function private.alloc_fits(jsonb, text, jsonb), private.alloc_shift(jsonb, text, jsonb, int),
  private.alloc_try(jsonb, jsonb, text, int, text[]), private.plan_wave(uuid, uuid, text[], text),
  private.plan_with_baseline(uuid, uuid, text[]) to authenticated;

create function public.preview_dispatch_wave(
  p_drill_id uuid,
  p_hazard_id uuid,
  p_priority_order text[] default array['dialysis_transfer', 'oxygen_bay', 'ada_cot', 'animal_bay', 'general_cot'],
  p_strategy text default 'scarcity_first_augmenting'
) returns jsonb
language plpgsql volatile security invoker set search_path = pg_catalog, public
as $$
begin
  perform private.require_lead(p_drill_id);
  if p_strategy not in ('scarcity_first_augmenting', 'greedy_nearest') then
    return jsonb_build_object('ok', false, 'code', 'UNKNOWN_STRATEGY');
  end if;
  if cardinality(p_priority_order) > 5 or not (p_priority_order <@ array['dialysis_transfer', 'oxygen_bay', 'ada_cot', 'animal_bay', 'general_cot']) then
    return jsonb_build_object('ok', false, 'code', 'INVALID_PRIORITY_ORDER');
  end if;
  if p_strategy = 'greedy_nearest' then
    return private.plan_wave(p_drill_id, p_hazard_id, p_priority_order, p_strategy);
  end if;
  return private.plan_with_baseline(p_drill_id, p_hazard_id, p_priority_order);
end;
$$;

revoke all on function public.preview_dispatch_wave(uuid, uuid, text[], text) from public;
grant execute on function public.preview_dispatch_wave(uuid, uuid, text[], text) to authenticated;
