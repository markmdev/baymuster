-- WHY: Amplify Gen 3 owns these roles, schemas and auth.uid() before any migration runs.
-- This file stands in for the platform on local PostgreSQL only and never ships in migrations/.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
end $$;

do $$
begin
  execute format('revoke temporary on database %I from public', current_database());
end $$;

create schema if not exists extensions;
grant usage on schema extensions to anon, authenticated, service_role;

create schema if not exists auth;
grant usage on schema auth to anon, authenticated, service_role;

create table if not exists auth."user" (
  id text primary key,
  name text not null default '',
  email text unique,
  "emailVerified" boolean not null default false,
  image text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now()
);

create or replace function auth.uid() returns text
language sql stable
as $$ select nullif(current_setting('request.jwt.claim.sub', true), '') $$;

create or replace function auth.role() returns text
language sql stable
as $$ select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), current_user::text) $$;

create or replace function auth.jwt() returns jsonb
language sql stable
as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;

grant execute on function auth.uid(), auth.role(), auth.jwt() to anon, authenticated, service_role;
grant anon, authenticated, service_role to current_user;

create schema if not exists amplify;
create table if not exists amplify.migrations (
  name text primary key,
  checksum text not null,
  applied_at timestamptz not null default now()
);

create schema if not exists local_auth;
create table if not exists local_auth.credential (
  user_id text primary key references auth."user"(id) on delete cascade,
  salt text not null,
  password_hash text not null
);
create table if not exists local_auth.session (
  token text primary key,
  user_id text not null references auth."user"(id) on delete cascade,
  expires_at timestamptz not null
);
