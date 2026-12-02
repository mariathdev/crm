import { icon } from './icons.js';

const node=(tag,text,cls)=>{const value=document.createElement(tag);if(text!==undefined)value.textContent=text;if(cls)value.className=cls;return value;};
const button=(text,fn,cls='mc-secondary')=>{const value=node('button',text,cls);value.type='button';value.onclick=fn;return value;};
let active,setup;
async function api(path,body){const response=await fetch('/api'+path,{method:body===undefined?'GET':'POST',...(body!==undefined?{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});const data=await response.json().catch(()=>({}));if(!response.ok){const error=new Error(data.error||'Não foi possível concluir a transcrição.');error.status=response.status;throw error;}return data;}
const notify=event=>document.dispatchEvent(new CustomEvent('crm:meeting-updated',{detail:{eventId:event.id,leadId:event.leadId}}));
function meetingUrl(event){try{const value=new URL(event.meetingUrl||event.joinUrl||'');if(value.protocol==='https:'&&!value.username&&!value.password)return value.href;}catch{}return null;}
const stopTracks=streams=>streams.forEach(stream=>stream?.getTracks().forEach(track=>track.stop()));
function base64(bytes){let text='';for(let i=0;i<bytes.length;i+=32768)text+=String.fromCharCode(...bytes.subarray(i,i+32768));return btoa(text);}

/** Independent PCM/WAV chunks avoid uploading partial WebM fragments that cannot be decoded. */
export function encodeMeetingWav(frames,sampleRate,targetRate=16000){
  const length=frames.reduce((sum,frame)=>sum+frame.length,0),input=new Float32Array(length);let offset=0;for(const frame of frames){input.set(frame,offset);offset+=frame.length;}
  const count=Math.floor(length*targetRate/sampleRate),bytes=new Uint8Array(44+count*2),view=new DataView(bytes.buffer);
  const write=(text,at)=>{for(let i=0;i<text.length;i++)view.setUint8(at+i,text.charCodeAt(i));};
  write('RIFF',0);view.setUint32(4,bytes.length-8,true);write('WAVE',8);write('fmt ',12);view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);view.setUint32(24,targetRate,true);view.setUint32(28,targetRate*2,true);view.setUint16(32,2,true);view.setUint16(34,16,true);write('data',36);view.setUint32(40,count*2,true);
  const ratio=sampleRate/targetRate;for(let i=0;i<count;i++){const position=i*ratio,index=Math.floor(position),fraction=position-index;const sample=Math.max(-1,Math.min(1,(input[index]||0)*(1-fraction)+(input[index+1]||0)*fraction));view.setInt16(44+i*2,Math.round(sample*(sample<0?32768:32767)),true);}return bytes;
}

function downloadChunk(item){const url=URL.createObjectURL(new Blob([item.bytes],{type:'audio/wav'})),link=node('a');link.href=url;link.download='reuniao-trecho-'+(item.sequence+1)+'.wav';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
function renderRecorder(state){
  if(!state.panel?.isConnected)return;
  const elapsed=Math.floor((Date.now()-state.started)/1000);state.elapsed.textContent=String(Math.floor(elapsed/60)).padStart(2,'0')+':'+String(elapsed%60).padStart(2,'0');
  const statusText=state.recording?'Capturando o áudio autorizado':state.processing||state.queue.length?'Finalizando os trechos da reunião':'Captura encerrada';if(state.status.textContent!==statusText)state.status.textContent=statusText;
  state.detail.textContent=state.done+' trechos arquivados'+(state.queue.length?' · '+state.queue.length+' na fila':'')+(state.failed.length?' · '+state.failed.length+' precisam de revisão':'');
  const failedMarker=JSON.stringify(state.failed.map(item=>[item.sequence,item.error]));
  if(state.failedMarker!==failedMarker){state.failedMarker=failedMarker;state.failedBox.replaceChildren();
  for(const item of state.failed){const line=node('div',undefined,'mc-failed-row');line.append(node('span','Trecho '+(item.sequence+1)+': '+item.error));line.append(button('Tentar novamente',()=>{state.failed=state.failed.filter(value=>value!==item);item.retry=true;state.queue.push(item);void drain(state);renderRecorder(state);}),button('Baixar áudio',()=>downloadChunk(item)));state.failedBox.append(line);}}
  state.stop.disabled=state.finishing||!state.recording;state.stop.textContent=state.finishing?'Finalizando…':'Finalizar transcrição';
  state.close.hidden=state.recording||state.processing||state.queue.length>0;
  state.finishRetry.hidden=!state.finishError||state.recording||state.processing||state.queue.length>0||state.failed.length>0;state.finishRetry.disabled=Boolean(state.completing);
}
function buildRecorder(state){
  const panel=node('aside',undefined,'meeting-recorder');panel.id='meeting-recording-panel';panel.setAttribute('aria-label','Transcrição da reunião');
  const header=node('div',undefined,'mc-recorder-header'),heading=node('div');heading.append(node('small','REUNIÃO EM ACOMPANHAMENTO'),node('strong',state.event.title||'Reunião'));const minimize=button('−',()=>{panel.classList.toggle('is-minimized');minimize.textContent=panel.classList.contains('is-minimized')?'+':'−';});minimize.setAttribute('aria-label','Recolher ou expandir a transcrição');header.append(heading,minimize);
  const body=node('div',undefined,'mc-recorder-body');state.elapsed=node('strong','00:00','mc-elapsed');state.status=node('p');state.status.setAttribute('role','status');state.detail=node('p',undefined,'mc-subtle');state.preview=node('p','Os trechos reconhecidos serão arquivados automaticamente no histórico da reunião e do lead.','mc-transcript-preview');state.failedBox=node('div',undefined,'mc-failed');
  state.stop=button('Finalizar transcrição',()=>void finish(state),'mc-primary');state.close=button('Fechar',async()=>{if(state.failed.length&&!confirm('Há trechos ainda não arquivados. Baixe os áudios ou tente novamente antes de fechar. Deseja descartar esses trechos?'))return;if(state.failed.length&&!state.closedSession&&!state.cancelled)try{await api('/transcripts/'+state.sessionId+'/finish',{status:'failed'});}catch{}window.removeEventListener('beforeunload',state.beforeUnload);panel.remove();if(active===state)active=undefined;});state.close.hidden=true;state.finishRetry=button('Tentar finalizar novamente',()=>void completeSession(state));state.finishRetry.hidden=true;
  body.append(state.elapsed,state.status,state.detail,state.preview,state.failedBox,state.stop,state.finishRetry,state.close);panel.append(header,body);document.body.append(panel);state.panel=panel;renderRecorder(state);
}
function flush(state){
  if(!state.frames.length)return;const frames=state.frames;state.frames=[];state.samples=0;
  const end=Date.now(),bytes=encodeMeetingWav(frames,state.context.sampleRate),item={sequence:state.sequence++,bytes,startedAt:new Date(state.chunkStarted).toISOString(),endedAt:new Date(end).toISOString()};state.chunkStarted=end;
  if(bytes.length<=44)return;state.queue.push(item);void drain(state);
}
async function drain(state){
  if(state.processing||state.cancelled)return;state.processing=true;renderRecorder(state);
  try{while(state.queue.length&&!state.cancelled){const item=state.queue.shift();try{
    const result=await api('/meetings/'+state.event.id+'/transcribe',{sessionId:state.sessionId,sequence:item.sequence,provider:state.provider,mime:'audio/wav',name:'trecho.wav',data:base64(item.bytes),startedAt:item.startedAt,endedAt:item.endedAt,retry:item.retry===true,final:false});state.done++;const transcript=result.transcript||result;state.preview.textContent=(transcript.text||'Nenhuma fala reconhecível neste trecho.').slice(-900);notify(state.event);
   }catch(error){item.error=error.message;state.failed.push(item);if(error.status===401||error.status===403){state.cancelled=true;stopTracks(state.streams);state.recording=false;state.frames=[];state.queue=[];state.failed=[];state.preview.textContent='Seu acesso à transcrição foi encerrado.';void finish(state);break;}if(state.failed.length>=10){state.preview.textContent='A captura foi interrompida após dez trechos sem confirmação. Os áudios pendentes podem ser baixados ou reenviados por você.';void finish(state);break;}}
   renderRecorder(state);
  }}finally{state.processing=false;renderRecorder(state);if(!state.recording&&!state.queue.length)void completeSession(state);}
}
async function completeSession(state){
 if(state.closedSession||state.cancelled||state.recording||state.processing||state.queue.length||state.completing)return;
 // Failed chunks remain available for an explicit retry; do not close the session prematurely.
 if(state.failed.length){state.preview.textContent='A gravação terminou. Revise ou baixe os trechos que não foram transcritos antes de fechar.';return;}
 state.completing=true;
 try{await api('/transcripts/'+state.sessionId+'/finish',{status:'complete'});state.closedSession=true;state.finishError=null;window.removeEventListener('beforeunload',state.beforeUnload);notify(state.event);}catch(error){state.finishError=error.message;state.preview.textContent=error.message;}finally{state.completing=false;}renderRecorder(state);
}
async function finish(state){
 if(state.finishing)return;state.finishing=true;
 if(state.recording){state.recording=false;flush(state);}
 clearInterval(state.timer);stopTracks(state.streams);if(state.cancelled)window.removeEventListener('beforeunload',state.beforeUnload);try{state.processor.disconnect();state.mixer.disconnect();await state.context.close();}catch{}stopTracks(state.streams);state.finishing=false;renderRecorder(state);void drain(state);void completeSession(state);
}
async function begin(event,provider,includeMic,dialog,report){
 const streams=[];let context,session;
 try{
  if(!navigator.mediaDevices?.getDisplayMedia||!window.AudioContext)throw new Error('Este navegador não oferece captura de áudio da aba. Use Chrome ou Edge em HTTPS/localhost, ou envie a transcrição pelo conector da agenda.');
  const display=await navigator.mediaDevices.getDisplayMedia({video:true,audio:{suppressLocalAudioPlayback:false}});streams.push(display);
  if(!display.getAudioTracks().length)throw new Error('Nenhum áudio da reunião foi compartilhado. Selecione a aba da reunião e marque a opção de compartilhar áudio.');
  if(!dialog.open)throw new Error('A preparação da transcrição foi cancelada.');
  let microphone;if(includeMic){microphone=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true},video:false});streams.push(microphone);}
  if(!dialog.open)throw new Error('A preparação da transcrição foi cancelada.');
  const response=await api('/meetings/'+event.id+'/sessions',{provider,title:event.title||'Transcrição da reunião',requestId:crypto.randomUUID()});session=response.transcript||response;
  context=new AudioContext();await context.resume();const mixer=context.createGain();mixer.gain.value=0.65;
  for(const stream of streams){const source=context.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));source.connect(mixer);}
  const processor=context.createScriptProcessor(4096,1,1);mixer.connect(processor);processor.connect(context.destination);
  const state={event,provider,sessionId:session.id,streams,context,mixer,processor,started:Date.now(),chunkStarted:Date.now(),frames:[],samples:0,sequence:0,queue:[],failed:[],done:0,recording:true,processing:false,cancelled:false};
  active=state;processor.onaudioprocess=audio=>{if(!state.recording)return;const frame=new Float32Array(audio.inputBuffer.getChannelData(0));state.frames.push(frame);state.samples+=frame.length;if(state.samples>=context.sampleRate*30)flush(state);};
  state.beforeUnload=event=>{if(state.recording||state.processing||state.queue.length||state.failed.length){event.preventDefault();event.returnValue='';}};window.addEventListener('beforeunload',state.beforeUnload);
  state.timer=setInterval(()=>{renderRecorder(state);if(Date.now()-state.started>3*3600000)void finish(state);},1000);for(const track of display.getTracks())track.addEventListener('ended',()=>{if(state.recording)void finish(state);},{once:true});
  buildRecorder(state);dialog.close();notify(event);return state;
 }catch(error){stopTracks(streams);try{await context?.close();}catch{}if(session)try{await api('/transcripts/'+session.id+'/finish',{status:'failed'});}catch{}report(error.name==='NotAllowedError'?'A captura não foi autorizada. Nenhum áudio foi enviado.':error.message||'Não foi possível iniciar a captura de áudio.');}
}

export async function startMeetingCapture({event}={}){
 if(!event?.id)throw new Error('Escolha uma reunião cadastrada.');
 if(active?.recording||active?.processing||active?.queue.length||active?.failed.length||active?.finishError||active?.completing){active.panel?.scrollIntoView({block:'nearest'});active.panel?.classList.remove('is-minimized');return active;}
 if(active){active.panel?.remove();window.removeEventListener('beforeunload',active.beforeUnload);active=undefined;}
 if(window.crmAccess&&!window.crmAccess.can('meetings.transcribe'))throw new Error('Seu acesso não permite transcrever reuniões.');
 if(setup?.open){setup.focus();return;}
 const dialog=node('dialog',undefined,'meeting-capture-setup');setup=dialog;dialog.setAttribute('aria-labelledby','mc-title');
 const head=node('div',undefined,'mc-setup-header'),title=node('h2','Entrar e transcrever');title.id='mc-title';head.append(title,button('×',()=>dialog.close()));head.lastChild.setAttribute('aria-label','Fechar preparação');
 const content=node('div',undefined,'mc-setup-content');content.append(node('p',event.title||'Reunião','mc-meeting-name'),node('p','A transcrição é arquivada na reunião e no histórico do lead. Para ouvir todos os participantes, o navegador precisa receber o áudio da aba da chamada.','mc-subtle'));
 const steps=node('ol');for(const text of ['Abra a reunião e entre na chamada.','Volte a esta aba, clique em Ativar transcrição e selecione a aba da reunião com compartilhamento de áudio.','Mantenha esta aba aberta. O CRM envia trechos de 30 segundos ao provedor configurado.'])steps.append(node('li',text));content.append(steps);
 const provider=node('select');provider.setAttribute('aria-label','Provedor de transcrição');const field=node('label','Provedor');field.append(provider);content.append(field);
 const mic=node('input');mic.type='checkbox';mic.checked=true;const micLabel=node('label',undefined,'mc-mic-label');micLabel.append(mic,document.createTextNode('Incluir meu microfone, além do áudio da reunião'));content.append(micLabel,node('p','A transcrição utiliza os créditos do provedor da empresa. O CRM guarda o texto reconhecido; a captura local não envia vídeo.','mc-subtle'));
 const feedback=node('p',undefined,'mc-feedback');feedback.setAttribute('role','status');feedback.hidden=true;content.append(feedback);
 const report=text=>{feedback.textContent=text;feedback.hidden=!text;};const actions=node('div',undefined,'mc-setup-actions'),url=meetingUrl(event);
 const open=button('Abrir reunião',()=>{if(url)window.open(url,'_blank','noopener,noreferrer');});open.disabled=!url;
 const start=button('Ativar transcrição',async()=>{start.disabled=true;report('Selecione a aba com o áudio da reunião.');try{await begin(event,provider.value,mic.checked,dialog,report);}catch(error){report(error.message);}finally{start.disabled=false;}},'mc-primary');start.disabled=true;actions.append(open,start);dialog.append(head,content,actions);document.body.append(dialog);dialog.addEventListener('close',()=>{dialog.remove();if(setup===dialog)setup=undefined;});dialog.showModal();
 try{const settings=await api('/meeting-settings');if(!dialog.open)return;const value=settings.transcription||{};for(const item of value.providers||[]){const option=node('option',item.name||item.id);option.value=item.id;provider.append(option);}provider.value=value.defaultProvider||provider.options[0]?.value||'';start.disabled=!value.configured;if(!value.configured)report('Configure OpenAI ou Gemini em Conexões de IA para habilitar a transcrição.');if(!url)report('Esta reunião não tem um link de chamada. Você pode compartilhar outra aba com a reunião aberta.');}catch(error){report(error.message);}
}

if(typeof window!=='undefined'){
 window.startMeetingCapture=startMeetingCapture;
 document.addEventListener('crm:permissions-changed',event=>{if(active&&!event.detail?.user?.permissions?.includes('meetings.transcribe')){const state=active;state.cancelled=true;state.frames=[];state.queue=[];state.failed=[];void finish(state);state.panel?.remove();active=undefined;}if(setup?.open)setup.close();});
}
