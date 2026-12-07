-- sync-events (catering: e.menuname || e[d+"catering"] || e[d+"menu"] || null)
-- falls back to LMS's raw numeric fiscd_menu code when menuname comes back
-- empty from LMS. Confirmed live against LMS's own API that these 5 events'
-- menuname has since resolved (code -> name is stable across every other
-- contract using the same code too, checked directly against LMS today):
--   2 -> Magnum - Veg, 4 -> Double Magnum - Veg, 6 -> Multi-Cuisine Veg,
--   8 -> Luxury Veg.
-- Not touching the other affected rows: the 4 events stuck on code "26"
-- have no menuname in LMS at all (genuine gap on LMS's side, not a sync
-- timing issue -- confirmed every contract ever using code 26 is blank),
-- and id 8800394's "Both" is a real Catering-endpoint value, not a code.
update events set catering = 'Double Magnum - Veg' where id = 8801477 and catering = '4';
update events set catering = 'Multi-Cuisine Veg'   where id = 8801470 and catering = '6';
update events set catering = 'Multi-Cuisine Veg'   where id = 8801397 and catering = '6';
update events set catering = 'Luxury Veg'          where id = 183180  and catering = '8';
update events set catering = 'Luxury Veg'          where id = 8801455 and catering = '8';
