-- Additive only. Apply to a development database first. Never infer a production schema.
create table public.fn_settings (
  singleton boolean primary key default true check(singleton),
  technical_email text not null default 'crest35studio@gmail.com',
  management_email text not null default 'franknhotelsroyal@gmail.com',
  bank jsonb,
  version integer not null default 1
);
insert into public.fn_settings(singleton) values(true);

create table public.fn_staff (
  id uuid primary key default gen_random_uuid(),
  user_id uuid unique,
  email text not null unique check(email = lower(email)),
  name text not null,
  role text not null check(role in ('technical_admin','manager','reservations','accounts','content')),
  can_verify boolean not null default false,
  status text not null default 'invited' check(status in ('invited','active','suspended')),
  invite_expires_at timestamptz not null default now() + interval '7 days',
  version integer not null default 1,
  created_at timestamptz not null default now()
);
create table public.fn_rooms (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check(slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  draft jsonb not null,
  published jsonb,
  version integer not null default 1,
  updated_at timestamptz not null default now()
);
create table public.fn_catalog_version (
  singleton boolean primary key default true check(singleton),
  revision bigint not null default 1
);
insert into public.fn_catalog_version(singleton) values(true);

create table public.fn_bookings (
  id uuid primary key default gen_random_uuid(),
  reference text not null unique,
  idempotency_key uuid not null unique,
  request_hash text not null,
  room_id uuid not null references public.fn_rooms(id),
  room_name text not null,
  check_in date not null,
  check_out date not null check(check_out > check_in),
  adults integer not null check(adults between 1 and 12),
  children integer not null default 0 check(children between 0 and 10),
  guest_name text not null,
  guest_email text not null,
  guest_phone text not null,
  requests text not null default '',
  unit_ngn numeric(12,2) not null check(unit_ngn > 0),
  total_ngn numeric(12,2) not null check(total_ngn > 0),
  requested_ngn numeric(12,2) check(requested_ngn > 0 and requested_ngn <= total_ngn),
  verified_ngn numeric(12,2) not null default 0 check(verified_ngn >= 0),
  status text not null default 'new' check(status in ('new','handling','awaiting_payment','confirmed','closed')),
  payment_status text not null default 'not_requested' check(payment_status in ('not_requested','awaiting','reported','verified','discrepancy')),
  bank_snapshot jsonb,
  payment_report jsonb,
  availability_checked_at timestamptz,
  availability_checked_by uuid references public.fn_staff(id),
  assigned_to uuid references public.fn_staff(id),
  local_reference text not null default '',
  admin_notes text not null default '',
  close_reason text,
  amendment jsonb,
  link_version integer not null default 1,
  link_expires_at timestamptz not null default now() + interval '30 days',
  version integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index fn_bookings_status_created on public.fn_bookings(status, created_at desc);
create index fn_bookings_payment_created on public.fn_bookings(payment_status, created_at desc);
create index fn_bookings_room on public.fn_bookings(room_id);
create index fn_bookings_assigned on public.fn_bookings(assigned_to);
create index fn_bookings_checker on public.fn_bookings(availability_checked_by);

create table public.fn_audit (
  id bigint generated always as identity primary key,
  actor uuid,
  action text not null,
  entity_id text,
  before_data jsonb,
  after_data jsonb,
  created_at timestamptz not null default now()
);
create index fn_audit_created on public.fn_audit(created_at desc);
create table public.fn_outbox (
  id uuid primary key default gen_random_uuid(),
  event_key text not null unique,
  kind text not null,
  booking_id uuid references public.fn_bookings(id),
  recipient text not null,
  payload jsonb not null default '{}',
  status text not null default 'pending' check(status in ('pending','sending','sent','failed')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  lease uuid,
  lease_until timestamptz,
  last_error text,
  sent_at timestamptz,
  created_at timestamptz not null default now()
);
create index fn_outbox_due on public.fn_outbox(next_attempt_at) where status in ('pending','sending');
create index fn_outbox_booking on public.fn_outbox(booking_id);
create table public.fn_rate_limits (
  key text primary key,
  hits integer not null default 1,
  resets_at timestamptz not null
);

-- No client role can read/write private tables. RLS is additional protection.
do $$ declare t text; begin
  foreach t in array array['fn_settings','fn_staff','fn_rooms','fn_bookings','fn_audit','fn_outbox','fn_rate_limits'] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('revoke all on public.%I from public, anon, authenticated',t);
    execute format('grant select, insert, update, delete on public.%I to service_role',t);
  end loop;
end $$;
revoke update, delete on public.fn_audit from service_role;
grant usage, select on sequence public.fn_audit_id_seq to service_role;
alter table public.fn_catalog_version enable row level security;
revoke all on public.fn_catalog_version from public, anon, authenticated;
grant select on public.fn_catalog_version to anon, authenticated;
grant select, update on public.fn_catalog_version to service_role;
create policy fn_catalog_read on public.fn_catalog_version for select to anon, authenticated using(true);
do $$ begin
  if exists(select 1 from pg_publication where pubname='supabase_realtime') then
    alter publication supabase_realtime add table public.fn_catalog_version;
  end if;
end $$;

-- All functions are SECURITY INVOKER and service-only. The API verifies identities.
create function public.fn_rate_limit(p_key text, p_max integer, p_seconds integer)
returns boolean language plpgsql set search_path='' as $$
declare n integer; begin
  insert into public.fn_rate_limits(key,resets_at) values(p_key,now()+make_interval(secs=>p_seconds))
  on conflict(key) do update set
    hits=case when fn_rate_limits.resets_at <= now() then 1 else fn_rate_limits.hits+1 end,
    resets_at=case when fn_rate_limits.resets_at <= now() then now()+make_interval(secs=>p_seconds) else fn_rate_limits.resets_at end
  returning hits into n;
  return n<=p_max;
end $$;

create function public.fn_enqueue(p_event text,p_kind text,p_booking uuid,p_recipient text,p_payload jsonb default '{}')
returns void language sql set search_path='' as $$
  insert into public.fn_outbox(event_key,kind,booking_id,recipient,payload)
  values(p_event,p_kind,p_booking,p_recipient,p_payload) on conflict(event_key) do nothing;
$$;

create function public.fn_me(p_user uuid,p_email text)
returns jsonb language plpgsql set search_path='' as $$
declare s public.fn_staff; begin
  -- Caller must supply the verified Auth identity, never request-body identity.
  if p_user is null or p_email is null then raise exception 'Sign in required'; end if;
  if lower(p_email)=(select technical_email from public.fn_settings) and not exists(select 1 from public.fn_staff where role='technical_admin') then
    insert into public.fn_staff(user_id,email,name,role,status)
    values(p_user,lower(p_email),'Technical Administrator','technical_admin','active') on conflict(email) do nothing;
  end if;
  select * into s from public.fn_staff where email=lower(p_email) for update;
  if not found or s.status='suspended' or (s.user_id is not null and s.user_id<>p_user) then raise exception 'Staff access is not active'; end if;
  if s.status='invited' then
    if s.invite_expires_at<=now() then raise exception 'Invitation expired'; end if;
    update public.fn_staff set user_id=p_user,status='active',version=version+1 where id=s.id returning * into s;
    insert into public.fn_audit(actor,action,entity_id) values(s.id,'staff.accepted',s.id::text);
  end if;
  return to_jsonb(s);
end $$;

create function public.fn_staff_command(p_user uuid,p_action text,p_data jsonb default '{}')
returns jsonb language plpgsql set search_path='' as $$
declare
  actor public.fn_staff; target public.fn_staff; room public.fn_rooms; old_room public.fn_rooms;
  b public.fn_bookings; old_b public.fn_bookings; settings public.fn_settings;
  result jsonb; doc jsonb; v_role text; v_status text; amount numeric; receipt text;
  wanted integer; page integer := greatest(0,least(coalesce((p_data->>'page')::integer,0),10000));
begin
  select * into actor from public.fn_staff where user_id=p_user and status='active' for share;
  if not found then raise exception 'Staff access is not active'; end if;
  select * into settings from public.fn_settings where singleton;
  if p_action='team.list' then
    if actor.role not in ('technical_admin','manager') then raise exception 'Access denied'; end if;
    return coalesce((select jsonb_agg(to_jsonb(s) order by s.created_at) from public.fn_staff s),'[]');
  elsif p_action in ('team.invite','team.update','team.resend') then
    if actor.role not in ('technical_admin','manager') then raise exception 'Access denied'; end if;
    if p_action='team.invite' then
      if lower(trim(p_data->>'email'))=settings.technical_email then raise exception 'The Technical Administrator account is provisioned separately'; end if;
      v_role:=p_data->>'role';
      if v_role not in ('manager','reservations','accounts','content') then raise exception 'Choose a staff role'; end if;
      if actor.role='manager' and (v_role not in ('reservations','content') or coalesce((p_data->>'can_verify')::boolean,false)) then raise exception 'Manager cannot grant this access'; end if;
      if length(trim(p_data->>'name')) not between 2 and 100 or (p_data->>'email') !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then raise exception 'Valid name and email required'; end if;
      insert into public.fn_staff(email,name,role,can_verify)
      values(lower(trim(p_data->>'email')),trim(p_data->>'name'),v_role,coalesce((p_data->>'can_verify')::boolean,false)) returning * into target;
      perform public.fn_enqueue('invite:'||target.id||':'||target.version,'staff.invite',null,target.email,jsonb_build_object('staff_id',target.id,'name',target.name));
    else
      select * into target from public.fn_staff where id=(p_data->>'id')::uuid for update;
      if not found or target.id=actor.id or target.role='technical_admin' then raise exception 'This account cannot be changed here'; end if;
      if actor.role='manager' and (target.role not in ('reservations','content') or target.can_verify) then raise exception 'Manager cannot change this account'; end if;
      if target.version<>coalesce((p_data->>'version')::integer,-1) then raise exception 'This record changed; refresh before saving'; end if;
      if p_action='team.resend' then
        if target.user_id is not null or target.status not in ('invited','suspended') then raise exception 'Only unaccepted invitations can be resent'; end if;
        update public.fn_staff set status='invited',invite_expires_at=now()+interval '7 days',version=version+1 where id=target.id returning * into target;
        perform public.fn_enqueue('invite:'||target.id||':'||target.version,'staff.invite',null,target.email,jsonb_build_object('staff_id',target.id,'name',target.name));
      else
        v_role:=p_data->>'role'; v_status:=p_data->>'status';
        if v_role not in ('manager','reservations','accounts','content') or v_status not in ('active','suspended') then raise exception 'Invalid account change'; end if;
        if v_status='active' and target.user_id is null then raise exception 'Staff must accept their invitation first'; end if;
        if actor.role='manager' and (v_role not in ('reservations','content') or coalesce((p_data->>'can_verify')::boolean,false)) then raise exception 'Manager cannot grant this access'; end if;
        update public.fn_staff set role=v_role,status=v_status,can_verify=coalesce((p_data->>'can_verify')::boolean,false),version=version+1 where id=target.id returning * into target;
      end if;
    end if;
    result:=to_jsonb(target);
    insert into public.fn_audit(actor,action,entity_id,after_data) values(actor.id,p_action,target.id::text,result);
    return result;
  elsif p_action='bank.get' then
    if actor.role<>'technical_admin' or actor.email<>settings.technical_email then raise exception 'Bank editing is reserved for the Technical Administrator'; end if;
    return to_jsonb(settings);
  elsif p_action='bank.save' then
    if actor.role<>'technical_admin' or actor.email<>settings.technical_email then raise exception 'Bank editing is reserved for the Technical Administrator'; end if;
    if settings.version<>coalesce((p_data->>'version')::integer,-1) then raise exception 'Bank settings changed; refresh'; end if;
    doc:=p_data->'bank';
    if coalesce(length(trim(doc->>'bank_name')),0) not between 2 and 100 or coalesce(length(trim(doc->>'account_name')),0) not between 2 and 150 or coalesce(doc->>'account_number','') !~ '^[0-9]{10}$' then raise exception 'Enter valid bank, account name and 10-digit account number'; end if;
    doc:=jsonb_build_object('bank_name',trim(doc->>'bank_name'),'account_name',trim(doc->>'account_name'),'account_number',doc->>'account_number');
    update public.fn_settings set bank=doc,version=version+1 where singleton and version=settings.version;
    if not found then raise exception 'Bank settings changed; refresh'; end if;
    insert into public.fn_audit(actor,action,entity_id,before_data,after_data) values(actor.id,p_action,'bank',settings.bank,doc);
    return jsonb_build_object('saved',true);
  elsif p_action='rooms.list' then
    if actor.role not in ('manager','content') then raise exception 'Access denied'; end if;
    return coalesce((select jsonb_agg(to_jsonb(r) order by r.updated_at desc) from public.fn_rooms r),'[]');
  elsif p_action in ('rooms.save','rooms.publish','rooms.unpublish') then
    if actor.role not in ('manager','content') or (p_action<>'rooms.save' and actor.role<>'manager') then raise exception 'Access denied'; end if;
    select * into room from public.fn_rooms where id=(p_data->>'id')::uuid for update;
    old_room:=room;
    if found and room.version<>coalesce((p_data->>'version')::integer,-1) then raise exception 'This room changed; refresh before saving'; end if;
    if p_action='rooms.save' then
      doc:=p_data->'draft';
      if jsonb_typeof(doc)<>'object' or length(trim(doc->>'name')) not between 2 and 100 or length(doc->>'description') not between 10 and 2000 or (doc->>'price_ngn')::numeric not between 1 and 10000000 or (doc->>'max_guests')::integer not between 1 and 12 or jsonb_typeof(doc->'photos')<>'array' or jsonb_array_length(doc->'photos')>8 then raise exception 'Room details are invalid'; end if;
      if actor.role='content' and room.id is not null and doc->'price_ngn' is distinct from room.draft->'price_ngn' then raise exception 'Only a manager can change a room price'; end if;
      if room.id is null then
        if actor.role='content' then raise exception 'A manager creates the category and sets its price first'; end if;
        insert into public.fn_rooms(slug,draft) values(p_data->>'slug',doc) returning * into room;
      else
        update public.fn_rooms set draft=doc,version=version+1,updated_at=now() where id=room.id returning * into room;
      end if;
    elsif room.id is null then raise exception 'Room not found';
    elsif p_action='rooms.publish' then
      if jsonb_array_length(room.draft->'photos')=0 then raise exception 'Add at least one room photo before publishing'; end if;
      update public.fn_rooms set published=draft,version=version+1,updated_at=now() where id=room.id returning * into room;
      update public.fn_catalog_version set revision=revision+1 where singleton;
    else
      update public.fn_rooms set published=null,version=version+1,updated_at=now() where id=room.id returning * into room;
      update public.fn_catalog_version set revision=revision+1 where singleton;
    end if;
    insert into public.fn_audit(actor,action,entity_id,before_data,after_data) values(actor.id,p_action,room.id::text,to_jsonb(old_room),to_jsonb(room));
    return to_jsonb(room);
  elsif p_action='bookings.list' then
    if actor.role not in ('manager','reservations','accounts') then raise exception 'Access denied'; end if;
    return coalesce((select jsonb_agg(x.data) from (
      select case when actor.role='accounts' then jsonb_build_object('id',booking_row.id,'reference',booking_row.reference,'guest_name',booking_row.guest_name,'total_ngn',booking_row.total_ngn,'requested_ngn',booking_row.requested_ngn,'verified_ngn',booking_row.verified_ngn,'payment_status',booking_row.payment_status,'payment_report',booking_row.payment_report,'version',booking_row.version,'created_at',booking_row.created_at)
      else to_jsonb(booking_row) end data from public.fn_bookings booking_row
      where (coalesce(p_data->>'status','')='' or booking_row.status=p_data->>'status')
      order by booking_row.created_at desc limit 50 offset page*50) x),'[]');
  elsif p_action like 'booking.%' then
    if actor.role not in ('manager','reservations','accounts') then raise exception 'Access denied'; end if;
    select * into b from public.fn_bookings where id=(p_data->>'id')::uuid for update;
    if not found then raise exception 'Booking not found'; end if;
    old_b:=b;
    if p_action='booking.get' then
      if actor.role='accounts' then return jsonb_build_object('id',b.id,'reference',b.reference,'guest_name',b.guest_name,'total_ngn',b.total_ngn,'requested_ngn',b.requested_ngn,'verified_ngn',b.verified_ngn,'payment_status',b.payment_status,'payment_report',b.payment_report,'version',b.version); end if;
      return to_jsonb(b);
    end if;
    if b.version<>coalesce((p_data->>'version')::integer,-1) then raise exception 'This booking changed; refresh before saving'; end if;
    if b.status='closed' then raise exception 'This request is closed'; end if;
    if p_action='booking.resend_link' then
      if actor.role not in ('manager','reservations') then raise exception 'Access denied'; end if;
      b.link_version:=b.link_version+1; b.link_expires_at:=now()+interval '30 days';
      perform public.fn_enqueue('new-link:'||b.id||':'||b.link_version,'guest.link',b.id,b.guest_email);
    elsif p_action='booking.followup' then
      if actor.role not in ('manager','reservations') then raise exception 'Access denied'; end if;
      b.admin_notes:=left(coalesce(p_data->>'admin_notes',''),4000);
      b.local_reference:=left(coalesce(p_data->>'local_reference',''),100);
      if coalesce((p_data->>'claim')::boolean,false) then b.assigned_to:=actor.id; end if;
      if b.status='new' then b.status:='handling'; end if;
    elsif p_action='booking.release_payment' then
      if actor.role<>'manager' then raise exception 'Only a manager can approve availability'; end if;
      if b.payment_status<>'not_requested' then raise exception 'Payment has already been requested'; end if;
      if coalesce((p_data->>'availability_checked')::boolean,false)=false then raise exception 'Confirm availability in the local booking system first'; end if;
      amount:=(p_data->>'requested_ngn')::numeric;
      if amount is null or amount<=0 or amount>b.total_ngn or settings.bank is null then raise exception 'Set valid payment amount and bank instructions first'; end if;
      b.requested_ngn:=amount; b.bank_snapshot:=settings.bank;
      b.availability_checked_at:=now(); b.availability_checked_by:=actor.id;
      b.status:='awaiting_payment'; b.payment_status:='awaiting';
      perform public.fn_enqueue('ready:'||b.id,'guest.ready',b.id,b.guest_email);
    elsif p_action='booking.verify_payment' then
      if actor.role<>'accounts' and not actor.can_verify then raise exception 'Payment-verification permission required'; end if;
      if b.requested_ngn is null or b.payment_status not in ('reported','discrepancy') then raise exception 'A reported transfer is required'; end if;
      amount:=(p_data->>'verified_ngn')::numeric;
      receipt:=trim(p_data->>'receipt_reference');
      if amount is null or amount<0 or amount>100000000 or coalesce(length(receipt),0) not between 3 and 150 then raise exception 'Enter the matched bank reference and amount actually received'; end if;
      b.verified_ngn:=amount;
      b.payment_status:=case when amount>=b.requested_ngn then 'verified' else 'discrepancy' end;
      b.payment_report:=b.payment_report||jsonb_build_object('verified_by',actor.id,'verified_at',now(),'receipt_reference',receipt);
    elsif p_action='booking.confirm' then
      if actor.role<>'manager' then raise exception 'Only a manager can confirm'; end if;
      if b.status='confirmed' then return jsonb_build_object('saved',true,'id',b.id,'version',b.version); end if;
      if b.availability_checked_at is null or b.payment_status<>'verified' or b.amendment is not null or length(trim(coalesce(p_data->>'local_reference',b.local_reference)))=0 then raise exception 'Check availability, verify payment, resolve changes and record the local booking reference first'; end if;
      b.local_reference:=left(coalesce(p_data->>'local_reference',b.local_reference),100); b.status:='confirmed';
      perform public.fn_enqueue('confirmed:'||b.id||':'||b.version,'guest.confirmed',b.id,b.guest_email);
    elsif p_action='booking.close' then
      if actor.role<>'manager' or coalesce(length(trim(p_data->>'reason')),0)<3 then raise exception 'Manager and closure reason required'; end if;
      b.status:='closed'; b.close_reason:=left(p_data->>'reason',1000);
    elsif p_action='booking.amendment' then
      if actor.role<>'manager' or b.amendment is null then raise exception 'No pending change to review'; end if;
      if coalesce((p_data->>'approve')::boolean,false) then
        if coalesce((p_data->>'availability_checked')::boolean,false)=false then raise exception 'Check the revised availability first'; end if;
        if b.amendment->>'kind'='contact' then
          b.guest_name:=b.amendment->>'guest_name'; b.guest_phone:=b.amendment->>'guest_phone';
        else
          select * into room from public.fn_rooms where id=(b.amendment->>'room_id')::uuid and published is not null for share;
          if not found then raise exception 'Requested room is not published'; end if;
          -- Explicit manager-approved amount; no silent rate change or refund.
          amount:=(p_data->>'approved_total_ngn')::numeric;
          if amount is null or amount<=0 or amount>100000000 then raise exception 'Enter the agreed revised total'; end if;
          if b.verified_ngn>amount then raise exception 'Received amount exceeds revised total; resolve credit/refund with management outside this panel before accepting'; end if;
          b.room_id:=room.id; b.room_name:=room.published->>'name';
          b.check_in:=(b.amendment->>'check_in')::date; b.check_out:=(b.amendment->>'check_out')::date;
          b.total_ngn:=amount; b.unit_ngn:=round(amount/(b.check_out-b.check_in),2);
          if b.requested_ngn is not null then
            b.requested_ngn:=(p_data->>'requested_ngn')::numeric;
            if b.requested_ngn is null or b.requested_ngn<=0 or b.requested_ngn>b.total_ngn then raise exception 'Enter revised required payment'; end if;
            b.payment_status:=case when b.verified_ngn>=b.requested_ngn then 'verified' else 'awaiting' end;
            b.status:='awaiting_payment';
          end if;
          b.availability_checked_at:=now(); b.availability_checked_by:=actor.id;
        end if;
      end if;
      b.amendment:=null;
      perform public.fn_enqueue('change-reviewed:'||b.id||':'||b.version,'guest.updated',b.id,b.guest_email);
    else raise exception 'Unknown booking action';
    end if;
    update public.fn_bookings set admin_notes=b.admin_notes,local_reference=b.local_reference,assigned_to=b.assigned_to,
      requested_ngn=b.requested_ngn,verified_ngn=b.verified_ngn,bank_snapshot=b.bank_snapshot,payment_status=b.payment_status,payment_report=b.payment_report,
      availability_checked_at=b.availability_checked_at,availability_checked_by=b.availability_checked_by,status=b.status,close_reason=b.close_reason,
      amendment=b.amendment,guest_name=b.guest_name,guest_phone=b.guest_phone,room_id=b.room_id,room_name=b.room_name,
      check_in=b.check_in,check_out=b.check_out,total_ngn=b.total_ngn,unit_ngn=b.unit_ngn,
      link_version=b.link_version,link_expires_at=b.link_expires_at,version=version+1,updated_at=now()
      where id=b.id returning * into b;
    insert into public.fn_audit(actor,action,entity_id,before_data,after_data) values(actor.id,p_action,b.id::text,to_jsonb(old_b),to_jsonb(b));
    return jsonb_build_object('id',b.id,'version',b.version,'saved',true);
  elsif p_action='audit.list' then
    if actor.role not in ('technical_admin','manager') then raise exception 'Access denied'; end if;
    -- Audit summaries omit guest/bank payloads for routine viewing.
    return coalesce((select jsonb_agg(to_jsonb(x)) from (select a.id,a.actor,s.name actor_name,a.action,a.entity_id,a.created_at from public.fn_audit a left join public.fn_staff s on s.id=a.actor order by a.id desc limit 50 offset page*50)x),'[]');
  elsif p_action='messages.list' then
    if actor.role not in ('technical_admin','manager') then raise exception 'Access denied'; end if;
    return coalesce((select jsonb_agg(to_jsonb(x)) from (select id,kind,booking_id,recipient,status,attempts,last_error,created_at from public.fn_outbox order by created_at desc limit 50 offset page*50)x),'[]');
  elsif p_action='messages.retry' then
    if actor.role not in ('technical_admin','manager') then raise exception 'Access denied'; end if;
    update public.fn_outbox set status='pending',attempts=0,next_attempt_at=now(),lease=null,lease_until=null,last_error=null where id=(p_data->>'id')::uuid and status='failed';
    if not found then raise exception 'Only failed messages can be retried'; end if;
    insert into public.fn_audit(actor,action,entity_id) values(actor.id,p_action,p_data->>'id');
    return jsonb_build_object('saved',true);
  end if;
  raise exception 'Unknown action';
end $$;

create function public.fn_booking_create(p_data jsonb,p_hash text)
returns jsonb language plpgsql set search_path='' as $$
declare b public.fn_bookings; r public.fn_rooms; nights integer; rate numeric; begin
  -- Serialize identical retry keys. A conflicting payload is never treated as a retry.
  perform pg_advisory_xact_lock(hashtextextended(p_data->>'idempotency_key',0));
  select * into b from public.fn_bookings where idempotency_key=(p_data->>'idempotency_key')::uuid;
  if found then
    if b.request_hash<>p_hash then raise exception 'This request key was already used; reload to start a new booking'; end if;
    return to_jsonb(b);
  end if;
  select * into r from public.fn_rooms where id=(p_data->>'room_id')::uuid and published is not null for share;
  if not found then raise exception 'This room is no longer published'; end if;
  if (p_data->>'check_in')::date < (now() at time zone 'Africa/Lagos')::date then raise exception 'Check-in cannot be in the past'; end if;
  nights:=(p_data->>'check_out')::date-(p_data->>'check_in')::date;
  if nights not between 1 and 90 then raise exception 'Stay must be between 1 and 90 nights'; end if;
  if (p_data->>'adults')::integer+(p_data->>'children')::integer>(r.published->>'max_guests')::integer then raise exception 'Guest count exceeds this category limit'; end if;
  rate:=(r.published->>'price_ngn')::numeric;
  if (p_data->>'expected_rate')::numeric is distinct from rate then raise exception 'The room rate changed. Review the current price before continuing'; end if;
  insert into public.fn_bookings(reference,idempotency_key,request_hash,room_id,room_name,check_in,check_out,adults,children,guest_name,guest_email,guest_phone,requests,unit_ngn,total_ngn)
  values('FNR-'||upper(substr(replace(gen_random_uuid()::text,'-',''),1,12)),(p_data->>'idempotency_key')::uuid,p_hash,r.id,r.published->>'name',(p_data->>'check_in')::date,(p_data->>'check_out')::date,
    (p_data->>'adults')::integer,(p_data->>'children')::integer,p_data->>'guest_name',p_data->>'guest_email',p_data->>'guest_phone',coalesce(p_data->>'requests',''),rate,rate*nights)
  returning * into b;
  perform public.fn_enqueue('new:'||b.id,'management.new',b.id,(select management_email from public.fn_settings));
  perform public.fn_enqueue('received:'||b.id,'guest.received',b.id,b.guest_email);
  insert into public.fn_audit(action,entity_id) values('booking.created',b.id::text);
  return to_jsonb(b);
end $$;

-- Keep existing records in place and expose them only through authorized staff actions.
-- Exact legacy table/column names were verified in the live dashboard on 2026-12-03.
create function public.fn_legacy_command(p_user uuid,p_action text,p_data jsonb default '{}')
returns jsonb language plpgsql set search_path='' as $$
declare actor public.fn_staff; tbl text:=p_data->>'table'; result jsonb; before_row jsonb; after_row jsonb;
  page integer:=greatest(0,least(coalesce((p_data->>'page')::integer,0),10000));
begin
  select * into actor from public.fn_staff where user_id=p_user and status='active' for share;
  if not found or actor.role not in ('manager','reservations') then raise exception 'Access denied'; end if;
  if tbl is null or tbl not in ('bookings','enquiries','concierge_sessions','guest_requests','testimonials','newsletter_subscribers') then raise exception 'Invalid history category'; end if;
  if tbl in ('testimonials','newsletter_subscribers') and actor.role<>'manager' then raise exception 'Access denied'; end if;
  if to_regclass('public.'||tbl) is null then return '[]'::jsonb; end if;
  if p_action='list' then
    execute format('select coalesce(jsonb_agg(row_data),''[]''::jsonb) from (select to_jsonb(t)||jsonb_build_object(''_etag'',md5(to_jsonb(t)::text)) row_data from public.%I t order by %I desc limit 50 offset $1) rows',tbl,case when tbl='newsletter_subscribers' then 'subscribed_at' else 'created_at' end) into result using page*50;
    return result;
  elsif p_action='update' then
    if tbl not in ('bookings','enquiries','testimonials') then raise exception 'This history is read-only'; end if;
    execute format('select to_jsonb(t) from public.%I t where id=$1 for update',tbl) into before_row using (p_data->>'id')::uuid;
    if before_row is null then raise exception 'Record not found'; end if;
    if md5(before_row::text) is distinct from p_data->>'etag' then raise exception 'This record changed; refresh before saving'; end if;
    if tbl='enquiries' then
      if coalesce(p_data->>'status','') not in ('unread','read','replied','archived') then raise exception 'Invalid enquiry status'; end if;
      execute 'update public.enquiries set status=$1,admin_notes=$2 where id=$3 returning to_jsonb(enquiries)' into after_row using p_data->>'status',left(coalesce(p_data->>'admin_notes',''),4000),(p_data->>'id')::uuid;
    elsif tbl='bookings' then
      if coalesce(p_data->>'status','') not in ('pending','confirmed','cancelled','completed') then raise exception 'Invalid earlier booking status'; end if;
      if actor.role<>'manager' and (p_data->>'status') is distinct from before_row->>'status' then raise exception 'Only the manager can change an earlier booking outcome'; end if;
      execute 'update public.bookings set status=$1,admin_notes=$2 where id=$3 returning to_jsonb(bookings)' into after_row using p_data->>'status',left(coalesce(p_data->>'admin_notes',''),4000),(p_data->>'id')::uuid;
    else
      if actor.role<>'manager' then raise exception 'Access denied'; end if;
      execute 'update public.testimonials set is_active=$1 where id=$2 returning to_jsonb(testimonials)' into after_row using (p_data->>'is_active')::boolean,(p_data->>'id')::uuid;
    end if;
    insert into public.fn_audit(actor,action,entity_id,before_data,after_data) values(actor.id,'legacy.'||tbl||'.update',p_data->>'id',before_row,after_row);
    return jsonb_build_object('saved',true);
  end if;
  raise exception 'Unknown history action';
end $$;

create function public.fn_guest_command(p_id uuid,p_link_version integer,p_action text,p_data jsonb default '{}')
returns jsonb language plpgsql set search_path='' as $$
declare b public.fn_bookings; r public.fn_rooms; begin
  -- Gateway has verified the HMAC capability; database enforces expiry/revocation again.
  select * into b from public.fn_bookings where id=p_id and link_version=p_link_version and link_expires_at>now() for update;
  if not found then raise exception 'Booking link expired or invalid'; end if;
  if p_action<>'get' then
    if b.status='closed' then raise exception 'This request is closed; contact the hotel'; end if;
    if b.version<>coalesce((p_data->>'version')::integer,-1) then raise exception 'Booking changed; refresh before continuing'; end if;
    if p_action='report_payment' then
      if b.bank_snapshot is null or b.availability_checked_at is null or b.requested_ngn is null then raise exception 'Please wait for availability confirmation before paying'; end if;
      if b.payment_status in ('reported','verified') then return to_jsonb(b); end if;
      if length(trim(p_data->>'payer_name')) not between 2 and 100 or coalesce((p_data->>'amount_ngn')::numeric,0)<=0 then raise exception 'Enter payer name and amount sent'; end if;
      update public.fn_bookings set payment_status='reported',payment_report=jsonb_build_object('payer_name',trim(p_data->>'payer_name'),'amount_ngn',(p_data->>'amount_ngn')::numeric,'transfer_reference',left(coalesce(p_data->>'transfer_reference',''),150),'reported_at',now()),version=version+1,updated_at=now() where id=b.id returning * into b;
      perform public.fn_enqueue('reported-admin:'||b.id||':'||b.version,'management.payment',b.id,(select management_email from public.fn_settings));
      perform public.fn_enqueue('reported-guest:'||b.id||':'||b.version,'guest.reported',b.id,b.guest_email);
    elsif p_action='request_change' then
      if b.amendment is not null then raise exception 'A change is already awaiting review'; end if;
      if p_data->>'kind'='stay' then
        select * into r from public.fn_rooms where id=(p_data->>'room_id')::uuid and published is not null;
        if not found or (p_data->>'check_in')::date<(now() at time zone 'Africa/Lagos')::date or (p_data->>'check_out')::date-(p_data->>'check_in')::date not between 1 and 90 then raise exception 'Choose a valid room and stay'; end if;
        if b.adults+b.children>(r.published->>'max_guests')::integer then raise exception 'The requested category cannot accommodate this guest count'; end if;
        b.amendment:=jsonb_build_object('kind','stay','room_id',r.id,'room_name',r.published->>'name','check_in',p_data->>'check_in','check_out',p_data->>'check_out','estimate_ngn',(r.published->>'price_ngn')::numeric*((p_data->>'check_out')::date-(p_data->>'check_in')::date));
      elsif p_data->>'kind'='contact' then
        if length(trim(p_data->>'guest_name')) not between 2 and 100 or length(trim(p_data->>'guest_phone')) not between 5 and 30 then raise exception 'Valid name and phone required'; end if;
        b.amendment:=jsonb_build_object('kind','contact','guest_name',trim(p_data->>'guest_name'),'guest_phone',trim(p_data->>'guest_phone'));
      else raise exception 'Invalid change type'; end if;
      update public.fn_bookings set amendment=b.amendment,version=version+1,updated_at=now() where id=b.id returning * into b;
      perform public.fn_enqueue('change:'||b.id||':'||b.version,'management.change',b.id,(select management_email from public.fn_settings));
    else raise exception 'Unknown guest action'; end if;
    insert into public.fn_audit(action,entity_id) values('guest.'||p_action,b.id::text);
  end if;
  return to_jsonb(b);
end $$;

create function public.fn_claim_messages()
returns setof public.fn_outbox language plpgsql set search_path='' as $$
begin
  delete from public.fn_rate_limits where resets_at < now()-interval '1 day';
  update public.fn_outbox set status='failed',lease=null,lease_until=null,last_error='Delivery attempts exhausted; review before retrying'
    where status='sending' and lease_until<now() and attempts>=5;
  return query with due as (
    select id from public.fn_outbox where attempts<5 and next_attempt_at<=now() and (status='pending' or (status='sending' and lease_until<now())) order by created_at for update skip locked limit 5
  ) update public.fn_outbox o set status='sending',attempts=attempts+1,lease=gen_random_uuid(),lease_until=now()+interval '2 minutes'
    from due where o.id=due.id returning o.*;
end $$;

do $$ declare f record; begin
  for f in select p.oid::regprocedure as signature from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname like 'fn_%' loop
    execute format('revoke execute on function %s from public, anon, authenticated',f.signature);
    execute format('grant execute on function %s to service_role',f.signature);
  end loop;
end $$;
