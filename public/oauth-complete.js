const result=document.getElementById('oauth-result'),back=document.getElementById('oauth-back');
const ticket=new URLSearchParams(location.hash.slice(1)).get('ticket');
history.replaceState(null,'','/oauth-complete');
async function finish(){
 if(!ticket||!/^[A-Za-z0-9_-]{20,200}$/.test(ticket))throw new Error('Este retorno de autorização não está disponível. Inicie a conexão novamente pelo CRM.');
 const response=await fetch('/api/integration-oauth/finalize',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({ticket}),cache:'no-store'});
 const value=await response.json().catch(()=>null);
 if(!response.ok)throw new Error(value?.error||'Não foi possível concluir a conexão. Entre na mesma conta do CRM e tente novamente.');
 if(value?.validation===true){
  result.textContent='O emissor de teste confirmou a autorização da agenda.';
  back.hidden=false;
  return;
 }
 const account=value?.account||value,accountId=account?.id||value?.accountId;
 result.textContent='Conta autorizada. Selecione agora os recursos que deseja usar no CRM.';
 const target=new URL('/',location.origin);target.searchParams.set('integration_oauth','connected');if(typeof accountId==='string'&&/^[a-f0-9-]{36}$/.test(accountId))target.searchParams.set('accountId',accountId);if(value.service)target.searchParams.set('service',String(value.service));
 location.replace(target.pathname+target.search);
}
finish().catch(error=>{result.textContent=error.message;back.hidden=false;});
