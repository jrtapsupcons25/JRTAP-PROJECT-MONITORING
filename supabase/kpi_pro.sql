-- KPI PRO: production, quality/safety checks and scorecards on top of Site Ops.
-- Additive only: creates new kpi_* objects in siteops, changes no existing table.

create table siteops.kpi_activities (
  id bigint generated always as identity primary key,
  name text not null unique check (char_length(name) between 2 and 80),
  unit text not null check (char_length(unit) between 1 and 20),
  target_per_worker numeric check (target_per_worker > 0),  -- per worker per 8-hour day; null = not set yet
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table siteops.kpi_weights (
  scorecard text not null check (scorecard in ('project','supervisor','foreman','skilled','laborer')),
  indicator text not null check (indicator in ('schedule','productivity','quality','safety','attendance','reporting')),
  weight numeric not null check (weight >= 0 and weight <= 100),
  target numeric not null check (target > 0 and target <= 100),
  primary key (scorecard, indicator)
);

create table siteops.kpi_production (
  id bigint generated always as identity primary key,
  project_id bigint not null references siteops.projects(id),
  activity_id bigint not null references siteops.kpi_activities(id),
  work_date date not null,
  hours numeric not null default 8 check (hours > 0 and hours <= 16),
  quantity numeric not null check (quantity >= 0),
  accepted_quantity numeric check (accepted_quantity >= 0 and accepted_quantity <= quantity),
  target_per_worker numeric not null check (target_per_worker > 0),  -- copied at submission so later target changes never rewrite history
  notes text check (char_length(notes) <= 1000),
  status text not null default 'submitted' check (status in ('submitted','verified','rejected')),
  submitted_by uuid not null references siteops.team_members(id),
  submitted_at timestamptz not null default now(),
  verified_by uuid references siteops.team_members(id),
  verified_at timestamptz,
  decision_comment text check (char_length(decision_comment) <= 500),
  check (verified_by is distinct from submitted_by),
  check (status <> 'verified' or (accepted_quantity is not null and verified_by is not null))
);
create index kpi_production_project_date_idx on siteops.kpi_production (project_id, work_date);
create index kpi_production_activity_idx on siteops.kpi_production (activity_id);
create index kpi_production_submitted_by_idx on siteops.kpi_production (submitted_by);
create index kpi_production_verified_by_idx on siteops.kpi_production (verified_by);

create table siteops.kpi_production_crew (
  production_id bigint not null references siteops.kpi_production(id) on delete cascade,
  worker_id bigint not null references siteops.workers(id),
  primary key (production_id, worker_id)
);
create index kpi_production_crew_worker_idx on siteops.kpi_production_crew (worker_id);

create table siteops.kpi_checks (
  id bigint generated always as identity primary key,
  project_id bigint not null references siteops.projects(id),
  check_date date not null,
  kind text not null check (kind in ('quality','ppe','toolbox')),
  checked integer not null check (checked > 0),
  passed integer not null check (passed >= 0),
  notes text check (char_length(notes) <= 1000),
  logged_by uuid not null default auth.uid() references siteops.team_members(id),
  created_at timestamptz not null default now(),
  check (passed <= checked)
);
create index kpi_checks_project_date_idx on siteops.kpi_checks (project_id, check_date);
create index kpi_checks_logged_by_idx on siteops.kpi_checks (logged_by);

create table siteops.kpi_audit (
  id bigint generated always as identity primary key,
  production_id bigint not null,
  project_id bigint not null references siteops.projects(id),
  action text not null,
  detail jsonb not null default '{}',
  actor uuid,
  at timestamptz not null default now()
);
create index kpi_audit_project_idx on siteops.kpi_audit (project_id);
create index kpi_audit_production_idx on siteops.kpi_audit (production_id);

-- ---------- access ----------
alter table siteops.kpi_activities enable row level security;
alter table siteops.kpi_weights enable row level security;
alter table siteops.kpi_production enable row level security;
alter table siteops.kpi_production_crew enable row level security;
alter table siteops.kpi_checks enable row level security;
alter table siteops.kpi_audit enable row level security;

revoke all on siteops.kpi_activities, siteops.kpi_weights, siteops.kpi_production,
  siteops.kpi_production_crew, siteops.kpi_checks, siteops.kpi_audit from anon, authenticated;
grant select, insert, update on siteops.kpi_activities to authenticated;
grant select, update on siteops.kpi_weights to authenticated;
grant select on siteops.kpi_production, siteops.kpi_production_crew, siteops.kpi_audit to authenticated;
grant select, insert, delete on siteops.kpi_checks to authenticated;

create policy kpi_activities_read on siteops.kpi_activities for select to authenticated using ((select siteops.is_member()));
create policy kpi_activities_insert on siteops.kpi_activities for insert to authenticated with check ((select siteops.is_admin()));
create policy kpi_activities_update on siteops.kpi_activities for update to authenticated using ((select siteops.is_admin())) with check ((select siteops.is_admin()));
create policy kpi_weights_read on siteops.kpi_weights for select to authenticated using ((select siteops.is_member()));
create policy kpi_weights_update on siteops.kpi_weights for update to authenticated using ((select siteops.is_owner())) with check ((select siteops.is_owner()));
create policy kpi_production_read on siteops.kpi_production for select to authenticated using (siteops.can_access_project(project_id));
create policy kpi_crew_read on siteops.kpi_production_crew for select to authenticated using (
  exists (select 1 from siteops.kpi_production p where p.id = production_id and siteops.can_access_project(p.project_id)));
create policy kpi_checks_read on siteops.kpi_checks for select to authenticated using (siteops.can_access_project(project_id));
create policy kpi_checks_insert on siteops.kpi_checks for insert to authenticated with check (
  (select siteops.is_member()) and siteops.can_access_project(project_id) and logged_by = (select auth.uid()));
create policy kpi_checks_delete on siteops.kpi_checks for delete to authenticated using ((select siteops.is_admin()));
create policy kpi_audit_read on siteops.kpi_audit for select to authenticated using ((select siteops.is_admin()));

-- ---------- controlled writes ----------
create function siteops.kpi_submit_production(
  p_project_id bigint, p_activity_id bigint, p_work_date date, p_hours numeric,
  p_quantity numeric, p_worker_ids bigint[], p_notes text default null
) returns bigint language plpgsql security definer set search_path = '' as $$
declare v_id bigint; v_target numeric; v_ids bigint[];
begin
  if not (siteops.is_member() and siteops.can_access_project(p_project_id)) then
    raise exception 'You do not have access to this project.' using errcode = '42501';
  end if;
  if p_work_date > (now() at time zone 'Asia/Manila')::date then
    raise exception 'The work date cannot be in the future.';
  end if;
  select target_per_worker into v_target from siteops.kpi_activities where id = p_activity_id and active;
  if not found then raise exception 'That activity is not available.'; end if;
  if v_target is null then raise exception 'Set a daily target for this activity first (KPI > Setup).'; end if;
  select array_agg(distinct x) into v_ids from unnest(p_worker_ids) x;
  if coalesce(cardinality(v_ids), 0) = 0 then raise exception 'Select at least one worker.'; end if;
  if (select count(*) from siteops.workers w where w.id = any(v_ids) and w.project_id = p_project_id) <> cardinality(v_ids) then
    raise exception 'All workers must be on this project''s roster.';
  end if;
  insert into siteops.kpi_production (project_id, activity_id, work_date, hours, quantity, target_per_worker, notes, submitted_by)
  values (p_project_id, p_activity_id, p_work_date, p_hours, p_quantity, v_target, nullif(trim(p_notes), ''), auth.uid())
  returning id into v_id;
  insert into siteops.kpi_production_crew (production_id, worker_id) select v_id, unnest(v_ids);
  insert into siteops.kpi_audit (production_id, project_id, action, detail, actor)
  values (v_id, p_project_id, 'submitted', jsonb_build_object('quantity', p_quantity, 'workers', v_ids), auth.uid());
  return v_id;
end $$;

create function siteops.kpi_decide_production(
  p_id bigint, p_decision text, p_accepted_quantity numeric default null, p_comment text default null
) returns void language plpgsql security definer set search_path = '' as $$
declare r siteops.kpi_production;
begin
  if not siteops.is_admin() then
    raise exception 'Only the Owner or Admin can verify production.' using errcode = '42501';
  end if;
  select * into r from siteops.kpi_production where id = p_id for update;
  if not found then raise exception 'Record not found.'; end if;
  if p_decision in ('verified','rejected') then
    if r.status <> 'submitted' then raise exception 'This record was already decided.'; end if;
    if r.submitted_by = auth.uid() then raise exception 'You submitted this record, so someone else must verify it.'; end if;
    if p_decision = 'verified' and (p_accepted_quantity is null or p_accepted_quantity < 0 or p_accepted_quantity > r.quantity) then
      raise exception 'Accepted quantity must be between 0 and the submitted quantity.';
    end if;
    if p_decision = 'rejected' and coalesce(trim(p_comment), '') = '' then raise exception 'Give a reason for rejecting.'; end if;
    update siteops.kpi_production set status = p_decision,
      accepted_quantity = case when p_decision = 'verified' then p_accepted_quantity end,
      verified_by = auth.uid(), verified_at = now(), decision_comment = nullif(trim(p_comment), '') where id = p_id;
  elsif p_decision = 'reopened' then
    if r.status = 'submitted' then raise exception 'This record is still open.'; end if;
    if coalesce(trim(p_comment), '') = '' then raise exception 'Give a reason for reopening.'; end if;
    update siteops.kpi_production set status = 'submitted', accepted_quantity = null, verified_by = null,
      verified_at = null, decision_comment = null where id = p_id;
  else
    raise exception 'Unknown decision.';
  end if;
  insert into siteops.kpi_audit (production_id, project_id, action, detail, actor)
  values (p_id, r.project_id, p_decision, jsonb_build_object('before', r.accepted_quantity, 'after', p_accepted_quantity, 'comment', p_comment), auth.uid());
end $$;

-- ---------- scoring ----------
-- Raw project results for one month, in percent. Null always means "no data",
-- which is different from 0. Runs with the caller's own access rights.
create function siteops.kpi_project_actuals(p_month date)
returns table (project_id bigint, schedule numeric, productivity numeric, quality numeric, safety numeric, attendance numeric, reporting numeric)
language sql stable set search_path = '' as $$
  with m as (select date_trunc('month', p_month)::date d0, (date_trunc('month', p_month) + interval '1 month')::date d1),
  prod as (
    select p.project_id,
      sum(p.accepted_quantity / (p.target_per_worker * c.n * p.hours / 8) * c.n * p.hours) / sum(c.n * p.hours) * 100 productivity,
      avg(p.accepted_quantity / nullif(p.quantity, 0)) * 100 accepted
    from siteops.kpi_production p cross join m
    join lateral (select count(*)::numeric n from siteops.kpi_production_crew k where k.production_id = p.id) c on c.n > 0
    where p.status = 'verified' and p.work_date >= m.d0 and p.work_date < m.d1 group by 1),
  chk as (
    select k.project_id,
      100.0 * sum(k.passed) filter (where k.kind = 'quality') / sum(k.checked) filter (where k.kind = 'quality') q,
      100.0 * sum(k.passed) filter (where k.kind <> 'quality') / sum(k.checked) filter (where k.kind <> 'quality') s
    from siteops.kpi_checks k cross join m where k.check_date >= m.d0 and k.check_date < m.d1 group by 1),
  att as (
    select a.project_id, 100.0 * avg(case a.status when 'full' then 1 when 'half' then 0.5 else 0 end) att,
      count(distinct a.work_date) filter (where a.status <> 'absent') days
    from siteops.attendance a cross join m where a.work_date >= m.d0 and a.work_date < m.d1 group by 1),
  logs as (
    select l.project_id, count(distinct l.log_date) n
    from siteops.daily_logs l cross join m
    where l.log_date >= m.d0 and l.log_date < m.d1
      and exists (select 1 from siteops.attendance a where a.project_id = l.project_id and a.work_date = l.log_date and a.status <> 'absent')
    group by 1),
  prog as (
    select distinct on (u.project_id) u.project_id, u.percent_complete, u.update_date
    from siteops.progress_updates u cross join m where u.update_date >= m.d0 and u.update_date < m.d1
    order by u.project_id, u.update_date desc, u.id desc)
  select p.id,
    case when p.target_end_date > p.start_date and prog.update_date > p.start_date then
      prog.percent_complete / least(100, 100.0 * (prog.update_date - p.start_date) / (p.target_end_date - p.start_date)) * 100 end,
    prod.productivity, coalesce(chk.q, prod.accepted), chk.s, att.att,
    case when att.days > 0 then 100.0 * coalesce(logs.n, 0) / att.days end
  from siteops.projects p
  left join prod on prod.project_id = p.id left join chk on chk.project_id = p.id
  left join att on att.project_id = p.id left join logs on logs.project_id = p.id
  left join prog on prog.project_id = p.id
$$;

-- Turns raw results into one scorecard. Indicators without data are left out,
-- the rest is re-weighted, and "coverage" says how much of the card had data.
create function siteops.kpi_score(p_scorecard text, p_actuals jsonb)
returns jsonb language sql stable set search_path = '' as $$
  with x as (
    select w.indicator, w.weight, w.target, (p_actuals ->> w.indicator)::numeric actual
    from siteops.kpi_weights w where w.scorecard = p_scorecard and w.weight > 0),
  s as (select *, case when actual is not null then least(actual / target * 100, 100) end score from x)
  select jsonb_build_object(
    'score', round(sum(score * weight) filter (where actual is not null) / nullif(sum(weight) filter (where actual is not null), 0), 1),
    'coverage', round(100 * coalesce(sum(weight) filter (where actual is not null), 0) / nullif(sum(weight), 0)),
    'items', coalesce(jsonb_agg(jsonb_build_object('indicator', indicator, 'weight', weight, 'target', target,
      'actual', round(actual, 1), 'score', round(score, 1)) order by weight desc, indicator), '[]'))
  from s
$$;

create function siteops.kpi_project_scores(p_month date)
returns table (project_id bigint, project_name text, status text, result jsonb)
language sql stable set search_path = '' as $$
  select p.id, p.name, p.status, siteops.kpi_score('project', to_jsonb(a) - 'project_id')
  from siteops.kpi_project_actuals(p_month) a join siteops.projects p on p.id = a.project_id
$$;

create function siteops.kpi_card_for(p_position text)
returns text language sql immutable set search_path = '' as $$
  select case when p_position ~* 'supervisor' then 'supervisor'
    when p_position ~* '(foreman|head )' then 'foreman'
    when p_position ~* '^\s*labor' then 'laborer' else 'skilled' end
$$;

-- One row per person per project. Workers and laborers are scored on their own
-- output and attendance; foremen and supervisors on their whole site.
create function siteops.kpi_worker_scores(p_month date)
returns table (worker_id bigint, worker_name text, job_position text, project_id bigint, project_name text, scorecard text, result jsonb)
language sql stable set search_path = '' as $$
  with m as (select date_trunc('month', p_month)::date d0, (date_trunc('month', p_month) + interval '1 month')::date d1),
  site as (select * from siteops.kpi_project_actuals(p_month)),
  crew as (select p.id, p.hours, p.quantity, p.accepted_quantity, p.target_per_worker, k.worker_id,
      count(*) over (partition by p.id)::numeric n
    from siteops.kpi_production p join siteops.kpi_production_crew k on k.production_id = p.id cross join m
    where p.status = 'verified' and p.work_date >= m.d0 and p.work_date < m.d1),
  own as (select c.worker_id,
      sum(c.accepted_quantity / (c.target_per_worker * c.n * c.hours / 8) * c.hours) / sum(c.hours) * 100 productivity,
      avg(c.accepted_quantity / nullif(c.quantity, 0)) * 100 quality
    from crew c group by 1),
  att as (select a.worker_id, 100.0 * avg(case a.status when 'full' then 1 when 'half' then 0.5 else 0 end) attendance
    from siteops.attendance a cross join m where a.work_date >= m.d0 and a.work_date < m.d1 group by 1),
  w as (select wk.id, wk.full_name, coalesce(mp.job_position, wk.trade) pos, wk.project_id,
      siteops.kpi_card_for(coalesce(mp.job_position, wk.trade, '')) card
    from siteops.workers wk left join siteops.manpower mp on mp.id = wk.manpower_id)
  select w.id, w.full_name, w.pos, w.project_id, p.name, w.card,
    siteops.kpi_score(w.card, case when w.card in ('supervisor','foreman') then to_jsonb(site) - 'project_id'
      else jsonb_build_object('productivity', own.productivity, 'quality', own.quality, 'attendance', att.attendance, 'safety', site.safety) end)
  from w join siteops.projects p on p.id = w.project_id
  left join site on site.project_id = w.project_id
  left join own on own.worker_id = w.id left join att on att.worker_id = w.id
  where own.worker_id is not null or att.worker_id is not null
    or (w.card in ('supervisor','foreman') and coalesce(site.productivity, site.attendance) is not null)
$$;

revoke execute on function siteops.kpi_submit_production(bigint,bigint,date,numeric,numeric,bigint[],text),
  siteops.kpi_decide_production(bigint,text,numeric,text), siteops.kpi_project_actuals(date),
  siteops.kpi_score(text,jsonb), siteops.kpi_project_scores(date), siteops.kpi_card_for(text),
  siteops.kpi_worker_scores(date) from public, anon;
grant execute on function siteops.kpi_submit_production(bigint,bigint,date,numeric,numeric,bigint[],text),
  siteops.kpi_decide_production(bigint,text,numeric,text), siteops.kpi_project_actuals(date),
  siteops.kpi_score(text,jsonb), siteops.kpi_project_scores(date), siteops.kpi_card_for(text),
  siteops.kpi_worker_scores(date) to authenticated;

-- ---------- starting setup (weights from the V1.0 spec; only measurable indicators) ----------
insert into siteops.kpi_weights (scorecard, indicator, weight, target) values
  ('project','productivity',20,95),('project','schedule',15,100),('project','quality',15,95),
  ('project','safety',10,100),('project','attendance',10,95),('project','reporting',5,100),
  ('supervisor','productivity',30,95),('supervisor','schedule',20,95),('supervisor','quality',20,95),
  ('supervisor','attendance',10,95),('supervisor','safety',10,100),('supervisor','reporting',10,100),
  ('foreman','productivity',35,95),('foreman','quality',25,95),('foreman','attendance',10,95),
  ('foreman','safety',10,100),('foreman','reporting',5,100),
  ('skilled','productivity',40,95),('skilled','quality',25,95),('skilled','attendance',15,95),('skilled','safety',10,100),
  ('laborer','productivity',35,95),('laborer','quality',20,95),('laborer','attendance',15,95),('laborer','safety',10,100);

-- Targets are left empty on purpose: the Owner sets them from real site output.
insert into siteops.kpi_activities (name, unit) values
  ('CHB laying','pcs'),('Plastering','sqm'),('Rebar fabrication','kg'),('Formworks','sqm'),
  ('Excavation','cu.m'),('Concrete pouring','cu.m'),('Tile setting','sqm'),('Painting','sqm');
