-- The Entered-mark clear added in 00287-00289 deliberately never compares
-- events.venue_name / events.location against LMS: both are derived through
-- Ops' own lookup tables (normalizeVenue, VENUE_LOCATION_NAMES) rather than
-- being raw LMS data, so comparing the resolved text would mass-clear every
-- Entered contract the moment one of those mappings changes in a deploy, not
-- just when a contract's actual venue/location moved in LMS.
--
-- Confirmed live (contract #00295): changing which venue/location a Venue
-- contract is booked against in LMS did NOT clear its Entered mark, since
-- venue_name/location simply aren't in sync-events' COMPARE_FIELDS at all --
-- a real gap, not the mapping-table risk the exclusion was guarding against.
--
-- Fix: track the raw LMS value behind each (fisc venue text for venue_name,
-- fiscd_location_id for a Venue contract's location -- the other three
-- departments already store location as raw text with no lookup involved, so
-- sync-events reuses that same value here) in two new columns, and diff
-- those instead of the resolved display text. Immune to a lookup-table edit
-- changing the resolved name for every row at once; still catches a genuine
-- LMS-side venue/location change on a single contract.
ALTER TABLE public.events ADD COLUMN IF NOT EXISTS lms_raw_venue1 text;
ALTER TABLE public.events ADD COLUMN IF NOT EXISTS lms_raw_location text;

NOTIFY pgrst, 'reload schema';
