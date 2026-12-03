import { createClient } from 'npm:@supabase/supabase-js@2.120.0';
import { createHandler, messageContent } from '../_shared/core.mjs';
declare const EdgeRuntime: {waitUntil(promise:Promise<unknown>):void};

const env=(name:string)=>Deno.env.get(name)||'';
const db=createClient(env('SUPABASE_URL'),env('SUPABASE_SERVICE_ROLE_KEY'),{auth:{persistSession:false,autoRefreshToken:false}});
const siteUrl=env('SITE_URL').replace(/\/$/,'');
const linkSecret=env('BOOKING_LINK_SECRET');
async function rpc(name:string,args:Record<string,unknown>={}) {
  const {data,error}=await db.rpc(name,args);if(error)throw Object.assign(new Error(error.message),{code:error.code});return data;
}
async function readBooking(id:string) {const {data,error}=await db.from('fn_bookings').select('*').eq('id',id).single();if(error)throw error;return data;}
let draining=false;
async function drain() {
  if(draining)return {processed:0};draining=true;let processed=0;
  try {
    // No delivery until a sender and provider have been explicitly configured.
    if(!env('RESEND_API_KEY')||!env('MAIL_FROM')||!siteUrl||!linkSecret)return {processed:0,configured:false};
    const jobs=await rpc('fn_claim_messages');
    for(const job of jobs) {
      try {
        let message;
        if(job.kind==='staff.invite') {
          const {data:staff,error:staffError}=await db.from('fn_staff').select('*').eq('id',job.payload.staff_id).single();
          if(staffError||!staff||staff.status!=='invited'||new Date(staff.invite_expires_at)<=new Date())throw new Error('Invitation is no longer pending');
          // Generate an invitation link; deliver via the same audited, retryable outbox.
          // Persist the rendered email before send so provider retries use identical payloads.
          if(job.payload.rendered)message=job.payload.rendered;
          else {
            let generated=await db.auth.admin.generateLink({type:'invite',email:staff.email,options:{redirectTo:`${siteUrl}/frank-n-hotel-admin.html?setup=1`}});
            if(generated.error&&['email_exists','user_already_exists'].includes(generated.error.code||''))generated=await db.auth.admin.generateLink({type:'magiclink',email:staff.email,options:{redirectTo:`${siteUrl}/frank-n-hotel-admin.html?setup=1`}});
            if(generated.error||!generated.data.properties?.action_link)throw new Error('Invitation link could not be generated');
            message={subject:'Your FrankN admin panel invitation',text:`Hello ${staff.name},\n\nYou have been invited to the FrankN website admin panel. Open this private link and set your own password:\n\n${generated.data.properties.action_link}\n\nThis sign-in link can expire before your seven-day invitation window. Ask the administrator for a new invitation if it expires.\n\nIf you did not expect this invitation, contact hotel management.`};
          }
        } else {
          const booking=await readBooking(job.booking_id);
          message=job.payload.rendered||await messageContent(job,booking,siteUrl,linkSecret);
        }
        if(!job.payload.rendered) {
          const {error}=await db.from('fn_outbox').update({payload:{...job.payload,rendered:message}}).eq('id',job.id).eq('lease',job.lease);
          if(error)throw new Error('Could not prepare delivery');
        }
        const response=await fetch('https://api.resend.com/emails',{method:'POST',signal:AbortSignal.timeout(15000),headers:{Authorization:`Bearer ${env('RESEND_API_KEY')}`,'Content-Type':'application/json','Idempotency-Key':job.id},body:JSON.stringify({from:env('MAIL_FROM'),to:[job.recipient],...message})});
        if(!response.ok)throw new Error(`Email provider returned ${response.status}`);
        const {error}=await db.from('fn_outbox').update({status:'sent',sent_at:new Date().toISOString(),lease:null,lease_until:null,last_error:null,payload:{...job.payload,rendered:message}}).eq('id',job.id).eq('lease',job.lease);
        if(error)throw new Error('Delivery acknowledgment could not be stored');
        processed++;
      } catch(error) {
        await db.from('fn_outbox').update({status:job.attempts>=5?'failed':'pending',lease:null,lease_until:null,last_error:error instanceof Error?error.message.slice(0,200):'Delivery failed',next_attempt_at:new Date(Date.now()+Math.min(3600,30*2**job.attempts)*1000).toISOString()}).eq('id',job.id).eq('lease',job.lease);
      }
    }
    return {processed,configured:true};
  } finally {draining=false;}
}
const handler=createHandler({
  origins:[siteUrl,...env('ALLOWED_ORIGINS').split(',')].filter(Boolean),storageOrigin:env('SUPABASE_URL'),linkSecret,workerSecret:env('NOTIFICATION_WORKER_SECRET'),rpc,drain,requireMfa:true,
  kick:()=>EdgeRuntime.waitUntil(drain()),
  authenticate:async(header:string|null)=>{
    if(!header?.startsWith('Bearer '))return null;
    const token=header.slice(7);const {data,error}=await db.auth.getUser(token);
    if(error||!data.user)return null;
    const {data:assurance,error:assuranceError}=await db.auth.mfa.getAuthenticatorAssuranceLevel(token);
    return {...data.user,aal:assuranceError?null:assurance?.currentLevel};
  },
  catalog:async()=>{
    const {data,error}=await db.from('fn_rooms').select('id,slug,published,version').not('published','is',null).order('slug');if(error)throw error;
    const {data:revision,error:revisionError}=await db.from('fn_catalog_version').select('revision').single();if(revisionError)throw revisionError;
    return {rooms:data.map(r=>({id:r.id,slug:r.slug,...r.published,version:r.version})),revision:revision.revision};
  },
  upload:async(bytes:Uint8Array,userId:string)=>{
    const path=`${userId}/${crypto.randomUUID()}.webp`;
    const {error}=await db.storage.from('room-photos').upload(path,bytes,{contentType:'image/webp',cacheControl:'31536000',upsert:false});if(error)throw new Error('Photo upload failed');
    return {src:db.storage.from('room-photos').getPublicUrl(path).data.publicUrl};
  }
});
Deno.serve(handler);
