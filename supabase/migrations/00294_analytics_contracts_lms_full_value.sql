-- Analytics' own "Values x2" switch (src/modules/analytics/Analytics.jsx)
-- blanket-doubles package_paise/advance_paise/venue_rental_paise/
-- venue_revenue_paise on every row when switched on, same LMS half-value
-- habit fn_analytics_contracts has always had to work around (see this
-- function's own history, 00207 onward). It had no way to skip a contract
-- LMS itself already entered at full value (see migration 00293's
-- lms_full_value column) -- adding it to the return set so the client can
-- gate the x2 per row. Same function body as 00245 otherwise.

drop function if exists public.fn_analytics_contracts(date, date, text);

create or replace function public.fn_analytics_contracts(p_from date, p_to date, p_basis text default 'contract')
returns table (
  department          text,
  contract_no         text,
  contract_date       date,
  first_function_date date,
  last_function_date  date,
  function_count      int,
  function_names      text,
  venue_name          text,
  client_name         text,
  salesperson         text,
  priority            text,
  enquiry_mode        text,
  contract_type       text,
  package_paise       bigint,
  advance_paise       bigint,
  lead_entry_date     date,
  venue_rental_paise  bigint,
  venue_revenue_paise bigint,
  data_issues         text,
  lms_full_value      boolean
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if not (
    public.user_can('admin.analytics')
    or exists (select 1 from public.profiles p where p.id = auth.uid() and p.role in ('admin', 'auditor'))
  ) then
    raise exception 'Not allowed';
  end if;

  return query
  with c as (
    select e.*,
      nullif(e.contract_date::text, '')::date as c_date,
      nullif(e.function_date::text, '')::date as f_date,
      -- name looked up now, so mapping an LMS id on the Users page fixes
      -- old contracts at once; an unmapped id shows as 'LMS user #<id>'
      coalesce(p.name, e.created_user_name,
               case when e.created_by_lms_id is not null then 'LMS user #' || e.created_by_lms_id::text end) as sales_name,
      -- this function's venue revenue: the venue rental when LMS has one;
      -- on a "Venue + Menu" package (no rental, menu value only) what is
      -- left of the menu value after the kitchen's share = LMS-Push menu
      -- rate (+ non-veg upgrade) x paying pax
      case
        when coalesce(e.venue_rental_paise, 0) > 0 then e.venue_rental_paise
        when coalesce(e.venue_menu_paise, 0) > 0 then
          -- some contracts carry the per-plate rate in the menu value
          -- (#00522: 2,332 on 450 pax); a "total" under Rs 100 a head is
          -- read as per plate and multiplied out
          greatest(0,
            (case when e.venue_menu_paise < 10000 * 100 and coalesce(e.total_amount_paise, 0) >= 10 * e.venue_menu_paise
                  then e.venue_menu_paise * greatest(0, coalesce(e.total_plates, 0) - coalesce(e.complementary_plates, 0))
                  else e.venue_menu_paise end)
            - round(coalesce(mr.rate, 0) * 100
                * greatest(0, coalesce(e.total_plates, 0) - coalesce(e.complementary_plates, 0))))::bigint
        else 0
      end as venue_rev,
      -- entries that look keyed in wrong (Venue contracts only), spelled out
      -- with what was entered and how it was counted, prefixed with the
      -- function so a multi-function contract shows which one
      case when e.department <> 'Venue' then null
        when coalesce(e.venue_rental_paise, 0) = 0 and coalesce(e.venue_menu_paise, 0) > 0
             and e.venue_menu_paise < 10000 * 100 and coalesce(e.total_amount_paise, 0) >= 10 * e.venue_menu_paise
          then coalesce(nullif(e.event_name, ''), 'Function') || coalesce(' ' || to_char(nullif(e.function_date::text, '')::date, 'DD Mon'), '') || ': '
            || 'menu value entered Rs ' || to_char(e.venue_menu_paise / 100, 'FM999,999,999')
            || ' for ' || greatest(0, coalesce(e.total_plates, 0) - coalesce(e.complementary_plates, 0)) || ' pax'
            || ' — that is the per-plate rate, not the total. Counted as Rs ' || to_char(e.venue_menu_paise / 100, 'FM999,999,999')
            || ' x ' || greatest(0, coalesce(e.total_plates, 0) - coalesce(e.complementary_plates, 0))
            || ' = Rs ' || to_char(e.venue_menu_paise / 100 * greatest(0, coalesce(e.total_plates, 0) - coalesce(e.complementary_plates, 0)), 'FM999,999,999')
        when coalesce(e.venue_rental_paise, 0) > 0 and e.venue_rental_paise < 10000 * 100
             and coalesce(e.total_amount_paise, 0) >= 20 * e.venue_rental_paise
          then coalesce(nullif(e.event_name, ''), 'Function') || coalesce(' ' || to_char(nullif(e.function_date::text, '')::date, 'DD Mon'), '') || ': '
            || 'venue rental entered Rs ' || to_char(e.venue_rental_paise / 100, 'FM999,999,999')
            || ' on a Rs ' || to_char(e.total_amount_paise / 100, 'FM999,999,999') || ' contract for '
            || coalesce(e.total_plates, 0) || ' pax — looks like a per-pax rate, not the rental'
        when coalesce(e.venue_rental_paise, 0) = 0 and coalesce(e.venue_menu_paise, 0) = 0
             and coalesce(e.total_amount_paise, 0) > 0
          then coalesce(nullif(e.event_name, ''), 'Function') || coalesce(' ' || to_char(nullif(e.function_date::text, '')::date, 'DD Mon'), '') || ': '
            || 'venue rental and menu value both empty (contract total Rs ' || to_char(e.total_amount_paise / 100, 'FM999,999,999')
            || ') — venue revenue counted as 0'
      end as issue
    -- each row with its contract's latest sync time (one window pass --
    -- a per-row subquery here made the whole function crawl)
    from (
      select ev.*, max(ev.synced_at) over (partition by ev.department, ev.contract_no) as grp_synced
      from events ev
      where ev.lms_cancelled_at is null and ev.merged_into_id is null
        -- the date filter up front, so only the asked-for contracts are
        -- worked on (every row of a contract shares its contract date and
        -- lead date). It used to apply only at the very end, after every
        -- contract ever synced had been computed -- statement timeouts.
        and (p_basis <> 'contract' or nullif(ev.contract_date::text, '')::date between p_from and p_to)
        and (p_basis <> 'lead' or ev.lead_entry_date is null or ev.lead_entry_date between p_from and p_to)
    ) e
    left join lateral (
      select mi.base_rate + case when e.catering ilike '%non%' then coalesce(ms.nv_upgrade, 0) else 0 end as rate
      from quote_menu_items mi
      left join quote_menu_settings ms on ms.variant = mi.variant
      where mi.variant = 'lms_push' and e.catering is not null
        and lower(e.catering) like lower(mi.label) || '%'
      order by length(mi.label) desc
      limit 1
    ) mr on e.department = 'Venue'
    left join lateral (
      select pr.name from profiles pr
      where pr.lms_user_id is not null and pr.lms_user_id::text = e.created_by_lms_id::text
      limit 1
    ) p on true
    where e.lms_cancelled_at is null
      and e.merged_into_id is null
      and coalesce(e.is_tentative, false) = false
      and coalesce(e.contract_no, '') <> ''
      -- a function edited in LMS (name / date / session) comes back under a
      -- new id and the old row stays live in events (#00313 SAGAN, #00537
      -- Lunch). Every sync touches all of a contract's current rows, so a
      -- row left 6h+ behind its siblings is no longer in LMS -- keep it out
      -- of function counts, function dates and venue revenue here.
      and (e.synced_at is null or e.synced_at >= coalesce(e.grp_synced, e.synced_at) - interval '6 hours')
  ),
  g0 as (
    select
      c.department as dept,
      c.contract_no as cno,
      max(c.c_date) as c_date,
      min(c.f_date) as ffd,
      max(c.f_date) as lfd,
      count(distinct coalesce(c.event_name, '') || '|' || coalesce(c.f_date::text, '') || '|' || coalesce(c.session, ''))::int as fcount,
      string_agg(distinct nullif(c.event_name, ''), ', ') as fnames,
      (array_agg(c.venue_name order by c.id desc))[1] as venue,
      (array_agg(c.client_name order by c.id desc))[1] as client,
      (array_agg(c.sales_name order by c.id desc))[1] as sales,
      (array_agg(c.priority order by c.id desc))[1] as prio,
      (array_agg(c.enquiry_mode order by c.id desc))[1] as enq,
      (array_agg(c.contract_type order by c.id desc))[1] as ctype,
      max(coalesce(c.total_amount_paise, 0))::bigint as pkg,
      max(coalesce(c.lms_advance_cash_paise, 0) + coalesce(c.lms_advance_bank_paise, 0))::bigint as adv,
      min(c.lead_entry_date) as lead_dt,
      (array_agg(right(regexp_replace(coalesce(c.contact_number, ''), '\D', '', 'g'), 10) order by c.id desc))[1] as ph,
      sum(coalesce(c.venue_rental_paise, 0))::bigint as rental,
      sum(coalesce(c.venue_rev, 0))::bigint as vrev,
      string_agg(distinct c.issue, ' || ') as issues,
      -- a contract-level LMS flag -- identical on every row of the same
      -- contract in practice, but OR'd across rows just in case a sibling
      -- row hasn't synced it yet
      bool_or(coalesce(c.lms_full_value, false)) as full_value
    from c
    group by c.department, c.contract_no
  ),
  -- the lead's date: LMS's own (Venue/Catering/Entertainment), else the
  -- date of a lead we synced for the same phone + department (on or before
  -- the contract). No contract-date fallback any more: it made every Decor
  -- contract (LMS keeps no lead date there) a same-month lead + conversion
  -- synced leads' phones cleaned once (it was re-done per contract)
  lp as materialized (
    select l.department as dept, right(regexp_replace(l.phone, '\D', '', 'g'), 10) as ph, l.entry_date
    from lms_leads l
    where l.phone is not null and l.entry_date is not null
  ),
  g as (
    select g0.*,
      coalesce(
        g0.lead_dt,
        (select min(lp.entry_date) from lp
          where lp.dept = g0.dept and length(g0.ph) = 10 and lp.ph = g0.ph
            and (g0.c_date is null or lp.entry_date <= g0.c_date))
      ) as ldate
    from g0
  )
  select g.dept, g.cno, g.c_date, g.ffd, g.lfd, g.fcount, g.fnames, g.venue, g.client,
         g.sales, g.prio, g.enq, g.ctype, g.pkg, g.adv, g.ldate, g.rental, g.vrev, g.issues, g.full_value
  from g
  where (case when p_basis = 'function' then g.ffd when p_basis = 'lead' then g.ldate else g.c_date end) between p_from and p_to
  order by g.c_date desc nulls last;
end;
$$;

grant execute on function public.fn_analytics_contracts(date, date, text) to authenticated;

NOTIFY pgrst, 'reload schema';
