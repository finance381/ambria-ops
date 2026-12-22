-- Security review follow-up, item #5: of the 5 public storage buckets
-- flagged (images, briefs, receipts, broadcast-media, wa-inbound-media),
-- `briefs` is the only one with no legitimate reason to be public -- the
-- other four are deliberate, documented tradeoffs (receipts/broadcast-media/
-- wa-inbound-media need a permanent, Meta-fetchable or long-lived URL --
-- see 00035/00084 -- and images' own RLS already intends an open read).
--
-- `briefs` has zero objects ever stored in it, zero references anywhere in
-- src/ or supabase/, and no tracked migration even created it -- dead,
-- confirmed live. Dropped outright rather than just closed off.
--
-- storage.objects/storage.buckets both carry a protect_delete() trigger
-- that refuses a plain DELETE from the SQL editor ("Use the Storage API
-- instead") -- the bucket itself (and its now-zero objects) was removed
-- through the Supabase Dashboard's Storage UI instead of SQL. Only the
-- three RLS policies below are plain catalog DDL, unaffected by that
-- trigger, and were applied here as normal.
DROP POLICY IF EXISTS briefs_storage_read ON storage.objects;
DROP POLICY IF EXISTS briefs_storage_insert ON storage.objects;
DROP POLICY IF EXISTS briefs_storage_delete ON storage.objects;
