-- 133_fee_grace.sql — Per-intern manual fee GRACE PERIOD. Run after 132. Idempotent; safe to re-run.
--
-- An admin can grant an individual intern extra time to pay the internship fee. Until the moment stored
-- in profiles.fee_grace_until (a timestamptz; entered as a date + time in PKT in the admin UI) passes,
-- that intern's Week 2+ submissions are UNLOCKED even though the fee is not yet confirmed. The intern is
-- NOT treated as paid — payment_confirmed stays false and fee reminders still apply; they simply have a
-- later deadline. Once fee_grace_until passes (now() >= it), the Week-2 gate re-arms unless the fee has
-- since been admin-confirmed. Setting fee_grace_until = null clears the grace immediately.
--
-- Mirrors the admin_set_payment_confirmed (013) pattern: a SECURITY DEFINER setter gated to admins, and
-- the column added to protect_profile_columns so an intern can never self-grant grace.

alter table public.profiles add column if not exists fee_grace_until timestamptz;

-- Week-2+ gate: allow when the submitter is an admin, OR the fee is confirmed, OR an unexpired grace
-- window is in effect. INSERT-only, so it gates the first submission of a Week-2+ task and never grading.
create or replace function public.enforce_fee_before_week2()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_week      int;
  v_role      text;
  v_confirmed boolean;
  v_grace     timestamptz;
begin
  select week into v_week from public.tasks where id = new.task_id;
  if coalesce(v_week, 1) < 2 then
    return new;  -- Week 1 (or unknown) is free
  end if;
  select role, coalesce(payment_confirmed, false), fee_grace_until
    into v_role, v_confirmed, v_grace
    from public.profiles where id = new.user_id;
  if v_role = 'admin' then
    return new;  -- admins are never gated
  end if;
  if v_confirmed then
    return new;  -- fee confirmed by an admin
  end if;
  if v_grace is not null and now() < v_grace then
    return new;  -- inside an admin-granted grace window (extra time to pay)
  end if;
  raise exception 'FEE_REQUIRED: your internship fee must be confirmed by an admin before the Week 2 task.';
end; $$;

drop trigger if exists trg_fee_before_week2 on public.submissions;
create trigger trg_fee_before_week2
  before insert on public.submissions
  for each row execute function public.enforce_fee_before_week2();

-- Admin-only setter. `until` = null clears the grace. Students cannot call this to any effect (gated).
create or replace function public.admin_set_fee_grace(target uuid, until timestamptz)
returns void language plpgsql security definer set search_path = public as $$
begin
  if (select role from public.profiles where id = auth.uid()) <> 'admin' then
    raise exception 'not authorized';
  end if;
  update public.profiles set fee_grace_until = until where id = target;
end; $$;
grant execute on function public.admin_set_fee_grace(uuid, timestamptz) to authenticated;

-- Protect fee_grace_until from non-admin self-edit. Re-declared from the live 126 version with the new
-- column added to BOTH guard branches; every existing protection is preserved verbatim.
create or replace function public.protect_profile_columns()
returns trigger language plpgsql security definer set search_path = public as $$
declare caller_role text; caller_founder boolean; target_is_staff boolean;
begin
  if auth.uid() is null then return new; end if;              -- SQL editor / service role bypass
  select role, is_founder into caller_role, caller_founder from public.profiles where id = auth.uid();
  target_is_staff := (old.role = 'admin' or coalesce(old.is_founder, false));

  if (new.is_founder is distinct from old.is_founder) and coalesce(caller_founder, false) = false then
    new.is_founder := old.is_founder;
  end if;

  if coalesce(caller_role, 'student') <> 'admin' then
    -- non-admin (intern): locked. phone stays editable; country/dial_code/member_id do NOT.
    if old.domain_id is not null then new.domain_id := old.domain_id; end if;
    new.role := old.role; new.banned := old.banned; new.timeout_until := old.timeout_until;
    new.status := old.status; new.is_alumni := old.is_alumni; new.payment_confirmed := old.payment_confirmed;
    new.fee_grace_until := old.fee_grace_until;
    new.ram := old.ram; new.discord_id := old.discord_id; new.discord_username := old.discord_username;
    new.classroom_confirmed := old.classroom_confirmed; new.is_founder := old.is_founder;
    new.country := old.country; new.dial_code := old.dial_code; new.member_id := old.member_id;
  elsif target_is_staff and coalesce(caller_founder, false) = false and auth.uid() <> old.id then
    -- a non-founder admin must not touch another admin/founder's protected columns.
    new.role := old.role; new.banned := old.banned; new.timeout_until := old.timeout_until;
    new.status := old.status; new.is_alumni := old.is_alumni; new.payment_confirmed := old.payment_confirmed;
    new.fee_grace_until := old.fee_grace_until;
    new.ram := old.ram; new.domain_id := old.domain_id;
    new.discord_id := old.discord_id; new.discord_username := old.discord_username;
    new.classroom_confirmed := old.classroom_confirmed; new.is_founder := old.is_founder;
    new.country := old.country; new.dial_code := old.dial_code; new.member_id := old.member_id;
  end if;
  -- (no blanket member_id lock anymore — admins/founders may re-issue an intern's ID)
  return new;
end; $$;
