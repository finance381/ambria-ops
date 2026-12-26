-- profiles_update's RLS policy is
--   USING ((auth.uid() = id) OR (user_role() = ANY (ARRAY['admin','auditor'])))
-- with no WITH CHECK, so Postgres reuses that same USING clause as the check.
-- That means there is no column-level restriction at all: any signed-in user
-- can call supabase.from('profiles').update({ role: 'admin', ... }).eq('id',
-- auth.uid()) directly (bypassing the app UI entirely) and the row still
-- satisfies "auth.uid() = id" afterwards, so the write goes through.
--
-- Users.jsx's own admin-editing-someone-else flow writes these same columns
-- directly (not via RPC), so the fix has to be column-level, not row-level:
-- a BEFORE UPDATE trigger that lets an admin/auditor (or a backend/service-role
-- write, which has no auth.uid()) change anything, but blocks a non-admin
-- caller from changing their OWN privilege/scope columns.

CREATE OR REPLACE FUNCTION public.fn_guard_profile_self_update()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  -- Backend/service-role writes (sync jobs, wallet trigger, etc.) have no
  -- auth.uid() and are always trusted.
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  -- Admins/auditors may freely edit any profile, including their own.
  IF user_role() = ANY (ARRAY['admin', 'auditor']) THEN
    RETURN NEW;
  END IF;

  -- Anyone else may not touch role, permissions, data-scope assignment or
  -- the active flag — on their own row (the only row RLS lets them reach)
  -- or otherwise.
  IF NEW.role IS DISTINCT FROM OLD.role
     OR NEW.desktop_permissions IS DISTINCT FROM OLD.desktop_permissions
     OR NEW.mobile_permissions IS DISTINCT FROM OLD.mobile_permissions
     OR NEW.data_scopes IS DISTINCT FROM OLD.data_scopes
     OR NEW.venue_ids IS DISTINCT FROM OLD.venue_ids
     OR NEW.category_ids IS DISTINCT FROM OLD.category_ids
     OR NEW.sub_category_ids IS DISTINCT FROM OLD.sub_category_ids
     OR NEW.department_ids IS DISTINCT FROM OLD.department_ids
     OR NEW.sub_department_ids IS DISTINCT FROM OLD.sub_department_ids
     OR NEW.event_dept_ids IS DISTINCT FROM OLD.event_dept_ids
     OR NEW.expense_type_ids IS DISTINCT FROM OLD.expense_type_ids
     OR NEW.expense_sub_type_ids IS DISTINCT FROM OLD.expense_sub_type_ids
     OR NEW.review_scopes IS DISTINCT FROM OLD.review_scopes
     OR NEW.active IS DISTINCT FROM OLD.active
     OR NEW.lms_user_id IS DISTINCT FROM OLD.lms_user_id
  THEN
    RAISE EXCEPTION 'permission denied: only an admin or auditor can change role, permissions or data-scope assignment' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_guard_profile_self_update ON public.profiles;
CREATE TRIGGER trg_guard_profile_self_update
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_guard_profile_self_update();
