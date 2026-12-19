drop policy drills_members_read on public.drills;
create policy drills_lead_read on public.drills for select to authenticated
  using (id in (select private.lead_drill_ids()));

alter table public.drill_memberships
  drop constraint drill_memberships_drill_id_user_id_role_key,
  add unique (drill_id, user_id);
drop index public.drill_memberships_drill_user_idx;

drop function public.accept_drill_invite(text);
drop function private.accept_drill_invite(text);

create function private.accept_drill_invite(p_token text, p_drill_id uuid, p_shelter_id uuid, p_household_id uuid) returns jsonb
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
  if (p_drill_id is not null or p_shelter_id is not null or p_household_id is not null) and
     (v_invite.drill_id is distinct from p_drill_id or v_invite.shelter_id is distinct from p_shelter_id
      or v_invite.household_id is distinct from p_household_id) then
    return jsonb_build_object('ok', false, 'code', 'INVITE_MISMATCH');
  end if;
  insert into public.drill_memberships (drill_id, user_id, role, shelter_id, household_id)
  values (v_invite.drill_id, v_uid, v_invite.role, v_invite.shelter_id, v_invite.household_id)
  on conflict (drill_id, user_id) do nothing;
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

create function public.accept_drill_invite(
  p_token text, p_drill_id uuid default null, p_shelter_id uuid default null, p_household_id uuid default null
) returns jsonb
language sql volatile security invoker set search_path = pg_catalog, public
as $$ select private.accept_drill_invite(p_token, p_drill_id, p_shelter_id, p_household_id) $$;

revoke all on function private.accept_drill_invite(text, uuid, uuid, uuid),
  public.accept_drill_invite(text, uuid, uuid, uuid) from public;
grant execute on function private.accept_drill_invite(text, uuid, uuid, uuid),
  public.accept_drill_invite(text, uuid, uuid, uuid) to authenticated;
