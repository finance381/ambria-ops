-- Regression pass after the rpc_stock_summary timeout (00313): v_stock_live's
-- two "Unassigned" branches ran a correlated subquery against
-- venue_allocations/cs_venue_allocations *twice per catalog row* (once in
-- the SELECT list, once again in the WHERE clause) -- the same anti-pattern
-- that timed out rpc_stock_summary, just not yet at a scale that timed this
-- one out too. rpc_stock_summary's own `keys` CTE scans this view on every
-- call, so it compounds. Replaced both with a single grouped LEFT JOIN,
-- computed once and reused in SELECT and WHERE alike. Same byte-for-byte
-- view as 00305 otherwise.
CREATE OR REPLACE VIEW public.v_stock_live AS
SELECT 'inventory'::text AS item_source, va.item_id, va.venue_id, SUM(va.qty)::numeric AS live_qty
FROM public.venue_allocations va GROUP BY va.item_id, va.venue_id
UNION ALL
SELECT 'inventory'::text, i.id, NULL::integer,
       (i.qty - COALESCE(a.alloc_sum, 0))::numeric
FROM public.inventory_items i
LEFT JOIN (SELECT item_id, SUM(qty) AS alloc_sum FROM public.venue_allocations GROUP BY item_id) a ON a.item_id = i.id
WHERE (i.qty - COALESCE(a.alloc_sum, 0)) <> 0
UNION ALL
SELECT 'catering_store'::text, csa.item_id, csa.venue_id, SUM(csa.qty)
FROM public.cs_venue_allocations csa GROUP BY csa.item_id, csa.venue_id
UNION ALL
SELECT 'catering_store'::text, c.id, NULL::integer,
       (COALESCE(c.qty, 0) - COALESCE(ca.alloc_sum, 0))
FROM public.catering_store_items c
LEFT JOIN (SELECT item_id, SUM(qty) AS alloc_sum FROM public.cs_venue_allocations GROUP BY item_id) ca ON ca.item_id = c.id
WHERE (COALESCE(c.qty, 0) - COALESCE(ca.alloc_sum, 0)) <> 0;

NOTIFY pgrst, 'reload schema';
