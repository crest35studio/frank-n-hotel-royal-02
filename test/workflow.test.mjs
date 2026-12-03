import test from 'node:test';
import assert from 'node:assert/strict';
import {createDatabase,users} from '../scripts/local-db.mjs';
import {bookingInput,capabilities,createHandler,digest,guestView,signLink,verifyLink,roomInput,messageContent} from '../supabase/functions/_shared/core.mjs';
const secret='TEST-CAPABILITY-KEY-32-CHARACTERS-MINIMUM';
function dates(){const d=new Date();d.setUTCDate(d.getUTCDate()+10);const check_in=d.toISOString().slice(0,10);d.setUTCDate(d.getUTCDate()+2);return {check_in,check_out:d.toISOString().slice(0,10)};}
const payload=()=>({idempotency_key:crypto.randomUUID(),room_id:'10000000-0000-4000-8000-000000000006',...dates(),adults:2,children:0,guest_name:'Synthetic Guest',guest_email:'guest@example.test',guest_phone:'+2340000000000',requests:'Test booking only',expected_rate:105000});
const command=(rpc,role,action,data={})=>rpc('fn_staff_command',{p_user:users[role].id,p_action:action,p_data:data});
const create=async(rpc,input=payload())=>rpc('fn_booking_create',{p_data:input,p_hash:await digest(JSON.stringify(input))});
test('privacy, permissions, suspension and bank ownership are database enforced',async()=>{
  const {db,rpc}=await createDatabase();
  try{
    for(const role of ['manager','reservations','accounts','content'])await assert.rejects(command(rpc,role,'bank.get'),/Technical Administrator/);
    assert.equal((await command(rpc,'technical_admin','bank.get')).technical_email,'crest35studio@gmail.com');
    await assert.rejects(command(rpc,'technical_admin','bookings.list'),/Access denied/);
    await assert.rejects(command(rpc,'content','bookings.list'),/Access denied/);
    await assert.rejects(command(rpc,'manager','team.invite',{name:'Attempt',email:'evil@example.test',role:'manager'}),/cannot grant/);
    await assert.rejects(command(rpc,'manager','team.invite',{name:'Attempt',email:'evil@example.test',role:'reservations',can_verify:true}),/cannot grant/);
    const worker=await command(rpc,'manager','team.invite',{name:'New worker',email:'worker@example.test',role:'reservations'});
    assert.equal(worker.status,'invited');
    await assert.rejects(command(rpc,'manager','team.update',{id:worker.id,version:worker.version,role:'reservations',status:'active'}),/accept their invitation/);
    const list=await command(rpc,'manager','team.list');const target=list.find(s=>s.role==='reservations'&&s.status==='active');
    await command(rpc,'manager','team.update',{id:target.id,version:target.version,role:'reservations',status:'suspended'});
    await assert.rejects(command(rpc,'reservations','bookings.list'),/not active/);
    await db.exec('set role anon');
    await assert.rejects(db.query('select * from public.fn_bookings'),/permission denied/);
    await assert.rejects(db.query('select public.fn_me($1,$2)',[users.technical_admin.id,users.technical_admin.email]),/permission denied/);
    assert.equal((await db.query('select * from public.fn_catalog_version')).rows.length,1);
    await db.exec('reset role;set role authenticated');
    await assert.rejects(db.query('select * from public.fn_staff'),/permission denied/);
    await db.exec('reset role');
  }finally{await db.close();}
});
test('booking save, retry, availability gate, reported transfer, verification and confirmation',async()=>{
  const {db,rpc}=await createDatabase();
  try{
    const input=payload();let b=await create(rpc,input);const original=b;
    assert.equal((await command(rpc,'manager','bookings.list')).length,1);
    const retry=await create(rpc,input);assert.equal(b.id,retry.id);
    await assert.rejects(create(rpc,{...input,guest_name:'Changed request'}),/already used/);
    assert.equal((await db.query('select count(*)::int as n from fn_outbox')).rows[0].n,2);
    await assert.rejects(rpc('fn_guest_command',{p_id:b.id,p_link_version:1,p_action:'report_payment',p_data:{version:b.version,payer_name:'Test Guest',amount_ngn:210000}}),/availability/);
    await assert.rejects(command(rpc,'reservations','booking.release_payment',{id:b.id,version:b.version,requested_ngn:210000,availability_checked:true}),/Only a manager/);
    await command(rpc,'manager','booking.release_payment',{id:b.id,version:b.version,requested_ngn:210000,availability_checked:true});
    b=await command(rpc,'manager','booking.get',{id:b.id});assert.equal(b.payment_status,'awaiting');assert.equal(b.bank_snapshot.account_number,'0000000000');
    const settings=await command(rpc,'technical_admin','bank.get');
    await command(rpc,'technical_admin','bank.save',{version:settings.version,bank:{bank_name:'Another test bank',account_name:'TEST ONLY',account_number:'1111111111'}});
    b=await rpc('fn_guest_command',{p_id:b.id,p_link_version:1,p_action:'report_payment',p_data:{version:b.version,payer_name:'Synthetic Guest',amount_ngn:210000}});
    assert.equal(b.payment_status,'reported');assert.notEqual(b.status,'confirmed');assert.equal(Number(b.verified_ngn),0);assert.equal(b.bank_snapshot.account_number,'0000000000');
    await assert.rejects(command(rpc,'manager','booking.verify_payment',{id:b.id,version:b.version,verified_ngn:210000,receipt_reference:'MATCH-TEST'}),/permission required/);
    await assert.rejects(command(rpc,'manager','booking.confirm',{id:b.id,version:b.version,local_reference:'LOCAL-1'}),/verify payment/);
    await command(rpc,'accounts','booking.verify_payment',{id:b.id,version:b.version,verified_ngn:210000,receipt_reference:'MATCH-TEST'});
    b=await command(rpc,'manager','booking.get',{id:b.id});
    await command(rpc,'manager','booking.confirm',{id:b.id,version:b.version,local_reference:'LOCAL-TEST-1'});
    b=await command(rpc,'manager','booking.get',{id:b.id});assert.equal(b.status,'confirmed');assert.equal(b.total_ngn,original.total_ngn);
    const accounting=await command(rpc,'accounts','booking.get',{id:b.id});assert.equal(accounting.guest_email,undefined);assert.equal(accounting.admin_notes,undefined);
    assert.equal(guestView(b).admin_notes,undefined);assert.equal(guestView(b).assigned_to,undefined);
  }finally{await db.close();}
});
test('publishing changes fresh quotes, old quotes stay fixed, drafts stay private',async()=>{
  const {db,rpc}=await createDatabase();
  try{
    const first=await create(rpc);let room=(await command(rpc,'manager','rooms.list')).find(r=>r.id===first.room_id);
    await assert.rejects(command(rpc,'content','rooms.save',{id:room.id,version:room.version,draft:{...room.draft,price_ngn:110000}}),/Only a manager/);
    room=await command(rpc,'manager','rooms.save',{id:room.id,version:room.version,draft:{...room.draft,price_ngn:110000}});
    assert.equal(room.published.price_ngn,105000);
    await assert.rejects(command(rpc,'content','rooms.publish',{id:room.id,version:room.version}),/Access denied/);
    room=await command(rpc,'manager','rooms.publish',{id:room.id,version:room.version});
    assert.equal(room.published.price_ngn,110000);
    await assert.rejects(create(rpc),/rate changed/);
    const second=await create(rpc,{...payload(),expected_rate:110000});assert.equal(Number(second.total_ngn),220000);
    assert.equal(Number((await command(rpc,'manager','booking.get',{id:first.id})).total_ngn),210000);
    await assert.rejects(command(rpc,'manager','rooms.save',{id:room.id,version:1,draft:room.draft}),/record|room changed/i);
  }finally{await db.close();}
});
test('amendments preserve original details and payments until reviewed',async()=>{
  const {db,rpc}=await createDatabase();
  try{
    let b=await create(rpc);const original={...b};
    b=await rpc('fn_guest_command',{p_id:b.id,p_link_version:1,p_action:'request_change',p_data:{version:b.version,kind:'stay',room_id:'10000000-0000-4000-8000-000000000005',...dates()}});
    assert.equal(b.room_id,original.room_id);assert.equal(b.total_ngn,original.total_ngn);assert.ok(b.amendment);
    await assert.rejects(command(rpc,'reservations','booking.amendment',{id:b.id,version:b.version,approve:true}),/No pending change/);
    await command(rpc,'manager','booking.amendment',{id:b.id,version:b.version,approve:true,availability_checked:true,approved_total_ngn:240000});
    b=await command(rpc,'manager','booking.get',{id:b.id});assert.equal(b.room_id,'10000000-0000-4000-8000-000000000005');assert.equal(Number(b.total_ngn),240000);assert.equal(b.amendment,null);
  }finally{await db.close();}
});
test('capability signatures, expiry, revocation and public validation reject tampering',async()=>{
  const b={id:crypto.randomUUID(),link_version:1,link_expires_at:new Date(Date.now()+60000).toISOString()};
  const token=await signLink(b,secret);assert.equal((await verifyLink(token,secret)).id,b.id);
  await assert.rejects(verifyLink(token+'x',secret),/expired or invalid/);
  await assert.rejects(verifyLink(await signLink({...b,link_expires_at:'2000-01-01'},secret),secret),/expired or invalid/);
  assert.throws(()=>bookingInput({...payload(),expected_rate:-1}),/room rate/);
  assert.throws(()=>bookingInput({...payload(),adults:1.5}),/whole numbers/);
  assert.throws(()=>roomInput({draft:{name:'Room',description:'Test description',price_ngn:1,max_guests:2,amenities:[],photos:[{src:'javascript:alert(1)',alt:'Photo'}]}},'https://project.supabase.co'),/uploaded/);
  const {db,rpc}=await createDatabase();
  try{const booking=await create(rpc);await db.query('update fn_bookings set link_version=2 where id=$1',[booking.id]);await assert.rejects(rpc('fn_guest_command',{p_id:booking.id,p_link_version:1,p_action:'get'}),/expired or invalid/);}finally{await db.close();}
});
test('outbox claims do not double-send the same pending job and audit cannot be erased',async()=>{
  const {db,rpc}=await createDatabase();
  try{
    await create(rpc);const first=await rpc('fn_claim_messages');const second=await rpc('fn_claim_messages');assert.equal(first.length,2);assert.equal(second.length,0);
    await db.exec('set role service_role');await assert.rejects(db.query('delete from fn_audit'),/permission denied/);await db.exec('reset role');
  }finally{await db.close();}
});
test('gateway rejects untrusted origins, unauthenticated staff actions and client role spoofing',async()=>{
  const {db,rpc}=await createDatabase();
  const handler=createHandler({origins:['https://hotel.test'],linkSecret:secret,workerSecret:'worker',storageOrigin:'https://db.test',rpc,catalog:async()=>({rooms:[]}),authenticate:async()=>null,kick:()=>{},drain:async()=>({}),upload:async()=>({})});
  const request=(body,origin='https://hotel.test')=>new Request('https://api.test',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body)});
  try{
    assert.equal((await handler(request({action:'bank.save',data:{role:'technical_admin'}}))).status,401);
    assert.equal((await handler(request({action:'catalog'},'https://attacker.test'))).status,403);
    const created=await handler(request({action:'booking.create',data:payload()}));assert.equal(created.status,200);const result=await created.json();assert.equal(result.booking.payment_status,'not_requested');assert.equal(result.booking.bank_snapshot,null);assert.equal(result.booking.admin_notes,undefined);assert.ok(result.token);
    const failed=await handler(request({action:'guest.get',token:result.token+'x'}));assert.equal(failed.status,400);
  }finally{await db.close();}
});
test('emails distinguish a payment declaration from confirmation and use the correct destination link',async()=>{
  const booking={...payload(),id:crypto.randomUUID(),reference:'TEST-REFERENCE',room_name:'Standard',link_version:1,link_expires_at:new Date(Date.now()+60000).toISOString()};
  const guest=await messageContent({kind:'guest.reported'},booking,'https://hotel.test',secret);assert.match(guest.text,/not proof/);assert.match(guest.text,/#booking=/);assert.doesNotMatch(guest.text,/frank-n-hotel-admin/);
  const admin=await messageContent({kind:'management.new'},booking,'https://hotel.test',secret);assert.match(admin.text,/frank-n-hotel-admin.html#booking=/);assert.match(admin.text,/Sign in/);
});

test('replacement links revoke old access, and invitations can be reissued after suspension',async()=>{
  const {db,rpc}=await createDatabase();try{
    const b=await create(rpc);
    await command(rpc,'reservations','booking.resend_link',{id:b.id,version:b.version});
    await assert.rejects(rpc('fn_guest_command',{p_id:b.id,p_link_version:1,p_action:'get'}),/expired or invalid/);
    assert.equal((await rpc('fn_guest_command',{p_id:b.id,p_link_version:2,p_action:'get'})).id,b.id);
    const messages=(await db.query("select * from fn_outbox where kind='guest.link'")).rows;assert.equal(messages.length,1);assert.equal(messages[0].recipient,b.guest_email);
    let staff=await command(rpc,'manager','team.invite',{name:'Temporary Worker',email:'temporary@example.test',role:'content'});
    staff=await command(rpc,'manager','team.update',{id:staff.id,version:staff.version,role:'content',status:'suspended'});
    staff=await command(rpc,'manager','team.resend',{id:staff.id,version:staff.version});assert.equal(staff.status,'invited');
    await assert.rejects(command(rpc,'technical_admin','bank.save',{version:1,bank:{}}),/valid bank/);
  }finally{await db.close();}
});

test('legacy follow-up checks authority and conflicts; cutover blocks direct authenticated access',async()=>{
  const {db,rpc}=await createDatabase();try{
    const legacy=(role,action,data)=>rpc('fn_legacy_command',{p_user:users[role].id,p_action:action,p_data:data});
    const [enquiry]=await legacy('reservations','list',{table:'enquiries'});
    await legacy('reservations','update',{table:'enquiries',id:enquiry.id,etag:enquiry._etag,status:'read',admin_notes:'Following up'});
    await assert.rejects(legacy('reservations','update',{table:'enquiries',id:enquiry.id,etag:enquiry._etag,status:'replied'}),/record changed/);
    const [earlier]=await legacy('reservations','list',{table:'bookings'});
    await assert.rejects(legacy('reservations','update',{table:'bookings',id:earlier.id,etag:earlier._etag,status:'cancelled'}),/Only the manager/);
    await assert.rejects(legacy('content','list',{table:'enquiries'}),/Access denied/);
    await db.exec('grant all on bookings,enquiries to authenticated;grant insert on bookings to anon;');
    const fs=await import('node:fs/promises');await db.exec(await fs.readFile('ops/upgrade-access-cutover.sql','utf8'));
    await db.exec('set role authenticated');await assert.rejects(db.query('select * from enquiries'),/permission denied/);await db.exec('reset role;set role anon');await assert.rejects(db.query("insert into bookings(reference) values('BYPASS')"),/permission denied/);await db.exec('reset role');
    assert.equal((await legacy('manager','list',{table:'enquiries'}))[0].admin_notes,'Following up');
  }finally{await db.close();}
});

test('privileged staff cannot bypass authenticator verification through the API',async()=>{
  const {db,rpc}=await createDatabase();let aal='aal1';
  const handler=createHandler({requireMfa:true,origins:['https://hotel.test'],rpc,authenticate:async()=>({...users.technical_admin,email_confirmed_at:'2026-01-01',aal}),kick:()=>{}});
  const request=action=>new Request('https://api.test',{method:'POST',headers:{Origin:'https://hotel.test'},body:JSON.stringify({action})});
  try{
    assert.equal((await (await handler(request('me'))).json()).requires_mfa,true);
    assert.equal((await handler(request('bank.get'))).status,403);
    aal='aal2';assert.equal((await handler(request('bank.get'))).status,200);
  }finally{await db.close();}
});
