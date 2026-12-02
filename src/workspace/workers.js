// Rotinas periódicas de cada empresa: restauração de canais, filas, alertas e conciliações.
function startValidationWorkerLoop(processWorkspace, failureMessage, runtimes) {
  const running = new Set();
  const lastFailure = new WeakMap();
  let offset = 0;
  setInterval(() => {
    const workspaces = [...runtimes.values()];
    for (let considered = 0; considered < workspaces.length && running.size < 4; considered += 1) {
      const runtime = workspaces[offset % workspaces.length];
      offset = (offset + 1) % workspaces.length;
      if (running.has(runtime)) continue;
      running.add(runtime);
      void processWorkspace(runtime).catch(() => {
        if (Date.now() - (lastFailure.get(runtime) ?? 0) >= 60_000) {
          lastFailure.set(runtime, Date.now());
          console.error(failureMessage);
        }
      }).finally(() => running.delete(runtime));
    }
  },1000).unref();
}

export function startWorkers({ demoWriter, auth, getRuntime, runtimes, outboundRelay, provisionedOutbound, conversionRelay }) {
  if(demoWriter) {
    for (const { id } of auth.allWorkspaces()) getRuntime(id);
    setInterval(()=>{for(const runtime of runtimes.values())void runtime.tickScheduled().catch(()=>console.error('Falha ao processar um agendamento de demonstração.'));},1000).unref();
    setInterval(()=>{for(const runtime of runtimes.values())void runtime.tickTaskAlerts().catch(()=>console.error('Falha ao conciliar alertas de tarefas.'));},1500).unref();
    setInterval(()=>{for(const runtime of runtimes.values())void runtime.tickWorkflowWaits();},1000).unref();
    if (outboundRelay || provisionedOutbound) startValidationWorkerLoop(runtime=>runtime.tickOutbound(),'Falha ao conciliar uma tentativa de e-mail.',runtimes);
    if (conversionRelay) startValidationWorkerLoop(runtime=>runtime.tickAdConversion(),'Falha ao conciliar uma tentativa de conversão.',runtimes);
    if(auth.tickRecovery)setInterval(()=>{void auth.tickRecovery().catch(()=>console.error('Falha ao processar o aviso de recuperação.'));},1000).unref();
    setInterval(()=>{void demoWriter.purgeExpiredAuthState(auth.allWorkspaces()).catch(()=>console.error('Falha ao limpar o estado de autenticação expirado.'));},60000).unref();
  } else {
  const workspaces=auth.allWorkspaces?.()||[{id:'default'}];
  for(const item of workspaces){const runtime=getRuntime(item.id);void runtime.restore().catch(()=>console.error('Falha ao restaurar um canal de WhatsApp.'));}
  setInterval(()=>{for(const runtime of runtimes.values())void runtime.serviceTick().catch(()=>console.error('Falha ao atualizar uma integração.'));},30000).unref();
  setInterval(()=>{for(const runtime of runtimes.values())void runtime.tick().catch(()=>console.error('Falha ao processar uma fila de automação.'));},1000).unref();
  }
}
