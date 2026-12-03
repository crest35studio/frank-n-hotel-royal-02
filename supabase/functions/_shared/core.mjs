const encoder = new TextEncoder();
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const roleLabels = {technical_admin:'Technical Administrator',manager:'Manager',reservations:'Reservations',accounts:'Payment verifier',content:'Content assistant'};
export function capabilities(staff) {
  const groups = {
    technical_admin:['team','bank','audit','messages'],
    manager:['bookings','rooms','publish','team','audit','messages','legacy'],
    reservations:['bookings','legacy'], accounts:['payments'], content:['rooms']
  };
  return [...(groups[staff.role] || []), ...((staff.can_verify || staff.role === 'accounts') ? ['verify'] : [])];
}
export function text(value, name, min=0, max=200) {
  if (typeof value !== 'string' || value.trim().length < min || value.trim().length > max) throw new Error(`Enter a valid ${name}`);
  return value.trim();
}
export function id(value) { if(!uuidPattern.test(value || '')) throw new Error('Invalid record identifier'); return value; }
export function number(value, name, min, max) {
  if(typeof value!=='number' || !Number.isFinite(value) || value<min || value>max) throw new Error(`Enter a valid ${name}`);
  return value;
}
export function day(value) {
  if(!/^\d{4}-\d{2}-\d{2}$/.test(value||'') || new Date(`${value}T12:00:00Z`).toISOString().slice(0,10)!==value) throw new Error('Enter a valid date');
  return value;
}
export function email(value) {
  const e=text(value,'email',5,254).toLowerCase();
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new Error('Enter a valid email');
  return e;
}
export function bookingInput(data) {
  const result={
    idempotency_key:id(data.idempotency_key),room_id:id(data.room_id),
    check_in:day(data.check_in),check_out:day(data.check_out),
    adults:number(data.adults,'adults',1,12),children:number(data.children,'children',0,10),
    guest_name:text(data.guest_name,'guest name',2,100),guest_email:email(data.guest_email),
    guest_phone:text(data.guest_phone,'phone number',5,30),requests:text(data.requests||'','special requests',0,2000),
    expected_rate:number(data.expected_rate,'room rate',1,10000000)
  };
  if(!Number.isInteger(result.adults)||!Number.isInteger(result.children)) throw new Error('Guest counts must be whole numbers');
  return result;
}
export function safePhoto(src, storageOrigin) {
  if(typeof src!=='string') return false;
  // Existing repository photos or uploaded photos from this exact project/bucket.
  if(/^[a-zA-Z0-9_-]+\.(jpg|jpeg|png|webp)$/.test(src)) return true;
  try { const u=new URL(src); return u.origin===storageOrigin && u.pathname.startsWith('/storage/v1/object/public/room-photos/') && !u.search && !u.hash && /\.webp$/.test(u.pathname); } catch { return false; }
}
export function roomInput(data,storageOrigin) {
  const d=data.draft||{};
  if(!Array.isArray(d.photos)||d.photos.length>8 || !Array.isArray(d.amenities)||d.amenities.length>20) throw new Error('Use up to 8 photos and 20 amenities');
  const draft={name:text(d.name,'room name',2,100),description:text(d.description,'description',10,2000),
    badge:text(d.badge||'','category label',0,60),price_ngn:number(d.price_ngn,'price',1,10000000),
    max_guests:number(d.max_guests,'maximum guests',1,12),
    amenities:d.amenities.map(a=>text(a,'amenity',1,80)),
    photos:d.photos.map(p=>{if(!safePhoto(p.src,storageOrigin)) throw new Error('Use an uploaded room photograph');return {src:p.src,alt:text(p.alt,'photo description',2,200)};})};
  if(!Number.isInteger(draft.max_guests)) throw new Error('Maximum guests must be a whole number');
  return {...data,draft};
}
export async function digest(value) {
  const bytes=await crypto.subtle.digest('SHA-256',encoder.encode(value));
  return Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
}
function b64(bytes) {return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');}
function unb64(value) {return Uint8Array.from(atob(value.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));}
async function key(secret) {
  if(!secret || secret.length<32) throw new Error('Booking link service is not configured');
  return crypto.subtle.importKey('raw',encoder.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
}
export async function signLink(b,secret) {
  const payload=b64(encoder.encode(JSON.stringify({id:b.id,v:b.link_version,exp:Math.floor(new Date(b.link_expires_at).getTime()/1000)})));
  const signature=await crypto.subtle.sign('HMAC',await key(secret),encoder.encode(payload));
  return `${payload}.${b64(signature)}`;
}
export async function verifyLink(token,secret) {
  try {
    if(typeof token!=='string'||token.length>600) throw new Error();
    const [payload,signature,extra]=token.split('.');
    if(extra || !signature || !await crypto.subtle.verify('HMAC',await key(secret),unb64(signature),encoder.encode(payload))) throw new Error();
    const decoded=JSON.parse(new TextDecoder().decode(unb64(payload)));
    id(decoded.id);
    if(!Number.isInteger(decoded.v)||!Number.isInteger(decoded.exp)||decoded.exp<=Date.now()/1000) throw new Error();
    return decoded;
  } catch {throw new Error('Booking link expired or invalid');}
}
export function guestView(b) {
  const fields=['id','reference','room_id','room_name','check_in','check_out','adults','children','guest_name','guest_email','guest_phone','requests','unit_ngn','total_ngn','requested_ngn','verified_ngn','status','payment_status','bank_snapshot','amendment','amendment_outcome','version'];
  return Object.fromEntries(fields.map(k=>[k,b[k]]));
}
export async function guestResult(b,secret) {return {booking:guestView(b),token:await signLink(b,secret)};}

const staffActions=new Set(['team.list','team.invite','team.update','team.resend','bank.get','bank.save','rooms.list','rooms.save','rooms.publish','rooms.unpublish','bookings.list','booking.get','booking.followup','booking.resend_link','booking.release_payment','booking.verify_payment','booking.confirm','booking.close','booking.amendment','audit.list','messages.list','messages.retry']);
export function createHandler(deps) {
  return async function handler(req) {
    const origin=req.headers.get('origin');
    const headers={'Content-Type':'application/json','Cache-Control':'no-store','Referrer-Policy':'no-referrer','Vary':'Origin'};
    if(origin && !deps.origins.includes(origin)) return new Response(JSON.stringify({error:'Origin not allowed'}),{status:403,headers});
    if(origin) Object.assign(headers,{'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Headers':'authorization, apikey, content-type','Access-Control-Allow-Methods':'POST, OPTIONS'});
    if(req.method==='OPTIONS') return new Response(null,{status:204,headers});
    const respond=(data,status=200)=>new Response(JSON.stringify(data),{status,headers});
    if(req.method!=='POST') return respond({error:'POST required'},405);
    try {
      const reader=req.body?.getReader(); let size=0; const parts=[];
      if(!reader) throw new Error('Request body required');
      while(true) {const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>1100000){await reader.cancel();throw new Error('Request too large');}parts.push(value);}
      const buffer=new Uint8Array(size);let offset=0;for(const part of parts){buffer.set(part,offset);offset+=part.length;}
      const body=JSON.parse(new TextDecoder().decode(buffer));
      const {action}=body;let data=body.data||{};
      if(action!=='rooms.upload' && size>20000) throw new Error('Request too large');
      if(action==='messages.drain') {
        const incoming=req.headers.get('authorization')||'';
        if(!deps.workerSecret || await digest(incoming)!==await digest(`Bearer ${deps.workerSecret}`)) return respond({error:'Access denied'},403);
        return respond(await deps.drain());
      }
      if(action==='catalog') return respond(await deps.catalog());
      if(action==='booking.create') {
        data=bookingInput(data);
        if(!await deps.rpc('fn_rate_limit',{p_key:'booking:global',p_max:30,p_seconds:60}) || !await deps.rpc('fn_rate_limit',{p_key:'booking:email:'+await digest(data.guest_email),p_max:5,p_seconds:600})) return respond({error:'Please wait before submitting another request'},429);
        // Verify required capability configuration before committing a booking.
        await key(deps.linkSecret);
        const b=await deps.rpc('fn_booking_create',{p_data:data,p_hash:await digest(JSON.stringify(data))});
        deps.kick();
        return respond(await guestResult(b,deps.linkSecret));
      }
      if(action?.startsWith('guest.')) {
        const claims=await verifyLink(body.token,deps.linkSecret);
        if(!await deps.rpc('fn_rate_limit',{p_key:'guest:'+claims.id,p_max:40,p_seconds:60})) return respond({error:'Please wait before trying again'},429);
        const name=action.slice(6);
        if(!['get','report_payment','request_change'].includes(name)) throw new Error('Unknown action');
        if(name==='report_payment') data={version:data.version,payer_name:text(data.payer_name,'payer name',2,100),amount_ngn:number(data.amount_ngn,'amount sent',1,100000000),transfer_reference:text(data.transfer_reference||'','transfer reference',0,150)};
        if(name==='request_change') {
          if(data.kind==='stay') data={kind:'stay',version:data.version,room_id:id(data.room_id),check_in:day(data.check_in),check_out:day(data.check_out)};
          else if(data.kind==='contact') data={kind:'contact',version:data.version,guest_name:text(data.guest_name,'name',2,100),guest_phone:text(data.guest_phone,'phone',5,30)};
          else throw new Error('Invalid change type');
        }
        const b=await deps.rpc('fn_guest_command',{p_id:claims.id,p_link_version:claims.v,p_action:name,p_data:data});
        deps.kick(); return respond(await guestResult(b,deps.linkSecret));
      }
      const user=await deps.authenticate(req.headers.get('authorization'));
      if(!user?.id || !user.email || !user.email_confirmed_at) return respond({error:'Sign in with your invited account'},401);
      const staff=await deps.rpc('fn_me',{p_user:user.id,p_email:user.email});
      const requiresMfa=!!deps.requireMfa && (['technical_admin','manager','accounts'].includes(staff.role)||staff.can_verify) && user.aal!=='aal2';
      if(action==='me') return respond({staff,capabilities:capabilities(staff),requires_mfa:requiresMfa});
      if(requiresMfa)return respond({error:'Complete two-step sign-in to use this account'},403);
      if(action==='legacy.list'||action==='legacy.update'){
        const result=await deps.rpc('fn_legacy_command',{p_user:user.id,p_action:action.slice(7),p_data:data});
        return respond(result);
      }
      if(action==='rooms.upload') {
        if(!['manager','content'].includes(staff.role)) return respond({error:'Access denied'},403);
        if(!await deps.rpc('fn_rate_limit',{p_key:'upload:'+user.id,p_max:15,p_seconds:60})) return respond({error:'Please wait before uploading more photographs'},429);
        if(typeof data.base64!=='string'||data.base64.length>950000) throw new Error('Photo exceeds upload limit');
        const bytes=Uint8Array.from(atob(data.base64),c=>c.charCodeAt(0));
        if(bytes.length>700000||new TextDecoder().decode(bytes.slice(0,4))!=='RIFF'||new TextDecoder().decode(bytes.slice(8,12))!=='WEBP') throw new Error('Upload an optimized WebP photograph');
        return respond(await deps.upload(bytes,user.id));
      }
      if(!staffActions.has(action)) throw new Error('Unknown action');
      if(action==='rooms.save') data=roomInput(data,deps.storageOrigin);
      if(action==='team.invite') data={...data,email:email(data.email),name:text(data.name,'staff name',2,100)};
      if(action==='booking.amendment'&&data.approve===false) data={...data,reason:text(data.reason,'guest-facing decline reason (5–500 characters)',5,500)};
      if(['team.invite','team.update'].includes(action)&&data.can_verify&&!['manager','reservations','accounts'].includes(data.role))throw new Error('Payment verification requires a manager, reservations or payment-verifier role');
      const result=await deps.rpc('fn_staff_command',{p_user:user.id,p_action:action,p_data:data});
      deps.kick(); return respond(result);
    } catch(error) {
      // Validation and explicit application messages only; never return SQL/schema internals.
      const code=error.code;
      const safe=(!code || code==='P0001') && error instanceof Error;
      return respond({error:safe ? error.message.slice(0,250) : code==='23505' ? 'This record already exists' : 'Unable to complete this action. Refresh and try again.'},400);
    }
  };
}

export async function messageContent(job,booking,siteUrl,secret) {
  const titles={
    'management.new':'New online booking request','management.payment':'Guest reports a bank transfer','management.change':'Guest requests a booking change',
    'guest.received':'We have received your booking request','guest.ready':'Your booking is ready for payment',
    'guest.reported':'Payment notification received','guest.confirmed':'Your reservation is confirmed','guest.updated':'Your booking change has been reviewed','guest.link':'Your replacement booking link'
  };
  const declined=job.kind==='guest.updated'&&job.payload?.amendment_outcome?.decision==='declined';
  const reviewed=job.kind==='guest.updated'?job.payload?.reviewed_booking:null;
  const summary=reviewed||booking;
  const subject=`${declined?'Change request declined':titles[job.kind]||'Booking update'} — ${booking.reference}`;
  const admin=job.kind.startsWith('management.');
  const url=admin ? `${siteUrl}/frank-n-hotel-admin.html#booking=${booking.id}` : `${siteUrl}/#booking=${encodeURIComponent(await signLink(booking,secret))}`;
  const notices={
    'guest.received':'Our team will check room availability. Please wait for payment instructions.',
    'guest.ready':'Availability has been checked. Open your saved booking form to view the amount requested and bank instructions.',
    'guest.reported':'We have received your payment notification. Our team will verify the transfer and confirm your reservation. This message is not proof that payment has been received.',
    'guest.confirmed':'Your reservation has been confirmed by the hotel.',
    'guest.updated':declined?`Your change request was declined.\nReason: ${job.payload.amendment_outcome.reason}\nThis decision kept your existing booking details and recorded payments unchanged. Open your saved booking for the latest status.`:'Open your saved booking to review the outcome. Contact the hotel if you need further assistance.',
    'guest.link':'Management has issued a new private link to your saved booking. Earlier links no longer work.'
  };
  const textBody=[subject,'',`Guest: ${summary.guest_name}`,`Room: ${summary.room_name}`,`Stay: ${summary.check_in} to ${summary.check_out}`,'',admin?'Sign in to the admin panel, open this request and follow up with the guest. Check the hotel’s local system for availability.':notices[job.kind],'',admin?'Open booking in admin:':'Open your saved booking:',url,'',admin?'':'Keep this private link confidential.'].filter(Boolean).join('\n');
  return {subject,text:textBody};
}
