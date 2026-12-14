-- Reveal PIN removed by design: if an admin forgets a wallet's PIN, the fix
-- is to remove the lock and set a new one (fn_remove_wallet_lock /
-- fn_set_wallet_pin, both untouched), not to read the old one back. Storing
-- a way to display a PIN in plaintext on demand is itself the risk this
-- closes, not just the button that triggered it.
DROP FUNCTION IF EXISTS public.fn_get_wallet_pin(uuid);

NOTIFY pgrst, 'reload schema';
