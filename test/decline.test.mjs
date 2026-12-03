import test from 'node:test';
import assert from 'node:assert/strict';
import {createDatabase,users} from '../scripts/local-db.mjs';
import {createHandler,digest,guestView,messageContent,signLink} from '../supabase/functions/_shared/core.mjs';
const secret='DECLINE-TEST-LINK-SECRET-32-CHARACTERS';

test('declines require a public reason, preserve the booking and snapshot the email decision',async()=>{
  const {db,rpc}=await createDatabase();
  const cmd=(role,action,data)=>rpc('fn_staff_command',{p_user:users[role].id,p_action:action,p_data:data});
  const get=id=>cmd('manager','booking.get',{id});
  const guest=(b,action,data)=>rpc('fn_guest_command',{p_id:b.id,p_link_version:1,p_action:action,p_data:{version:b.version,...data}});
  try{
    const checkIn=new Date();checkIn.setUTCDate(checkIn.getUTCDate()+20);const checkOut=new Date(checkIn);checkOut.setUTCDate(checkOut.getUTCDate()+2);
    const input={idempotency_key:crypto.randomUUID(),room_id:'10000000-0000-4000-8000-000000000006',check_in:checkIn.toISOString().slice(0,10),check_out:checkOut.toISOString().slice(0,10),adults:2,children:0,guest_name:'Decline Test Guest',guest_email:'decline@example.test',guest_phone:'+2340000000000',requests:'Fictional test',expected_rate:105000};
    let b=await rpc('fn_booking_create',{p_data:input,p_hash:await digest(JSON.stringify(input))});
    const privateNote='PRIVATE STAFF NOTE: Do not disclose this account discussion.';
    await cmd('manager','booking.followup',{id:b.id,version:b.version,admin_notes:privateNote,local_reference:'LOCAL-DECLINE-TEST'});b=await get(b.id);
    await cmd('manager','booking.release_payment',{id:b.id,version:b.version,availability_checked:true,requested_ngn:100000});b=await get(b.id);
    b=await guest(b,'report_payment',{payer_name:b.guest_name,amount_ngn:100000,transfer_reference:'DECLINE-TRANSFER'});
    await cmd('accounts','booking.verify_payment',{id:b.id,version:b.version,verified_ngn:100000,receipt_reference:'DECLINE-MATCH'});b=await get(b.id);
    await cmd('manager','booking.confirm',{id:b.id,version:b.version,local_reference:'LOCAL-DECLINE-TEST'});b=await get(b.id);
    const original=b;
    b=await guest(b,'request_change',{kind:'stay',room_id:'10000000-0000-4000-8000-000000000005',check_in:b.check_in,check_out:b.check_out});
    const pending=b;const count=Number((await db.query('select count(*) as n from fn_outbox')).rows[0].n);
    for(const reason of [undefined,'',' \n\t ','four','x'.repeat(501),12345]){
      await assert.rejects(cmd('manager','booking.amendment',{id:b.id,version:b.version,approve:false,reason}),/guest-facing decline reason/);
    }
    await assert.rejects(cmd('reservations','booking.amendment',{id:b.id,version:b.version,approve:false,reason:'This is not allowed.'}),/No pending change/);
    assert.equal((await get(b.id)).version,pending.version);
    assert.equal(Number((await db.query('select count(*) as n from fn_outbox')).rows[0].n),count);
    const reason='The requested room is unavailable for those dates. Your current reservation is retained.';
    const handler=createHandler({origins:['https://hotel.test'],rpc,authenticate:async()=>({...users.manager,email_confirmed_at:'2026-01-01'}),kick:()=>{},linkSecret:secret});
    const request=(action,data,token)=>new Request('https://api.test',{method:'POST',headers:{Origin:'https://hotel.test'},body:JSON.stringify({action,data,token})});
    assert.equal((await handler(request('booking.amendment',{id:b.id,version:b.version,approve:false,reason:'  '}))).status,400);
    assert.equal((await handler(request('booking.amendment',{id:b.id,version:b.version,approve:false,reason:'  '+reason+'  '}))).status,200);
    b=await get(b.id);
    for(const key of ['reference','room_id','room_name','check_in','check_out','total_ngn','requested_ngn','verified_ngn','status','payment_status','local_reference','admin_notes','payment_report','bank_snapshot'])assert.deepEqual(b[key],original[key],key+' must be preserved');
    assert.equal(b.amendment,null);assert.equal(b.amendment_outcome.reason,reason);assert.equal(b.amendment_outcome.decision,'declined');
    assert.deepEqual(b.amendment_outcome.request,pending.amendment);
    const token=await signLink(b,secret);
    const publicResponse=await (await handler(request('guest.get',{},token))).json();
    assert.equal(publicResponse.booking.amendment_outcome.reason,reason);assert.equal(publicResponse.booking.admin_notes,undefined);
    assert.ok(!JSON.stringify(publicResponse).includes(privateNote));
    const job=(await db.query("select * from fn_outbox where booking_id=$1 and kind='guest.updated'",[b.id])).rows[0];
    assert.equal(job.payload.amendment_outcome.reason,reason);assert.ok(!JSON.stringify(job.payload).includes(privateNote));
    const audit=(await db.query("select * from fn_audit where entity_id=$1 and action='booking.amendment' order by id desc limit 1",[b.id])).rows[0];
    assert.deepEqual(audit.before_data.amendment,pending.amendment);assert.equal(audit.after_data.amendment_outcome.reason,reason);
    await assert.rejects(cmd('manager','booking.amendment',{id:b.id,version:pending.version,approve:false,reason}),/changed/);
    // Starting another request clears the previous banner, but cannot change a queued email.
    b=await guest(b,'request_change',{kind:'contact',guest_name:'Updated Test Name',guest_phone:'+2340000000022'});
    assert.equal(b.amendment_outcome,null);assert.equal(b.guest_name,original.guest_name);
    const secondReason='Please contact reception so we can verify the requested personal-detail correction.';
    await cmd('manager','booking.amendment',{id:b.id,version:b.version,approve:false,reason:secondReason});b=await get(b.id);
    const mail=await messageContent(job,b,'https://hotel.test',secret);
    assert.match(mail.subject,/Change request declined/);assert.ok(mail.text.includes(reason));assert.ok(!mail.text.includes(secondReason));assert.ok(!mail.text.includes(privateNote));assert.match(mail.text,/#booking=/);
    b=await guest(b,'request_change',{kind:'contact',guest_name:'Updated Test Name',guest_phone:'+2340000000022'});
    await cmd('manager','booking.amendment',{id:b.id,version:b.version,approve:true,availability_checked:true});b=await get(b.id);
    assert.equal(b.amendment_outcome,null);assert.equal(b.guest_name,'Updated Test Name');
    const approvedJob=(await db.query("select * from fn_outbox where booking_id=$1 and kind='guest.updated' order by created_at desc limit 1",[b.id])).rows[0];
    assert.doesNotMatch((await messageContent(approvedJob,b,'https://hotel.test',secret)).subject,/declined/);
    assert.equal(guestView(b).admin_notes,undefined);
    const access=(await db.query("select has_function_privilege('anon','public.fn_staff_command(uuid,text,jsonb)','execute') as anon, has_function_privilege('authenticated','public.fn_guest_command(uuid,integer,text,jsonb)','execute') as authenticated")).rows[0];
    assert.deepEqual(access,{anon:false,authenticated:false});
  }finally{await db.close();}
});

test('historical update emails never infer a decline from later booking state or private notes',async()=>{
  const b={id:crypto.randomUUID(),reference:'LEGACY-UPDATE',guest_name:'Test',room_name:'Suite',check_in:'2026-12-23',check_out:'2026-12-25',link_version:1,link_expires_at:new Date(Date.now()+60000).toISOString(),admin_notes:'PRIVATE HISTORY',amendment_outcome:{decision:'declined',reason:'A later decision'}};
  const mail=await messageContent({kind:'guest.updated',payload:{}},b,'https://hotel.test',secret);
  assert.doesNotMatch(mail.subject,/declined/);assert.doesNotMatch(mail.text,/A later decision|PRIVATE HISTORY/);
});
