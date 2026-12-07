-- SYNC-02. Additive migration; no business data is modified by installation.
-- Execute on a disposable restored Supabase project before production.
begin;
alter table public.external_occupancies
  add column if not exists missing_since timestamptz,
  add column if not exists missing_observations integer not null default 0,
  add column if not exists last_missing_observed_at timestamptz,
  add column if not exists missing_required_observations integer not null default 2,
  add column if not exists missing_confirmed_at timestamptz,
  add column if not exists last_removed_at timestamptz;
alter table public.booking_requests
  add column if not exists external_sync_manual_hold boolean not null default false,
  add column if not exists external_sync_restore_revision bigint not null default 0;
alter table public.external_calendar_actions
  add column if not exists sync_review_signature text,
  add column if not exists sync_review_claimed_at timestamptz,
  add column if not exists sync_review_sent_at timestamptz;
create table if not exists public.external_calendar_feed_state (
  source text primary key check (source in ('booking','airbnb')),
  last_observed_at timestamptz not null
);
alter table public.external_calendar_feed_state enable row level security;
revoke all on public.external_calendar_feed_state from public, anon, authenticated;
grant select, insert, update on public.external_calendar_feed_state to service_role;

-- Preserve the existing lifetime booking counter trigger for every transition
-- except explicit restoration of an already counted external confirmation.
do $$
declare def text; enabled "char";
begin
  select pg_get_triggerdef(t.oid), t.tgenabled into def, enabled
  from pg_trigger t where t.tgrelid='public.booking_requests'::regclass
    and t.tgname='trg_increment_customer_booking_count_on_confirmation' and not t.tgisinternal;
  if def is not null and position('external_sync_restore_revision' in def)=0 then
    if def !~* 'AFTER UPDATE OF status ON (public\.)?booking_requests FOR EACH ROW EXECUTE FUNCTION' or enabled <> 'O' then
      raise exception 'Unexpected booking counter trigger; review migration before continuing.';
    end if;
    execute 'drop trigger trg_increment_customer_booking_count_on_confirmation on public.booking_requests';
    execute replace(def,'FOR EACH ROW EXECUTE FUNCTION',
      'FOR EACH ROW WHEN (NOT COALESCE(OLD.status = ''cancelled'' AND NEW.status = ''confirmed'' AND NEW.external_sync_restore_revision > OLD.external_sync_restore_revision, false)) EXECUTE FUNCTION');
  end if;
end $$;

-- Each provider is independent. A successful but incomplete snapshot cannot
-- remove an occupation until a second separated observation (three for a
-- simultaneous disappearance of multiple previously current future events).
create or replace function public.apply_external_calendar_snapshot(
  p_source text, p_rows jsonb, p_cancelled_uids text[], p_seen_at timestamptz, p_today date
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare claimed text; mass_count integer;
begin
  if p_source not in ('booking','airbnb') or p_seen_at is null or p_today is null or jsonb_typeof(p_rows) is distinct from 'array' or p_cancelled_uids is null then
    raise exception 'Invalid external snapshot';
  end if;
  if exists (select 1 from jsonb_to_recordset(p_rows) r(external_uid text,start_date date,end_date date)
    where r.external_uid is null or btrim(r.external_uid)='' or r.start_date is null or r.end_date is null or r.end_date<=r.start_date or r.external_uid=any(p_cancelled_uids))
    or (select count(*) from jsonb_to_recordset(p_rows) r(external_uid text)) <> (select count(distinct r.external_uid) from jsonb_to_recordset(p_rows) r(external_uid text)) then
    raise exception 'Invalid or ambiguous external snapshot rows';
  end if;
  insert into public.external_calendar_feed_state(source,last_observed_at) values(p_source,p_seen_at)
    on conflict(source) do update set last_observed_at=excluded.last_observed_at
    where external_calendar_feed_state.last_observed_at < excluded.last_observed_at returning source into claimed;
  if claimed is null then return jsonb_build_object('accepted',false); end if;
  select count(*) into mass_count from public.external_occupancies o
    where o.source=p_source and o.is_current and o.end_date>p_today
      and not (o.external_uid=any(p_cancelled_uids))
      and not exists(select 1 from jsonb_to_recordset(p_rows) r(external_uid text) where r.external_uid=o.external_uid);
  insert into public.external_occupancies(source,external_uid,start_date,end_date,is_current,last_seen_at,updated_at,missing_since,missing_observations,last_missing_observed_at,missing_required_observations,missing_confirmed_at)
    select p_source,r.external_uid,r.start_date,r.end_date,true,p_seen_at,p_seen_at,null,0,null,2,null
    from jsonb_to_recordset(p_rows) r(external_uid text,start_date date,end_date date)
    on conflict(source,external_uid) do update set start_date=excluded.start_date,end_date=excluded.end_date,
      is_current=true,last_seen_at=p_seen_at,updated_at=p_seen_at,missing_since=null,missing_observations=0,
      last_missing_observed_at=null,missing_required_observations=2,missing_confirmed_at=null;
  -- Explicit cancellation of a known UID; keep the local historical record.
  update public.external_occupancies o set is_current=false, missing_since=coalesce(o.missing_since,p_seen_at),
    missing_confirmed_at=coalesce(o.missing_confirmed_at,p_seen_at),last_removed_at=coalesce(o.missing_confirmed_at,p_seen_at),updated_at=p_seen_at
    where o.source=p_source and o.external_uid=any(p_cancelled_uids) and o.end_date>p_today and o.missing_confirmed_at is null;
  -- Completed stays can vanish naturally from a rolling feed; no booking cancellation.
  update public.external_occupancies o set is_current=false,updated_at=p_seen_at
    where o.source=p_source and o.is_current and o.end_date<=p_today
      and not exists(select 1 from jsonb_to_recordset(p_rows) r(external_uid text) where r.external_uid=o.external_uid);
  with missing as (
    select o.id, o.missing_observations+1 as observations,
      greatest(o.missing_required_observations,case when mass_count>=2 then 3 else 2 end) as required
    from public.external_occupancies o where o.source=p_source and o.end_date>p_today and o.missing_confirmed_at is null
      and (o.last_missing_observed_at is null or p_seen_at>=o.last_missing_observed_at+interval '4 minutes')
      and not exists(select 1 from jsonb_to_recordset(p_rows) r(external_uid text) where r.external_uid=o.external_uid)
      and not (o.external_uid=any(p_cancelled_uids))
  ) update public.external_occupancies o set missing_since=coalesce(o.missing_since,p_seen_at),
    missing_observations=m.observations,missing_required_observations=m.required,last_missing_observed_at=p_seen_at,
    is_current=case when m.observations>=m.required then false else o.is_current end,
    missing_confirmed_at=case when m.observations>=m.required then p_seen_at else null end,
    last_removed_at=case when m.observations>=m.required then p_seen_at else o.last_removed_at end,updated_at=p_seen_at
    from missing m where o.id=m.id;
  return jsonb_build_object('accepted',true,'suspicious',mass_count>=2,
    'confirmed_missing',coalesce((select jsonb_agg(o.external_uid) from public.external_occupancies o where o.source=p_source and o.end_date>p_today and o.missing_confirmed_at is not null),'[]'::jsonb),
    'pending_missing',coalesce((select jsonb_agg(o.external_uid) from public.external_occupancies o where o.source=p_source and o.end_date>p_today and o.missing_since is not null and o.missing_confirmed_at is null),'[]'::jsonb));
end $$;
revoke all on function public.apply_external_calendar_snapshot(text,jsonb,text[],timestamptz,date) from public,anon,authenticated;
grant execute on function public.apply_external_calendar_snapshot(text,jsonb,text[],timestamptz,date) to service_role;

-- Atomic update + audit event. All status changes retain the same booking ID.
-- Recheck the latest snapshot, link, current status, concurrent edit and every
-- independent active occupation before restoring or resizing. No financial writes.
create or replace function public.apply_external_booking_sync(
  p_booking_id uuid,p_action_id text,p_kind text,p_expected_updated_at timestamptz,
  p_expected_status text,p_snapshot_at timestamptz,p_start_date date default null,p_end_date date default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b public.booking_requests%rowtype; a public.external_calendar_actions%rowtype;
  o public.external_occupancies%rowtype; new_b public.booking_requests%rowtype;
  links integer; same_uid_links integer; latest timestamptz; prev jsonb; target_status text;
  target_start date; target_end date; hold boolean; stamp timestamptz:=clock_timestamp();
  today date:=(clock_timestamp() at time zone 'Europe/Paris')::date;
  active_statuses text[]:=array['pending','accepted','deposit_paid','paid','fully_paid','confirmed'];
  event_name text; event_label text; patch jsonb;
begin
  if p_kind not in ('cancel','restore','manual_restore','resume','dates') then raise exception 'Invalid sync action'; end if;
  -- Lock source-state rows before occupancy writes (same ordering as ingestion).
  perform 1 from public.external_calendar_feed_state order by source for update;
  lock table public.booking_requests in share row exclusive mode;
  lock table public.calendar_blocks in share row exclusive mode;
  lock table public.external_occupancies in share row exclusive mode;
  lock table public.external_calendar_actions in share row exclusive mode;
  select * into b from public.booking_requests where id=p_booking_id;
  if not found or b.source not in ('booking','booking_import','airbnb','airbnb_import') or b.source is null
    or b.status::text is distinct from p_expected_status or b.updated_at is distinct from p_expected_updated_at then
    return jsonb_build_object('outcome','stale');
  end if;
  select count(*) into links from public.external_calendar_actions x where x.is_active and x.status='applied' and x.action in ('convert','split','manual_periods')
    and (coalesce(to_jsonb(x.created_booking_ids),'[]'::jsonb) ? b.id::text or coalesce(to_jsonb(x.payload)->'created_booking_ids','[]'::jsonb) ? b.id::text);
  if links<>1 then return jsonb_build_object('outcome','review','reason','ambiguous_or_missing_link'); end if;
  select * into a from public.external_calendar_actions x where x.is_active and x.status='applied' and x.action in ('convert','split','manual_periods')
    and (coalesce(to_jsonb(x.created_booking_ids),'[]'::jsonb) ? b.id::text or coalesce(to_jsonb(x.payload)->'created_booking_ids','[]'::jsonb) ? b.id::text);
  select count(*) into same_uid_links from public.external_calendar_actions x where x.is_active and x.status='applied' and x.action in ('convert','split','manual_periods') and x.source=a.source and x.uid=a.uid;
  if a.source not in ('booking','airbnb') or a.uid is null or same_uid_links<>1 or b.source::text not in (a.source::text,a.source::text||'_import')
    or (p_kind<>'manual_restore' and a.id::text is distinct from p_action_id) then return jsonb_build_object('outcome','review','reason','ambiguous_or_missing_link'); end if;
  select * into o from public.external_occupancies where source=a.source and external_uid=a.uid;
  if p_kind<>'manual_restore' then
    select last_observed_at into latest from public.external_calendar_feed_state where source=a.source;
    if latest is null or latest is distinct from p_snapshot_at then return jsonb_build_object('outcome','stale'); end if;
  end if;
  if b.end_date<=today or (a.end_date<=today and p_kind<>'manual_restore') then return jsonb_build_object('outcome','review','reason','historical_stay'); end if;
  target_status:=b.status::text; target_start:=b.start_date; target_end:=b.end_date; hold:=b.external_sync_manual_hold;
  if p_kind='cancel' then
    if not (b.status::text=any(active_statuses)) or hold or o.id is null or o.is_current or o.missing_confirmed_at is null then return jsonb_build_object('outcome','stale'); end if;
    target_status:='cancelled'; event_name:='external_calendar_booking_cancelled'; event_label:='Annulation externe iCal';
  elsif p_kind in ('restore','manual_restore') then
    if b.status::text<>'cancelled' then return jsonb_build_object('outcome','stale'); end if;
    select e.metadata into prev from public.booking_events e where e.booking_request_id=b.id and e.event_type='external_calendar_booking_cancelled'
      and e.actor='system' and e.metadata->>'source'=a.source and e.metadata->>'external_uid'=a.uid
      and e.metadata->'changes'->>'status'='cancelled' and (e.metadata->>'synchronized_at')::timestamptz=b.cancelled_at
      order by e.created_at desc limit 1;
    if p_kind='restore' and (prev is null or not coalesce((prev->'previous'->>'status')=any(active_statuses),false)
      or o.id is null or not o.is_current or o.last_seen_at is distinct from p_snapshot_at or o.missing_since is not null
      or o.start_date is distinct from a.start_date or o.end_date is distinct from a.end_date
      or b.start_date::text is distinct from prev->'previous'->>'start_date' or b.end_date::text is distinct from prev->'previous'->>'end_date'
      or b.start_date<o.start_date or b.end_date>o.end_date) then return jsonb_build_object('outcome','review','reason','reactivation_identity_or_dates'); end if;
    if p_kind='manual_restore' and o.id is not null and o.is_current and o.missing_since is null and (b.start_date<o.start_date or b.end_date>o.end_date) then
      return jsonb_build_object('outcome','review','reason','reactivation_dates_changed'); end if;
    target_status:=case when (prev->'previous'->>'status')=any(active_statuses) then prev->'previous'->>'status' else 'confirmed' end;
    hold:=p_kind='manual_restore' and (o.id is null or not o.is_current or o.missing_since is not null);
    event_name:=case when p_kind='restore' then 'external_calendar_booking_restored' else 'external_calendar_booking_manually_reactivated' end;
    event_label:='Réactivation réservation externe';
  elsif p_kind='resume' then
    if not hold or not (b.status::text=any(active_statuses)) or o.id is null or not o.is_current or o.last_seen_at is distinct from p_snapshot_at then return jsonb_build_object('outcome','stale'); end if;
    hold:=false; event_name:='external_calendar_booking_tracking_resumed'; event_label:='Suivi iCal repris';
  else
    if not (b.status::text=any(active_statuses)) or hold or o.id is null or not o.is_current or o.last_seen_at is distinct from p_snapshot_at or p_start_date is distinct from o.start_date or p_end_date is distinct from o.end_date or p_end_date<=p_start_date then return jsonb_build_object('outcome','stale'); end if;
    if (select count(distinct value) from (select jsonb_array_elements_text(case when jsonb_typeof(to_jsonb(a.created_booking_ids))='array' then to_jsonb(a.created_booking_ids) else '[]'::jsonb end) as value union select jsonb_array_elements_text(case when jsonb_typeof(to_jsonb(a.payload)->'created_booking_ids')='array' then to_jsonb(a.payload)->'created_booking_ids' else '[]'::jsonb end)) q)<>1
      or (case when jsonb_typeof(to_jsonb(a.created_block_ids))='array' then jsonb_array_length(to_jsonb(a.created_block_ids)) else 0 end)>0
      or (case when jsonb_typeof(to_jsonb(a.payload)->'created_block_ids')='array' then jsonb_array_length(to_jsonb(a.payload)->'created_block_ids') else 0 end)>0 then return jsonb_build_object('outcome','review','reason','split_or_mixed_dates'); end if;
    target_start:=p_start_date; target_end:=p_end_date; event_name:='external_calendar_booking_dates_changed'; event_label:='Modification des dates iCal';
  end if;
  if p_kind in ('restore','manual_restore','dates') and (
    exists(select 1 from public.booking_requests x where x.id<>b.id and x.status::text=any(active_statuses) and x.start_date<target_end and x.end_date>target_start)
    or exists(select 1 from public.calendar_blocks x where x.start_date<target_end and x.end_date>target_start)
    or exists(select 1 from public.external_occupancies x where x.is_current and x.end_date<>x.start_date+1 and x.start_date<target_end and x.end_date>target_start and not (x.source=a.source and x.external_uid=a.uid))
  ) then return jsonb_build_object('outcome','review','reason','conflicting_occupation'); end if;
  new_b:=jsonb_populate_record(null::public.booking_requests,jsonb_build_object('status',target_status));
  if p_kind='resume' then
    update public.booking_requests set external_sync_manual_hold=false,updated_at=stamp where id=b.id;
  elsif p_kind='dates' then
    update public.booking_requests set start_date=target_start,end_date=target_end,nights=target_end-target_start,updated_at=stamp where id=b.id;
    update public.external_calendar_actions set start_date=target_start,end_date=target_end,updated_at=stamp where id=a.id;
  else
    update public.booking_requests set status=new_b.status,updated_at=stamp,
      cancelled_at=case when p_kind='cancel' then stamp else null end,
      external_sync_manual_hold=hold,
      external_sync_restore_revision=external_sync_restore_revision+case when p_kind in ('restore','manual_restore') and ((prev->'previous'->>'status')='confirmed' or b.confirmed_at is not null) then 1 else 0 end
      where id=b.id;
  end if;
  patch:=case when p_kind='dates' then jsonb_build_object('start_date',target_start,'end_date',target_end,'nights',target_end-target_start)
    when p_kind='resume' then jsonb_build_object('external_sync_manual_hold',false) else jsonb_build_object('status',target_status) end;
  insert into public.booking_events(booking_request_id,event_type,label,message,actor,metadata)
  values(b.id,event_name,event_label,'Synchronisation de la réservation externe liée.',case when p_kind='manual_restore' then 'admin' else 'system' end,
    jsonb_build_object('source',a.source,'external_uid',a.uid,'previous',jsonb_build_object('status',b.status,'start_date',b.start_date,'end_date',b.end_date),
      'changes',patch,'synchronized_at',stamp,'last_seen_at',o.last_seen_at,'missing_since',o.missing_since,'missing_confirmed_at',o.missing_confirmed_at,'manual_hold',hold));
  return jsonb_build_object('outcome','applied','status',target_status,'manual_hold',hold);
end $$;
revoke all on function public.apply_external_booking_sync(uuid,text,text,timestamptz,text,timestamptz,date,date) from public,anon,authenticated;
grant execute on function public.apply_external_booking_sync(uuid,text,text,timestamptz,text,timestamptz,date,date) to service_role;
commit;
