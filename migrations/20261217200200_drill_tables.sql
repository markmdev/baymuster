create table public.drills (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(title) between 1 and 120),
  fixture_version text not null,
  created_by text references auth."user"(id) on delete set null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '24 hours',
  state_version bigint not null default 1 check (state_version > 0),
  hazard_version bigint not null default 1 check (hazard_version > 0),
  capacity_version bigint not null default 1 check (capacity_version > 0),
  is_public_replay boolean not null default false
);
create index drills_created_by_idx on public.drills (created_by, expires_at);

create table public.shelters (
  id uuid primary key default gen_random_uuid(),
  drill_id uuid not null references public.drills(id) on delete cascade,
  code text not null check (code ~ '^[A-Z]$'),
  name text not null,
  short_name text not null,
  public_address text not null,
  facility_source text not null,
  geog extensions.geography(Point, 4326) not null,
  status text not null default 'open' check (status in ('open', 'closed')),
  unique (drill_id, id),
  unique (drill_id, code)
);
create index shelters_geog_idx on public.shelters using gist (geog);

create table public.shelter_resource_slots (
  id uuid primary key default gen_random_uuid(),
  drill_id uuid not null,
  shelter_id uuid not null,
  kind text not null check (kind in ('oxygen_bay', 'ada_cot', 'dialysis_transfer', 'animal_bay', 'general_cot')),
  label text not null,
  unique (drill_id, id),
  unique (shelter_id, label),
  foreign key (drill_id, shelter_id) references public.shelters (drill_id, id) on delete cascade
);
create index shelter_resource_slots_shelter_idx on public.shelter_resource_slots (drill_id, shelter_id, kind);

create table public.household_registry (
  id uuid primary key default gen_random_uuid(),
  drill_id uuid not null references public.drills(id) on delete cascade,
  case_ref text not null check (case_ref ~ '^H-[0-9]{2,5}$'),
  display_name text not null,
  street_address text not null,
  geog extensions.geography(Point, 4326) not null,
  needs text[] not null check (
    cardinality(needs) between 1 and 4
    and needs <@ array['oxygen_bay', 'ada_cot', 'dialysis_transfer', 'animal_bay', 'general_cot']
  ),
  triage_priority smallint not null default 3 check (triage_priority between 1 and 5),
  case_notes text not null default '',
  unique (drill_id, id),
  unique (drill_id, case_ref)
);
create index household_registry_geog_idx on public.household_registry using gist (geog);
create index household_registry_drill_idx on public.household_registry (drill_id);

create table public.drill_memberships (
  id uuid primary key default gen_random_uuid(),
  drill_id uuid not null references public.drills(id) on delete cascade,
  user_id text not null references auth."user"(id) on delete cascade,
  role text not null check (role in ('dispatch_lead', 'shelter_supervisor', 'resident')),
  shelter_id uuid,
  household_id uuid,
  created_at timestamptz not null default now(),
  unique (drill_id, user_id, role),
  check ((role = 'shelter_supervisor') = (shelter_id is not null)),
  check ((role = 'resident') = (household_id is not null)),
  foreign key (drill_id, shelter_id) references public.shelters (drill_id, id) on delete cascade,
  foreign key (drill_id, household_id) references public.household_registry (drill_id, id) on delete cascade
);
create index drill_memberships_user_drill_idx on public.drill_memberships (user_id, drill_id);
create index drill_memberships_drill_user_idx on public.drill_memberships (drill_id, user_id);
create index drill_memberships_shelter_idx on public.drill_memberships (drill_id, shelter_id);
create index drill_memberships_household_idx on public.drill_memberships (drill_id, household_id);

create table public.drill_invites (
  id uuid primary key default gen_random_uuid(),
  drill_id uuid not null references public.drills(id) on delete cascade,
  role text not null check (role in ('shelter_supervisor', 'resident')),
  shelter_id uuid,
  household_id uuid,
  token_hash bytea not null unique,
  created_by text not null references auth."user"(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '2 hours',
  used_by text references auth."user"(id) on delete set null,
  used_at timestamptz,
  check ((role = 'shelter_supervisor') = (shelter_id is not null)),
  check ((role = 'resident') = (household_id is not null)),
  foreign key (drill_id, shelter_id) references public.shelters (drill_id, id) on delete cascade,
  foreign key (drill_id, household_id) references public.household_registry (drill_id, id) on delete cascade
);
create index drill_invites_shelter_idx on public.drill_invites (drill_id, shelter_id);
create index drill_invites_household_idx on public.drill_invites (drill_id, household_id);
create index drill_invites_created_by_idx on public.drill_invites (created_by);
create index drill_invites_used_by_idx on public.drill_invites (used_by);

create table public.hazard_zones (
  id uuid primary key default gen_random_uuid(),
  drill_id uuid not null references public.drills(id) on delete cascade,
  label text not null check (char_length(label) between 1 and 120),
  geog extensions.geography(Polygon, 4326) not null,
  buffer_meters double precision not null check (buffer_meters between 0 and 10000),
  is_active boolean not null default true,
  hazard_version bigint not null,
  created_at timestamptz not null default now(),
  unique (drill_id, id),
  check (extensions.st_isvalid(geog::extensions.geometry)),
  check (extensions.st_npoints(geog::extensions.geometry) <= 64),
  check (extensions.st_area(geog) <= 1500000000)
);
create unique index hazard_zones_one_active_idx on public.hazard_zones (drill_id) where is_active;
create index hazard_zones_geog_idx on public.hazard_zones using gist (geog);

create table public.dispatch_waves (
  id uuid primary key default gen_random_uuid(),
  drill_id uuid not null references public.drills(id) on delete cascade,
  hazard_id uuid not null,
  idempotency_key text not null check (char_length(idempotency_key) between 8 and 80),
  based_on_state_version bigint not null,
  created_by text not null references auth."user"(id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (drill_id, id),
  unique (drill_id, idempotency_key),
  foreign key (drill_id, hazard_id) references public.hazard_zones (drill_id, id) on delete cascade
);
create index dispatch_waves_hazard_idx on public.dispatch_waves (drill_id, hazard_id);
create index dispatch_waves_created_by_idx on public.dispatch_waves (created_by);

create table public.dispatch_assignments (
  id uuid primary key default gen_random_uuid(),
  drill_id uuid not null,
  wave_id uuid not null,
  household_id uuid not null,
  shelter_id uuid not null,
  intake_token text not null unique check (intake_token ~ '^BM-[0-9A-HJKMNP-TV-Z]{6}$'),
  token_expires_at timestamptz not null default now() + interval '12 hours',
  distance_meters double precision not null check (distance_meters >= 0),
  diverted_from_shelter_id uuid,
  held_for text[] not null default '{}',
  explanation text not null default '' check (char_length(explanation) <= 400),
  status text not null default 'dispatched' check (status in ('dispatched', 'in_transit', 'checked_in', 'transferred', 'released')),
  checked_in_at timestamptz,
  released_at timestamptz,
  created_at timestamptz not null default now(),
  unique (drill_id, id),
  foreign key (drill_id, wave_id) references public.dispatch_waves (drill_id, id) on delete cascade,
  foreign key (drill_id, household_id) references public.household_registry (drill_id, id) on delete cascade,
  foreign key (drill_id, shelter_id) references public.shelters (drill_id, id) on delete cascade,
  foreign key (drill_id, diverted_from_shelter_id) references public.shelters (drill_id, id) on delete cascade,
  check ((status = 'checked_in') <= (checked_in_at is not null)),
  check ((status in ('released', 'transferred')) = (released_at is not null))
);
create unique index uq_active_household_placement on public.dispatch_assignments (drill_id, household_id)
  where status in ('dispatched', 'in_transit', 'checked_in');
create index dispatch_assignments_shelter_idx on public.dispatch_assignments (drill_id, shelter_id, status);
create index dispatch_assignments_household_idx on public.dispatch_assignments (drill_id, household_id);
create index dispatch_assignments_wave_idx on public.dispatch_assignments (drill_id, wave_id);
create index dispatch_assignments_diverted_from_idx on public.dispatch_assignments (drill_id, diverted_from_shelter_id);

create table public.resource_reservations (
  id uuid primary key default gen_random_uuid(),
  drill_id uuid not null,
  assignment_id uuid not null,
  resource_slot_id uuid not null,
  active_window tstzrange not null default tstzrange(now(), 'infinity', '[)'),
  released_at timestamptz,
  check (not isempty(active_window)),
  check ((released_at is null) = (upper(active_window) = 'infinity')),
  foreign key (drill_id, assignment_id) references public.dispatch_assignments (drill_id, id) on delete cascade,
  foreign key (drill_id, resource_slot_id) references public.shelter_resource_slots (drill_id, id) on delete cascade,
  constraint resource_reservations_no_overlap exclude using gist (
    drill_id with =,
    resource_slot_id with =,
    active_window with &&
  ) where (released_at is null)
);
create index resource_reservations_assignment_idx on public.resource_reservations (drill_id, assignment_id);
create index resource_reservations_slot_idx on public.resource_reservations (drill_id, resource_slot_id);

create table public.incident_briefs (
  id uuid primary key default gen_random_uuid(),
  drill_id uuid not null references public.drills(id) on delete cascade,
  audience text not null check (audience in ('dispatch_only', 'shelter_specific', 'resident_notice')),
  shelter_id uuid,
  version int not null default 1 check (version > 0),
  title text not null,
  body_markdown text not null check (char_length(body_markdown) <= 20000),
  updated_by text default auth.uid(),
  updated_at timestamptz not null default now(),
  check ((audience = 'shelter_specific') = (shelter_id is not null)),
  foreign key (drill_id, shelter_id) references public.shelters (drill_id, id) on delete cascade
);
create index incident_briefs_shelter_idx on public.incident_briefs (drill_id, shelter_id, audience);

create table public.replay_snapshots (
  id uuid primary key default gen_random_uuid(),
  fixture_version text not null,
  source_commit text not null,
  published_at timestamptz not null default now(),
  is_published boolean not null default true,
  summary jsonb not null check (pg_column_size(summary) < 200000)
);
create index replay_snapshots_published_idx on public.replay_snapshots (published_at desc) where is_published;
