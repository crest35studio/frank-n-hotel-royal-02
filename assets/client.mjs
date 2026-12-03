export const config=window.FRANKN_CONFIG||{};
export const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export const money=value=>'₦'+Number(value||0).toLocaleString('en-NG',{maximumFractionDigits:2});
export const label=value=>String(value||'').replace(/_/g,' ');
export const bookingStatusLabel=booking=>booking.status==='awaiting_payment'&&booking.payment_status==='verified'?'Awaiting manager confirmation':label(booking.status);
export async function api(action,data={},token) {
  if(!config.enabled)throw new Error('The upgrade is awaiting connection and release checks.');
  const headers={'Content-Type':'application/json'};
  if(config.preview)headers.Authorization='Bearer preview-'+(sessionStorage.getItem('fn-preview-role')||'manager');
  else if(window.fnAuth){const {data:{session}}=await window.fnAuth.auth.getSession();if(session)headers.Authorization='Bearer '+session.access_token;}
  const response=await fetch(config.apiUrl,{method:'POST',headers,body:JSON.stringify({action,data,token}),signal:AbortSignal.timeout(25000),cache:'no-store',referrerPolicy:'no-referrer'});
  const result=await response.json();
  if(!response.ok)throw new Error(result.error||'Request failed');
  return result;
}
export function notice(message,isError=false){const el=document.getElementById('notice');if(!el)return;el.textContent=message;el.className=isError?'error':'';clearTimeout(window.fnNoticeTimer);window.fnNoticeTimer=setTimeout(()=>{el.textContent='';},10000);}
export async function busy(button,fn){const old=button?.textContent;if(button){button.disabled=true;button.textContent='Please wait…';}try{return await fn();}catch(e){notice(e.message,true);throw e;}finally{if(button){button.disabled=false;button.textContent=old;}}}
export function bindForm(id,handler){document.getElementById(id)?.addEventListener('submit',e=>{e.preventDefault();busy(e.submitter,()=>handler(Object.fromEntries(new FormData(e.currentTarget)),e.currentTarget)).catch(()=>{});});}
