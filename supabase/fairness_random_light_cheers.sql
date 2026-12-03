-- Fairness update, part 1 (docs/fairness-update-spec.md sections 1, 3, 4).
-- Run once in the Supabase SQL editor BEFORE deploying the matching frontend.
-- Apply between games. Safe to re-run.
--
-- What this adds:
--   1. app_settings.cheers_enabled: the Cheers! on/off switch (starts OFF).
--      Flip it from the host screen, or in Supabase:
--        update public.app_settings set cheers_enabled = true where id = 1;
--      Read when each buzz is recorded, so flipping it mid-clue only affects
--      buzzes that land afterwards.
--   2. questions.buzz_opened_at: each clue's reveal instant, copied from
--      rooms.buzz_opened_at in the same statement that opens the buzzer.
--   3. buzzes.cheers: true for every team in a Cheers! group (2+ teams whose
--      buzzed_at is within 100 ms of the first buzz). Set by the database only.
--      All group members share one response_deadline_at = first + 250 ms + 15 s.
--   4. judge_buzz: Cheers! rules (wait for the whole group, judge every member,
--      earliest correct submission picks). With no Cheers! rows on a clue it runs
--      exactly the previous code path.
--
-- NOT changed: claim_buzz (acceptance, 150 ms allowance, buzzed_at stamping),
-- the pre-light lockout, scoring per judgment, Double Tap, Final Tap.
--
-- Rollback (between games): supabase/fairness_random_light_cheers_rollback.sql.
-- Turning the switch off is enough to get today's behaviour back without a rollback.

begin;

-- ── 1. The on/off switch ───────────────────────────────────────────────────

create table if not exists public.app_settings (
  id integer primary key default 1 check (id = 1),
  cheers_enabled boolean not null default false,
  updated_at timestamptz not null default now()
);

insert into public.app_settings (id) values (1) on conflict (id) do nothing;

alter table public.app_settings enable row level security;
drop policy if exists "app_settings_read" on public.app_settings;
create policy "app_settings_read" on public.app_settings for select using (true);
revoke insert, update, delete, truncate on public.app_settings from public, anon, authenticated;
grant select on public.app_settings to anon, authenticated;

create or replace function public.set_cheers_enabled(p_room_id uuid, p_enabled boolean)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.host_owns_room(p_room_id) then
    raise exception using errcode = '42501', message = 'Host is not authorized for this room';
  end if;

  update public.app_settings
  set cheers_enabled = coalesce(p_enabled, false),
      updated_at = now()
  where id = 1;

  return coalesce(p_enabled, false);
end;
$$;

revoke all on function public.set_cheers_enabled(uuid, boolean) from public, anon;
grant execute on function public.set_cheers_enabled(uuid, boolean) to authenticated;

-- ── 2. Per-clue reveal instant ─────────────────────────────────────────────

alter table public.questions
  add column if not exists buzz_opened_at timestamptz;

create or replace function public.copy_buzz_opened_at_to_question()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.buzz_opened_at is not null
    and new.current_question_id is not null
    and (new.buzz_opened_at is distinct from old.buzz_opened_at
         or new.current_question_id is distinct from old.current_question_id)
  then
    update public.questions
    set buzz_opened_at = new.buzz_opened_at
    where id = new.current_question_id;
  end if;
  return null;
end;
$$;

revoke all on function public.copy_buzz_opened_at_to_question() from public, anon, authenticated;

drop trigger if exists rooms_copy_buzz_opened_at on public.rooms;
create trigger rooms_copy_buzz_opened_at
after update of buzz_opened_at, current_question_id on public.rooms
for each row execute function public.copy_buzz_opened_at_to_question();

-- ── 3. Cheers! group ───────────────────────────────────────────────────────

alter table public.buzzes
  add column if not exists cheers boolean not null default false;

-- Named constants. CHEERS_WINDOW_MS = 100, CHEERS_SETTLE_MS = 250, 15 s answer.
-- Mirrored in src/lib/cheers.ts for display only; the database decides.
create or replace function public.cheers_window() returns interval
language sql immutable set search_path = '' as $$ select interval '100 milliseconds' $$;
create or replace function public.cheers_settle() returns interval
language sql immutable set search_path = '' as $$ select interval '250 milliseconds' $$;

-- The shared deadline a buzz should have if it belongs to a Cheers! group, or
-- null if it does not. Pure function of the clue's recorded buzzed_at values.
create or replace function public.cheers_shared_deadline(p_question_id uuid, p_buzzed_at timestamptz)
returns timestamptz
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_first timestamptz;
  v_count integer;
begin
  if exists (
    select 1 from public.questions as q
    where q.id = p_question_id
      and (coalesce(q.is_double_tap, false) or q.point_value is null)
  ) then
    return null;
  end if;

  select min(b.buzzed_at) into v_first
  from public.buzzes as b
  where b.question_id = p_question_id;

  if v_first is null or p_buzzed_at > v_first + public.cheers_window() then
    return null;
  end if;

  select count(*)::integer into v_count
  from public.buzzes as b
  where b.question_id = p_question_id
    and b.buzzed_at <= v_first + public.cheers_window();

  if v_count < 2 then
    return null;
  end if;

  return v_first + public.cheers_settle() + interval '15 seconds';
end;
$$;

revoke all on function public.cheers_shared_deadline(uuid, timestamptz) from public, anon, authenticated;

-- Same guard as server_authoritative_response_deadlines.sql, plus one allowed
-- change: the database (mark_cheers_group) may move a buzz into its Cheers!
-- group and set the shared deadline the database itself computes. Clients can
-- still never extend a deadline or set cheers.
create or replace function public.enforce_buzz_response_deadline()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_is_double_tap boolean;
  v_shared timestamptz;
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
    new.cheers := false;
    return new;
  end if;

  if new.cheers and not old.cheers
    and coalesce(current_setting('app.cheers_regroup', true), '') = 'on'
  then
    v_shared := public.cheers_shared_deadline(old.question_id, old.buzzed_at);
  end if;

  if v_shared is not null then
    new.cheers := true;
    new.response_deadline_at := v_shared;
  else
    -- A client can never extend or replace the deadline established at insert.
    new.cheers := old.cheers;
    new.response_deadline_at := old.response_deadline_at;
  end if;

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

revoke all on function public.enforce_buzz_response_deadline() from public, anon, authenticated;

-- After each new buzz: if Cheers! is on and this buzz makes 2+ buzzes within
-- 100 ms of the first, mark all of them and give them the shared deadline.
-- Runs inside claim_buzz's per-clue lock, after buzzed_at is final.
create or replace function public.mark_cheers_group()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_enabled boolean;
  v_first timestamptz;
begin
  select s.cheers_enabled into v_enabled from public.app_settings as s where s.id = 1;
  if not coalesce(v_enabled, false) then
    return null;
  end if;

  if public.cheers_shared_deadline(new.question_id, new.buzzed_at) is null then
    return null;
  end if;

  select min(b.buzzed_at) into v_first
  from public.buzzes as b
  where b.question_id = new.question_id;

  perform pg_catalog.set_config('app.cheers_regroup', 'on', true);
  update public.buzzes as b
  set cheers = true
  where b.question_id = new.question_id
    and b.buzzed_at <= v_first + public.cheers_window()
    and not b.cheers;
  perform pg_catalog.set_config('app.cheers_regroup', 'off', true);

  return null;
end;
$$;

revoke all on function public.mark_cheers_group() from public, anon, authenticated;

drop trigger if exists buzz_mark_cheers_group on public.buzzes;
create trigger buzz_mark_cheers_group
after insert on public.buzzes
for each row execute function public.mark_cheers_group();

-- ── 4. judge_buzz with Cheers! ─────────────────────────────────────────────
-- Same signature and return shape. Additions are marked "Cheers!".

create or replace function public.judge_buzz(
  p_room_id uuid,
  p_buzz_id uuid,
  p_outcome text,
  p_points integer
)
returns table (
  applied boolean,
  buzz_id uuid,
  team_id uuid,
  question_id uuid,
  outcome text,
  new_score integer,
  question_done boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_buzz public.buzzes%rowtype;
  v_team public.teams%rowtype;
  v_question public.questions%rowtype;
  v_round integer;
  v_new_score integer;
  v_question_done boolean;
  v_max_wager integer;
  v_cheers_first timestamptz;
  v_cheers_pick uuid;
begin
  if not public.host_owns_room(p_room_id) then
    raise exception using
      errcode = '42501',
      message = 'Host is not authorized for this room';
  end if;

  if p_outcome not in ('correct', 'wrong') then
    raise exception using
      errcode = '22023',
      message = 'Outcome must be correct or wrong';
  end if;

  select b.* into v_buzz
  from public.buzzes as b
  where b.id = p_buzz_id
  for update;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Buzz was not found';
  end if;

  select t.* into v_team
  from public.teams as t
  where t.id = v_buzz.team_id
    and t.room_id = p_room_id
  for update;

  if not found then
    raise exception using
      errcode = '22023',
      message = 'Buzz team does not belong to this room';
  end if;

  select q.* into v_question
  from public.questions as q
  join public.categories as c on c.id = q.category_id
  where q.id = v_buzz.question_id
    and c.room_id = p_room_id
  for update of q;

  if not found then
    raise exception using
      errcode = '22023',
      message = 'Buzz question does not belong to this room';
  end if;

  select c.round into v_round
  from public.categories as c
  where c.id = v_question.category_id;

  -- A retry after a lost response is a successful no-op. A conflicting second
  -- judgment is rejected so Correct and Wrong can never both change the score.
  if v_buzz.status <> 'pending' then
    if v_buzz.status::text <> p_outcome then
      raise exception using
        errcode = 'P0001',
        message = format('Buzz was already judged %s', v_buzz.status::text);
    end if;

    return query select
      false,
      v_buzz.id,
      v_buzz.team_id,
      v_buzz.question_id,
      v_buzz.status::text,
      v_team.score,
      v_question.is_answered;
    return;
  end if;

  if not exists (
    select 1 from public.rooms as r
    where r.id = p_room_id
      and r.current_question_id = v_buzz.question_id
      and r.status in ('round_1', 'round_2', 'round_3')
  ) then
    raise exception using
      errcode = '55000',
      message = 'This question is no longer active';
  end if;

  if p_points is null or p_points < 0 then
    raise exception using
      errcode = '22023',
      message = 'Point value must be non-negative';
  end if;

  if coalesce(v_question.is_double_tap, false) then
    v_max_wager := greatest(v_team.score, public.double_tap_floor(v_round));
    if p_points not between 5 and v_max_wager then
      raise exception using
        errcode = '22023',
        message = 'Double Tap wager is outside the allowed range';
    end if;
  elsif p_points is distinct from v_question.point_value then
    raise exception using
      errcode = '22023',
      message = 'Point value does not match the active question';
  end if;

  -- Cheers!: the group is judged first, and only once every member has
  -- submitted or the shared deadline has passed.
  if v_buzz.cheers then
    select min(b.buzzed_at) into v_cheers_first
    from public.buzzes as b
    where b.question_id = v_question.id and b.cheers;

    if clock_timestamp() < v_cheers_first + public.cheers_settle()
      or exists (
        select 1 from public.buzzes as b
        where b.question_id = v_question.id
          and b.cheers
          and b.response_submitted_at is null
          and clock_timestamp() <= b.response_deadline_at
      )
    then
      raise exception using
        errcode = '55000',
        message = 'Cheers! teams are still answering';
    end if;
  elsif exists (
    select 1 from public.buzzes as b
    where b.question_id = v_question.id
      and b.cheers
      and b.status = 'pending'
  ) then
    raise exception using
      errcode = '55000',
      message = 'Judge the Cheers! teams first';
  end if;

  if v_buzz.cheers then
    -- Cheers!: score this member exactly like any judgment.
    update public.buzzes
    set status = p_outcome::public.buzz_status
    where id = v_buzz.id;

    update public.teams
    set score = score + case when p_outcome = 'correct' then p_points else -p_points end
    where id = v_team.id
    returning score into v_new_score;

    if exists (
      select 1 from public.buzzes as b
      where b.question_id = v_question.id and b.cheers and b.status = 'pending'
    ) then
      v_question_done := false;
    else
      -- Whole group judged. Earliest correct submission picks next.
      select b.team_id into v_cheers_pick
      from public.buzzes as b
      where b.question_id = v_question.id and b.cheers and b.status = 'correct'
      order by b.response_submitted_at asc nulls last, b.buzzed_at asc
      limit 1;

      if v_cheers_pick is not null then
        update public.questions
        set is_answered = true,
            answered_by_team_id = v_cheers_pick
        where id = v_question.id;
        v_question_done := true;
      else
        -- Nobody in the group was right: continue down the normal queue.
        select not exists (
          select 1 from public.buzzes as remaining
          where remaining.question_id = v_question.id
            and remaining.status = 'pending'
        ) into v_question_done;

        if v_question_done then
          update public.questions
          set is_answered = true,
              answered_by_team_id = null
          where id = v_question.id;
        end if;
      end if;
    end if;
  elsif p_outcome = 'correct' then
    update public.buzzes
    set status = 'correct'
    where id = v_buzz.id;

    update public.teams
    set score = score + p_points
    where id = v_team.id
    returning score into v_new_score;

    update public.questions
    set is_answered = true,
        answered_by_team_id = v_team.id
    where id = v_question.id;

    v_question_done := true;
  else
    update public.buzzes
    set status = 'wrong'
    where id = v_buzz.id;

    update public.teams
    set score = score - p_points
    where id = v_team.id
    returning score into v_new_score;

    select not exists (
      select 1
      from public.buzzes as remaining
      where remaining.question_id = v_question.id
        and remaining.status = 'pending'
    ) into v_question_done;

    if v_question_done then
      update public.questions
      set is_answered = true,
          answered_by_team_id = null
      where id = v_question.id;
    end if;
  end if;

  return query select
    true,
    v_buzz.id,
    v_buzz.team_id,
    v_buzz.question_id,
    p_outcome,
    v_new_score,
    v_question_done;
end;
$$;

revoke all on function public.judge_buzz(uuid, uuid, text, integer) from public, anon;
grant execute on function public.judge_buzz(uuid, uuid, text, integer) to authenticated;

commit;
