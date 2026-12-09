-- Resolves a contract's real salesperson name, same chain
-- fn_analytics_contracts (00210) already uses: a mapped profiles.lms_user_id
-- beats the name frozen in at sync time (events.created_user_name), which
-- is null whenever the LMS user id wasn't mapped yet when that contract was
-- synced and never gets re-resolved afterwards. ContractList.jsx's own
-- "sales person" badge currently only ever reads that frozen, sometimes-
-- blank name -- this lets it resolve through the mapping instead, same as
-- Analytics already does, without gating it to admins/auditors the way
-- Analytics itself is (every Events/Sales user who opens the contract list
-- should see who sold it).
--
-- RLS on profiles only lets a user read their own row (same gap
-- fn_profile_names/00158 already routes around for auth-id lookups) --
-- this is that same function's shape, keyed by LMS user id instead.
--
-- profiles.lms_user_id is text (confirmed live: "operator does not exist:
-- text = integer" against an int[] param) -- same as 00211/00210's own
-- joins, which all compare it as ::text rather than assume a numeric type.
-- p_lms_ids stays int[] so the client can keep passing the plain numbers it
-- already has (events.created_by_lms_id) with no caller-side change; it's
-- cast to text[] here instead.
create or replace function public.fn_profile_names_by_lms_id(p_lms_ids int[] default null)
returns table(lms_user_id text, name text)
language sql
security definer
set search_path to 'public'
as $$
  select lms_user_id, name from public.profiles
  where lms_user_id is not null
    and (p_lms_ids is null or lms_user_id = any(p_lms_ids::text[]));
$$;

revoke all on function public.fn_profile_names_by_lms_id(int[]) from public;
grant execute on function public.fn_profile_names_by_lms_id(int[]) to authenticated;
