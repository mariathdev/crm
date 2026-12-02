import { createPrivateBootstrapDelivery } from './bootstrap.js';

// Prepara o link de primeiro acesso (arquivo privado ou saída do console) e agenda sua limpeza.
export async function startFirstAccess({ auth, originPolicy, port, directory }) {
  const loginOrigin=originPolicy.origin||`http://127.0.0.1:${port}`;
  const bootstrap=auth.bootstrapUrl;
  const firstAccess=bootstrap&&new URL('/login'+new URL(bootstrap).hash,loginOrigin).href;
  const privateBootstrap=originPolicy.origin?createPrivateBootstrapDelivery(directory):null;
  function clearPrivateBootstrap(){
    try{privateBootstrap?.clear();}catch{console.error('Não foi possível limpar o arquivo de primeiro acesso.');}
  }
  if(privateBootstrap&&firstAccess){
    privateBootstrap.write(firstAccess);
    setTimeout(clearPrivateBootstrap,30*60*1000).unref();
  }else{
    const recoveryExpiry = await auth.recoveryExpiry?.();
    if (recoveryExpiry) setTimeout(clearPrivateBootstrap, Math.max(0, recoveryExpiry - Date.now())).unref();
    else clearPrivateBootstrap();
  }
  return { loginOrigin, firstAccess, privateBootstrap, clearPrivateBootstrap };
}
