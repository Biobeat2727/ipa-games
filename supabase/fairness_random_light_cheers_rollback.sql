-- Rollback for fairness_random_light_cheers.sql. Run between games only.
-- Removes the two new triggers and restores the original deadline guard.
-- Leaves the new columns/table in place (harmless). For the exact original
-- judge_buzz, also re-run supabase/atomic_buzz_judgment.sql afterwards
-- (not required: with no Cheers! rows the new judge_buzz takes the old path).

begin;

drop trigger if exists buzz_mark_cheers_group on public.buzzes;
drop trigger if exists rooms_copy_buzz_opened_at on public.rooms;
update public.app_settings set cheers_enabled = false where id = 1;

create or replace function public.enforce_buzz_response_deadline()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_is_double_tap boolean;
begin
  if tg_op = 'INSERT' then
    select coalesce(q.is_double_tap, false) into v_is_double_tap
    from public.questions as q
    where q.id = new.question_id;

    if not found then
      raise exception using
        errcode = '23503',
        message = 'Buzz question was not found';
    end if;

    new.response_deadline_at := clock_timestamp() + case
      when v_is_double_tap then interval '40 seconds'
      else interval '15 seconds'
    end;
    return new;
  end if;

  -- A client can never extend or replace the deadline established at insert.
  new.response_deadline_at := old.response_deadline_at;

  if new.response is distinct from old.response
    or new.response_submitted_at is distinct from old.response_submitted_at
  then
    if old.response_submitted_at is not null then
      raise exception using
        errcode = '55000',
        message = 'Response was already submitted';
    end if;

    if clock_timestamp() > old.response_deadline_at then
      raise exception using
        errcode = '55000',
        message = 'Response window has closed';
    end if;

    if new.response is null or btrim(new.response) = '' then
      raise exception using
        errcode = '22023',
        message = 'Response cannot be blank';
    end if;

    -- Never trust a timestamp supplied by the phone.
    new.response_submitted_at := clock_timestamp();
  end if;

  return new;
end;
$$;

commit;
