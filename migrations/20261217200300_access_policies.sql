create function private.member_drill_ids() returns setof uuid
language sql stable security definer set search_path = pg_catalog, public, extensions
as $$
  select m.drill_id from public.drill_memberships m
  join public.drills d on d.id = m.drill_id
  where m.user_id = (select auth.uid()) and d.expires_at > now()
$$;

create function private.lead_drill_ids() returns setof uuid
language sql stable security definer set search_path = pg_catalog, public, extensions
as $$
  select m.drill_id from public.drill_memberships m
  join public.drills d on d.id = m.drill_id
  where m.user_id = (select auth.uid()) and m.role = 'dispatch_lead' and d.expires_at > now()
$$;

create function private.supervised_shelter_ids() returns setof uuid
language sql stable security definer set search_path = pg_catalog, public, extensions
as $$
  select m.shelter_id from public.drill_memberships m
  join public.drills d on d.id = m.drill_id
  where m.user_id = (select auth.uid()) and m.role = 'shelter_supervisor' and d.expires_at > now()
$$;

create function private.resident_household_ids() returns setof uuid
language sql stable security definer set search_path = pg_catalog, public, extensions
as $$
  select m.household_id from public.drill_memberships m
  join public.drills d on d.id = m.drill_id
  where m.user_id = (select auth.uid()) and m.role = 'resident' and d.expires_at > now()
$$;

create function private.resident_drill_ids() returns setof uuid
language sql stable security definer set search_path = pg_catalog, public, extensions
as $$
  select m.drill_id from public.drill_memberships m
  join public.drills d on d.id = m.drill_id
  where m.user_id = (select auth.uid()) and m.role = 'resident' and d.expires_at > now()
$$;

revoke all on function private.member_drill_ids(), private.lead_drill_ids(), private.supervised_shelter_ids(),
  private.resident_household_ids(), private.resident_drill_ids() from public;
grant execute on function private.member_drill_ids(), private.lead_drill_ids(), private.supervised_shelter_ids(),
  private.resident_household_ids(), private.resident_drill_ids() to authenticated;

alter table public.drills enable row level security;
alter table public.shelters enable row level security;
alter table public.shelter_resource_slots enable row level security;
alter table public.household_registry enable row level security;
alter table public.drill_memberships enable row level security;
alter table public.drill_invites enable row level security;
alter table public.hazard_zones enable row level security;
alter table public.dispatch_waves enable row level security;
alter table public.dispatch_assignments enable row level security;
alter table public.resource_reservations enable row level security;
alter table public.incident_briefs enable row level security;
alter table public.replay_snapshots enable row level security;

create policy drills_members_read on public.drills for select to authenticated
  using (id in (select private.member_drill_ids()));

create policy shelters_members_read on public.shelters for select to authenticated
  using (drill_id in (select private.member_drill_ids()));

create policy slots_lead_or_own_shelter_read on public.shelter_resource_slots for select to authenticated
  using (drill_id in (select private.lead_drill_ids()) or shelter_id in (select private.supervised_shelter_ids()));

create policy households_lead_or_self_read on public.household_registry for select to authenticated
  using (drill_id in (select private.lead_drill_ids()) or id in (select private.resident_household_ids()));

create policy memberships_self_or_lead_read on public.drill_memberships for select to authenticated
  using (user_id = (select auth.uid()) or drill_id in (select private.lead_drill_ids()));

create policy invites_lead_read on public.drill_invites for select to authenticated
  using (drill_id in (select private.lead_drill_ids()));

create policy hazards_lead_or_supervisor_read on public.hazard_zones for select to authenticated
  using (
    drill_id in (select private.lead_drill_ids())
    or exists (
      select 1 from public.shelters s
      where s.drill_id = hazard_zones.drill_id and s.id in (select private.supervised_shelter_ids())
    )
  );

create policy waves_lead_read on public.dispatch_waves for select to authenticated
  using (drill_id in (select private.lead_drill_ids()));

create policy assignments_lead_or_resident_read on public.dispatch_assignments for select to authenticated
  using (drill_id in (select private.lead_drill_ids()) or household_id in (select private.resident_household_ids()));

create policy reservations_lead_read on public.resource_reservations for select to authenticated
  using (drill_id in (select private.lead_drill_ids()));

create policy briefs_by_audience_read on public.incident_briefs for select to authenticated
  using (
    drill_id in (select private.lead_drill_ids())
    or (audience = 'shelter_specific' and shelter_id in (select private.supervised_shelter_ids()))
    or (audience = 'resident_notice' and drill_id in (select private.resident_drill_ids()))
  );

create policy replay_published_read on public.replay_snapshots for select to anon, authenticated
  using (is_published);

grant select on public.drills, public.shelters, public.shelter_resource_slots, public.household_registry,
  public.dispatch_waves, public.dispatch_assignments, public.resource_reservations, public.incident_briefs,
  public.drill_memberships, public.hazard_zones
  to authenticated;
grant select (id, drill_id, role, shelter_id, household_id, created_at, expires_at, used_at)
  on public.drill_invites to authenticated;
grant select on public.replay_snapshots to anon, authenticated;
