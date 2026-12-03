import {PGlite} from '@electric-sql/pglite';
import fs from 'node:fs/promises';
export const users={
  technical_admin:{id:'20000000-0000-4000-8000-000000000001',email:'crest35studio@gmail.com'},
  manager:{id:'20000000-0000-4000-8000-000000000002',email:'manager@example.test'},
  reservations:{id:'20000000-0000-4000-8000-000000000003',email:'reservations@example.test'},
  accounts:{id:'20000000-0000-4000-8000-000000000004',email:'accounts@example.test'},
  content:{id:'20000000-0000-4000-8000-000000000005',email:'content@example.test'}
};
export async function createDatabase({seed=true}={}) {
  const db=new PGlite();
  await db.exec('create role anon; create role authenticated; create role service_role bypassrls;');
  const files=(await fs.readdir('supabase/migrations')).filter(f=>f.endsWith('.sql')).sort();
  for(const file of files)await db.exec(await fs.readFile('supabase/migrations/'+file,'utf8'));
  // Minimal synthetic legacy fixture; no production guest records are downloaded.
  await db.exec(`create table public.enquiries(id uuid primary key default gen_random_uuid(),name text,email text,phone text,subject text,message text,status text default 'unread',admin_notes text,created_at timestamptz default now(),updated_at timestamptz default now());
    create table public.bookings(id uuid primary key default gen_random_uuid(),reference text,guest_name text,guest_email text,room_name text,status text,admin_notes text,total_ngn integer,created_at timestamptz default now(),updated_at timestamptz default now());
    insert into public.enquiries(name,email,subject,message) values('Synthetic enquiry','enquiry@example.test','Preview enquiry','This fictional enquiry verifies the existing follow-up workflow.');
    insert into public.bookings(reference,guest_name,guest_email,room_name,status,total_ngn) values('LEGACY-PREVIEW','Earlier synthetic guest','earlier@example.test','Standard Room','confirmed',105000);`);
  if(seed){
    for(const [role,u] of Object.entries(users))await db.query("insert into public.fn_staff(user_id,email,name,role,status) values($1,$2,$3,$4,'active')",[u.id,u.email,role==='technical_admin'?'Technical Administrator':`Preview ${role}`,role]);
    const catalog=JSON.parse(await fs.readFile('fixtures/catalog.json','utf8'));
    for(const room of catalog)await db.query('insert into public.fn_rooms(id,slug,draft,published) values($1,$2,$3,$3)',[room.id,room.slug,JSON.stringify(room.draft)]);
    await db.query('update public.fn_settings set bank=$1',[JSON.stringify({bank_name:'EXAMPLE BANK — PREVIEW ONLY',account_name:'TEST ACCOUNT — DO NOT PAY',account_number:'0000000000'})]);
  }
  const functions=new Set(['fn_me','fn_staff_command','fn_booking_create','fn_guest_command','fn_rate_limit','fn_claim_messages','fn_legacy_command']);
  const rpc=async(name,args={})=>{
    if(!functions.has(name))throw new Error('Unknown local function');
    const entries=Object.entries(args);if(entries.some(([k])=>!/^p_[a-z_]+$/.test(k)))throw new Error('Invalid argument');
    const params=entries.map(([k],i)=>`${k} => $${i+1}`).join(',');
    const result=await db.query(`select public.${name}(${params}) as result`,entries.map(([,v])=>typeof v==='object'&&v!==null?JSON.stringify(v):v));
    return name==='fn_claim_messages'?result.rows.map(r=>r.result):result.rows[0].result;
  };
  return {db,rpc};
}
