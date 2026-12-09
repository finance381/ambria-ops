-- initiate_transfer (00101) is the one wallet-transfer function left
-- without the hardening every other function in this file already has:
-- no SET search_path (confirm_transfer, cancel_transfer both have it), and
-- no positive-amount check (every other balance-moving RPC in this app
-- rejects p_amount_paise <= 0). Neither gap is exploitable for a real
-- wallet-balance exposure on its own -- initiate_transfer only ever
-- creates a pending wallet_transfers row, it never touches balance_paise
-- (confirm_transfer does that, and already has both) -- but a missing
-- search_path is a standing SECURITY DEFINER search-path-hijack risk in
-- general, and a zero/negative transfer request is a pointless row this
-- should reject the same way every sibling function already does. Fixed
-- by adding both, matching confirm_transfer/cancel_transfer's existing
-- pattern exactly. Everything else is unchanged from 00101.
CREATE OR REPLACE FUNCTION public.initiate_transfer(
  p_to_user_id uuid,
  p_amount_paise bigint,
  p_description text DEFAULT ''::text,
  p_sender_image text DEFAULT NULL::text,
  p_transfer_date date DEFAULT NULL::date
)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_from_id uuid := auth.uid();
  v_wallet wallets%rowtype;
  v_transfer_id uuid;
  v_from_name text;
begin
  if v_from_id is null then
    raise exception 'auth required' using errcode = '28000';
  end if;
  if p_amount_paise is null or p_amount_paise <= 0 then
    raise exception 'Amount must be positive';
  end if;
  if v_from_id = p_to_user_id then
    raise exception 'Cannot transfer to yourself';
  end if;
  -- Auto-create recipient wallet if missing
  insert into wallets (user_id, balance_paise) values (p_to_user_id, 0) on conflict (user_id) do nothing;
  select * into v_wallet from wallets where user_id = v_from_id for update;
  if not found then raise exception 'Wallet not found'; end if;

  -- No balance change here anymore — debit and credit both happen together
  -- in confirm_transfer, so this only records the pending request.
  insert into wallet_transfers (from_user_id, to_user_id, amount_paise, description, sender_image_path, transfer_date)
  values (v_from_id, p_to_user_id, p_amount_paise, p_description, p_sender_image, coalesce(p_transfer_date, current_date))
  returning id into v_transfer_id;

  select name into v_from_name from profiles where id = v_from_id;
  perform fn_notify(
    p_to_user_id, 'transfer_sent', 'Transfer pending your confirmation',
    coalesce(v_from_name, 'Someone') || ' sent you ' || (p_amount_paise / 100.0)::numeric(12,2) || ' pts — confirm to accept it',
    'wallet:' || v_transfer_id
  );

  return v_transfer_id;
end;
$function$;

NOTIFY pgrst, 'reload schema';
