-- A guest-facing decision is separate from private staff notes.
-- Older reviewed changes remain unlabelled; never infer a public reason from internal notes.
alter table public.fn_bookings add column amendment_outcome jsonb;
comment on column public.fn_bookings.amendment_outcome is 'Latest guest-facing decline decision, cleared when another change is requested or approved.';

create or replace function public.fn_staff_command(p_user uuid,p_action text,p_data jsonb default '{}')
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
      b.amendment_outcome:=null;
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
      else
        receipt:=btrim(coalesce(p_data->>'reason',''),E' \t\n\r');
        if jsonb_typeof(p_data->'reason') is distinct from 'string' or length(receipt) not between 5 and 500 then
          raise exception 'Enter a guest-facing decline reason (5–500 characters)';
        end if;
        b.amendment_outcome:=jsonb_build_object('decision','declined','kind',b.amendment->>'kind',
          'reason',receipt,'request',b.amendment,'reviewed_at',now());
      end if;
      b.amendment:=null;
      perform public.fn_enqueue('change-reviewed:'||b.id||':'||b.version,'guest.updated',b.id,b.guest_email,
        jsonb_build_object('amendment_outcome',b.amendment_outcome,'reviewed_booking',
          jsonb_build_object('guest_name',b.guest_name,'room_name',b.room_name,'check_in',b.check_in,'check_out',b.check_out)));
      -- Capture the outcome now so a delayed email cannot acquire a later decision or internal note.
    else raise exception 'Unknown booking action';
    end if;
    update public.fn_bookings set admin_notes=b.admin_notes,local_reference=b.local_reference,assigned_to=b.assigned_to,
      requested_ngn=b.requested_ngn,verified_ngn=b.verified_ngn,bank_snapshot=b.bank_snapshot,payment_status=b.payment_status,payment_report=b.payment_report,
      availability_checked_at=b.availability_checked_at,availability_checked_by=b.availability_checked_by,status=b.status,close_reason=b.close_reason,
      amendment=b.amendment,amendment_outcome=b.amendment_outcome,guest_name=b.guest_name,guest_phone=b.guest_phone,room_id=b.room_id,room_name=b.room_name,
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

create or replace function public.fn_guest_command(p_id uuid,p_link_version integer,p_action text,p_data jsonb default '{}')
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
      update public.fn_bookings set amendment=b.amendment,amendment_outcome=null,version=version+1,updated_at=now() where id=b.id returning * into b;
      perform public.fn_enqueue('change:'||b.id||':'||b.version,'management.change',b.id,(select management_email from public.fn_settings));
    else raise exception 'Unknown guest action'; end if;
    insert into public.fn_audit(action,entity_id) values('guest.'||p_action,b.id::text);
  end if;
  return to_jsonb(b);
end $$;

revoke execute on function public.fn_staff_command(uuid,text,jsonb), public.fn_guest_command(uuid,integer,text,jsonb) from public, anon, authenticated;
grant execute on function public.fn_staff_command(uuid,text,jsonb), public.fn_guest_command(uuid,integer,text,jsonb) to service_role;
