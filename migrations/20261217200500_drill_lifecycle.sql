create function private.new_intake_token() returns text
language sql volatile set search_path = pg_catalog
as $$
  select 'BM-' || string_agg(substr('0123456789ABCDEFGHJKMNPQRSTVWXYZ', 1 + (get_byte(b, i) % 32), 1), '' order by i)
  from (select uuid_send(gen_random_uuid()) as b) r, generate_series(0, 5) as i
$$;

create function private.slot_kind_label(p_kind text) returns text
language sql immutable set search_path = pg_catalog
as $$
  select case p_kind
    when 'oxygen_bay' then 'Oxygen bay'
    when 'ada_cot' then 'ADA cot'
    when 'dialysis_transfer' then 'Dialysis transfer'
    when 'animal_bay' then 'Service-animal bay'
    else 'General cot'
  end
$$;

create function private.slot_kind_phrase(p_kind text) returns text
language sql immutable set search_path = pg_catalog
as $$
  select case p_kind
    when 'oxygen_bay' then 'powered oxygen bay'
    when 'ada_cot' then 'ADA cot'
    when 'dialysis_transfer' then 'dialysis transfer'
    when 'animal_bay' then 'service-animal bay'
    else 'general cot'
  end
$$;

create function private.require_lead(p_drill_id uuid) returns void
language plpgsql stable security definer set search_path = pg_catalog, public, extensions
as $$
begin
  if auth.uid() is null or not exists (
    select 1 from public.drill_memberships m join public.drills d on d.id = m.drill_id
    where m.drill_id = p_drill_id and m.user_id = auth.uid() and m.role = 'dispatch_lead' and d.expires_at > now()
  ) then
    raise exception 'NOT_DISPATCH_LEAD' using errcode = '42501';
  end if;
end;
$$;

create function private.hazard_from_ring(p_ring jsonb) returns extensions.geography
language plpgsql immutable set search_path = pg_catalog, public, extensions
as $$
begin
  return st_geogfromtext(
    'SRID=4326;POLYGON((' || (
      select string_agg((pt->>0)::double precision || ' ' || (pt->>1)::double precision, ',' order by ord)
      from jsonb_array_elements(p_ring) with ordinality as e(pt, ord)
    ) || '))'
  );
end;
$$;

create function private.seed_drill(p_drill_id uuid) returns void
language plpgsql volatile security definer set search_path = pg_catalog, public, extensions
as $$
declare
  v_shelter record;
  v_kind text;
  v_count int;
begin
  for v_shelter in select * from private.fixture_shelters order by code loop
    insert into public.shelters (drill_id, code, name, short_name, public_address, facility_source, geog)
    values (p_drill_id, v_shelter.code, v_shelter.name, v_shelter.short_name, v_shelter.public_address,
      'Public facility location (OpenStreetMap). Status and capacity are synthetic drill values.',
      st_setsrid(st_makepoint(v_shelter.lon, v_shelter.lat), 4326)::geography);
    for v_kind, v_count in select key, value::int from jsonb_each_text(v_shelter.slots) loop
      insert into public.shelter_resource_slots (drill_id, shelter_id, kind, label)
      select p_drill_id, s.id, v_kind, private.slot_kind_label(v_kind) || ' ' || v_shelter.code || n
      from public.shelters s, generate_series(1, v_count) n
      where s.drill_id = p_drill_id and s.code = v_shelter.code;
    end loop;
  end loop;

  insert into public.household_registry (drill_id, case_ref, display_name, street_address, geog, needs, triage_priority, case_notes)
  select p_drill_id, case_ref, display_name, street_address,
    st_setsrid(st_makepoint(lon, lat), 4326)::geography, needs, triage_priority, case_notes
  from private.fixture_households;

  insert into public.hazard_zones (drill_id, label, geog, buffer_meters, hazard_version)
  select p_drill_id, label, private.hazard_from_ring(ring), buffer_meters, 1
  from private.fixture_hazards where key = 'initial';

  insert into public.incident_briefs (drill_id, audience, shelter_id, title, body_markdown, updated_by)
  values
    (p_drill_id, 'dispatch_only', null, 'EOC mass-care situation brief',
      E'## Situation\nDrill fire perimeter in Fountaingrove and Rincon Valley. Evacuation warning buffer 1,500 m.\n\n## Priorities\n1. Dialysis transfers within 24 h\n2. Powered oxygen bays\n3. ADA cots\n\n## Registry\nHousehold names, addresses and case notes stay with the EOC. Shelters receive intake tokens only.', null);
  insert into public.incident_briefs (drill_id, audience, shelter_id, title, body_markdown, updated_by)
  select p_drill_id, 'shelter_specific', s.id, s.name || ' intake brief',
    E'## Before arrivals\n- Power check on every oxygen bay outlet\n- Clear a lift path to ADA cots\n- Confirm dialysis transport contact for transfers\n\n## At the desk\nMatch the arrival''s token to this list. Do not ask for diagnoses. Mark arrived, then prep the listed equipment.', null
  from public.shelters s where s.drill_id = p_drill_id;
  insert into public.incident_briefs (drill_id, audience, shelter_id, title, body_markdown, updated_by)
  values (p_drill_id, 'resident_notice', null, 'What to bring',
    E'Bring medications for 3 days, chargers for medical devices, ID if you have it, and your pet''s leash and food. Show your boarding token at the intake desk.', null);
end;
$$;

create function private.start_live_drill() returns jsonb
language plpgsql volatile security definer set search_path = pg_catalog, public, extensions
as $$
declare
  v_uid text := auth.uid();
  v_drill_id uuid;
begin
  if v_uid is null then
    raise exception 'SIGN_IN_REQUIRED' using errcode = '42501';
  end if;
  -- WHY: one visitor's starts run one at a time, so concurrent requests cannot all pass the count below.
  perform pg_advisory_xact_lock(hashtext(v_uid));
  if (select count(*) from public.drills where created_by = v_uid and expires_at > now()) >= 5 then
    return jsonb_build_object('ok', false, 'code', 'DRILL_LIMIT', 'detail', 'Five live drills per session. Reuse one or wait for it to expire.');
  end if;
  if (select count(*) from public.drills where expires_at > now() and not is_public_replay) >= 2000 then
    return jsonb_build_object('ok', false, 'code', 'DRILL_CAPACITY', 'detail', 'Too many live drills right now.');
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

create function private.create_drill_invite(p_drill_id uuid, p_role text, p_shelter_id uuid, p_household_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = pg_catalog, public, extensions
as $$
declare
  v_token text := encode(uuid_send(gen_random_uuid()), 'hex') || encode(uuid_send(gen_random_uuid()), 'hex');
  v_expires timestamptz;
begin
  perform private.require_lead(p_drill_id);
  if p_role not in ('shelter_supervisor', 'resident') then
    return jsonb_build_object('ok', false, 'code', 'INVALID_ROLE');
  end if;
  if p_role = 'shelter_supervisor' and not exists (select 1 from public.shelters where drill_id = p_drill_id and id = p_shelter_id) then
    return jsonb_build_object('ok', false, 'code', 'UNKNOWN_SHELTER');
  end if;
  if p_role = 'resident' and not exists (select 1 from public.household_registry where drill_id = p_drill_id and id = p_household_id) then
    return jsonb_build_object('ok', false, 'code', 'UNKNOWN_HOUSEHOLD');
  end if;
  if (select count(*) from public.drill_invites where drill_id = p_drill_id) >= 50 then
    return jsonb_build_object('ok', false, 'code', 'INVITE_LIMIT');
  end if;

  insert into public.drill_invites (drill_id, role, shelter_id, household_id, token_hash, created_by)
  values (p_drill_id, p_role,
    case when p_role = 'shelter_supervisor' then p_shelter_id end,
    case when p_role = 'resident' then p_household_id end,
    sha256(convert_to(v_token, 'UTF8')), auth.uid())
  returning expires_at into v_expires;
  return jsonb_build_object('ok', true, 'token', v_token, 'expires_at', v_expires);
end;
$$;

create function private.accept_drill_invite(p_token text) returns jsonb
language plpgsql volatile security definer set search_path = pg_catalog, public, extensions
as $$
declare
  v_uid text := auth.uid();
  v_invite public.drill_invites;
begin
  if v_uid is null then
    raise exception 'SIGN_IN_REQUIRED' using errcode = '42501';
  end if;
  select i.* into v_invite
    from public.drill_invites i join public.drills d on d.id = i.drill_id
   where i.token_hash = sha256(convert_to(coalesce(p_token, ''), 'UTF8'))
     and i.used_at is null and i.expires_at > now() and d.expires_at > now()
     for update of i;
  if v_invite.id is null then
    return jsonb_build_object('ok', false, 'code', 'INVITE_INVALID_OR_USED');
  end if;
  insert into public.drill_memberships (drill_id, user_id, role, shelter_id, household_id)
  values (v_invite.drill_id, v_uid, v_invite.role, v_invite.shelter_id, v_invite.household_id)
  on conflict (drill_id, user_id, role) do nothing;
  -- WHY: one person holds a role once per drill, so an invite for another site or household is refused and stays usable by someone else.
  if not exists (
    select 1 from public.drill_memberships m
     where m.drill_id = v_invite.drill_id and m.user_id = v_uid and m.role = v_invite.role
       and m.shelter_id is not distinct from v_invite.shelter_id and m.household_id is not distinct from v_invite.household_id
  ) then
    return jsonb_build_object('ok', false, 'code', 'ROLE_ALREADY_ASSIGNED');
  end if;
  update public.drill_invites set used_by = v_uid, used_at = now() where id = v_invite.id;
  return jsonb_build_object('ok', true, 'drill_id', v_invite.drill_id, 'role', v_invite.role,
    'shelter_id', v_invite.shelter_id, 'household_id', v_invite.household_id);
end;
$$;

create function private.set_hazard_zone(p_drill_id uuid, p_ring jsonb, p_buffer_meters double precision, p_label text) returns jsonb
language plpgsql volatile security definer set search_path = pg_catalog, public, extensions
as $$
declare
  v_geom geometry;
  v_geog geography;
  v_version bigint;
  v_id uuid;
begin
  perform private.require_lead(p_drill_id);
  if jsonb_typeof(p_ring) <> 'array' or jsonb_array_length(p_ring) < 4 then
    return jsonb_build_object('ok', false, 'code', 'INVALID_POLYGON', 'detail', 'A closed ring needs at least 4 points.');
  end if;
  if jsonb_array_length(p_ring) > 64 then
    return jsonb_build_object('ok', false, 'code', 'POLYGON_TOO_COMPLEX', 'detail', 'At most 64 points.');
  end if;
  if p_buffer_meters is null or p_buffer_meters < 0 or p_buffer_meters > 10000 then
    return jsonb_build_object('ok', false, 'code', 'INVALID_BUFFER', 'detail', 'Buffer must be 0–10,000 m.');
  end if;
  begin
    v_geog := private.hazard_from_ring(p_ring);
  exception when others then
    return jsonb_build_object('ok', false, 'code', 'INVALID_POLYGON', 'detail', 'Ring is not a closed polygon of [lon, lat] pairs.');
  end;
  v_geom := v_geog::geometry;
  if not st_isvalid(v_geom) then
    return jsonb_build_object('ok', false, 'code', 'INVALID_POLYGON', 'detail', st_isvalidreason(v_geom));
  end if;
  if st_area(v_geog) > 1500000000 then
    return jsonb_build_object('ok', false, 'code', 'POLYGON_TOO_LARGE', 'detail',
      format('%s km² exceeds the 1,500 km² drill limit.', round((st_area(v_geog) / 1e6)::numeric, 0)));
  end if;

  update public.drills
     set hazard_version = hazard_version + 1, state_version = state_version + 1
   where id = p_drill_id
  returning hazard_version into v_version;
  update public.hazard_zones set is_active = false where drill_id = p_drill_id and is_active;
  insert into public.hazard_zones (drill_id, label, geog, buffer_meters, hazard_version)
  values (p_drill_id, left(coalesce(nullif(trim(p_label), ''), 'Custom perimeter'), 120), v_geog, p_buffer_meters, v_version)
  returning id into v_id;
  return jsonb_build_object('ok', true, 'hazard_id', v_id, 'hazard_version', v_version,
    'state_version', (select state_version from public.drills where id = p_drill_id),
    'area_km2', round((st_area(v_geog) / 1e6)::numeric, 2));
end;
$$;

create function private.set_shelter_status(p_drill_id uuid, p_shelter_id uuid, p_status text) returns jsonb
language plpgsql volatile security definer set search_path = pg_catalog, public, extensions
as $$
begin
  perform private.require_lead(p_drill_id);
  if p_status not in ('open', 'closed') then
    return jsonb_build_object('ok', false, 'code', 'INVALID_STATUS');
  end if;
  update public.shelters set status = p_status where drill_id = p_drill_id and id = p_shelter_id;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'UNKNOWN_SHELTER');
  end if;
  update public.drills set capacity_version = capacity_version + 1, state_version = state_version + 1
   where id = p_drill_id;
  return jsonb_build_object('ok', true, 'state_version', (select state_version from public.drills where id = p_drill_id));
end;
$$;

revoke all on function private.new_intake_token(), private.slot_kind_label(text), private.slot_kind_phrase(text), private.require_lead(uuid), private.hazard_from_ring(jsonb),
  private.seed_drill(uuid), private.start_live_drill(), private.create_drill_invite(uuid, text, uuid, uuid),
  private.accept_drill_invite(text), private.set_hazard_zone(uuid, jsonb, double precision, text),
  private.set_shelter_status(uuid, uuid, text) from public;
grant execute on function private.slot_kind_label(text), private.slot_kind_phrase(text), private.require_lead(uuid), private.start_live_drill(),
  private.create_drill_invite(uuid, text, uuid, uuid), private.accept_drill_invite(text),
  private.set_hazard_zone(uuid, jsonb, double precision, text), private.set_shelter_status(uuid, uuid, text)
  to authenticated;

create function public.start_live_drill() returns jsonb
language sql volatile security invoker set search_path = pg_catalog, public
as $$ select private.start_live_drill() $$;

create function public.create_drill_invite(p_drill_id uuid, p_role text, p_shelter_id uuid default null, p_household_id uuid default null) returns jsonb
language sql volatile security invoker set search_path = pg_catalog, public
as $$ select private.create_drill_invite(p_drill_id, p_role, p_shelter_id, p_household_id) $$;

create function public.accept_drill_invite(p_token text) returns jsonb
language sql volatile security invoker set search_path = pg_catalog, public
as $$ select private.accept_drill_invite(p_token) $$;

create function public.set_hazard_zone(p_drill_id uuid, p_ring jsonb, p_buffer_meters double precision, p_label text default null) returns jsonb
language sql volatile security invoker set search_path = pg_catalog, public
as $$ select private.set_hazard_zone(p_drill_id, p_ring, p_buffer_meters, p_label) $$;

create function public.set_shelter_status(p_drill_id uuid, p_shelter_id uuid, p_status text) returns jsonb
language sql volatile security invoker set search_path = pg_catalog, public
as $$ select private.set_shelter_status(p_drill_id, p_shelter_id, p_status) $$;

revoke all on function public.start_live_drill(), public.create_drill_invite(uuid, text, uuid, uuid),
  public.accept_drill_invite(text), public.set_hazard_zone(uuid, jsonb, double precision, text),
  public.set_shelter_status(uuid, uuid, text) from public;
grant execute on function public.start_live_drill(), public.create_drill_invite(uuid, text, uuid, uuid),
  public.accept_drill_invite(text), public.set_hazard_zone(uuid, jsonb, double precision, text),
  public.set_shelter_status(uuid, uuid, text) to authenticated;
