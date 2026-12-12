-- fn_profile_names_by_lms_id (00273) only ever resolved through
-- profiles.lms_user_id -- any LMS user with no mapped profile (sales staff
-- who never got an Ambria Ops login, or just not mapped yet) fell all the
-- way through to ContractList.jsx's own last-resort 'LMS user #<id>' string,
-- even though their real name is sitting right there in lms_users (mirrored
-- from LMS's get_user_list by lms-leads-sync, see 00211). fn_analytics_lms_user_names
-- (00211) already does this same profiles-then-lms_users chain for Analytics;
-- this just gives ContractList's salesperson badge the other half of the
-- chain its own comment already claimed to use.
--
-- Same unrestricted-to-authenticated posture as before (no admin/auditor
-- gate) -- 00273 deliberately didn't gate this, since every Events/Sales
-- user who opens the contract list should see who sold it, unlike Analytics.
create or replace function public.fn_profile_names_by_lms_id(p_lms_ids int[] default null)
returns table(lms_user_id text, name text)
language sql
security definer
set search_path to 'public'
as $$
  with prof as (
    select p.lms_user_id, p.name
    from public.profiles p
    where p.lms_user_id is not null
      and (p_lms_ids is null or p.lms_user_id = any(p_lms_ids::text[]))
  )
  select lms_user_id, name from prof
  union all
  select u.id::text, coalesce(nullif(u.full_name, ''), u.username)
  from public.lms_users u
  where (p_lms_ids is null or u.id = any(p_lms_ids))
    and u.id::text not in (select lms_user_id from prof);
$$;

revoke all on function public.fn_profile_names_by_lms_id(int[]) from public;
grant execute on function public.fn_profile_names_by_lms_id(int[]) to authenticated;

NOTIFY pgrst, 'reload schema';
