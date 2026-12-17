create extension if not exists "postgis" with schema extensions cascade;
create extension if not exists "btree_gist" with schema extensions cascade;

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated;
