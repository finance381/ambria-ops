-- receipt_counters predates this repo's migration history (no tracked
-- CREATE TABLE for it) -- confirmed live via introspection: its check
-- constraint only ever allowed mode_letter IN ('B','C'). Other Income
-- collection (00219/00220) started calling fn_next_receipt_no(fy, 'O') for
-- its own receipt series without ever widening this constraint, so every
-- Other Income collection attempt fails on the very first insert for a new
-- fy_code/mode_letter pair with "violates check constraint
-- receipt_counters_mode_letter_check".
ALTER TABLE public.receipt_counters DROP CONSTRAINT receipt_counters_mode_letter_check;
ALTER TABLE public.receipt_counters
  ADD CONSTRAINT receipt_counters_mode_letter_check
  CHECK (mode_letter = ANY (ARRAY['B'::bpchar, 'C'::bpchar, 'O'::bpchar]));
