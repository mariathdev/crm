import { byId, api, permittedRead, report, make, option, secondsLabel } from './app-support.js';
import { downloadContact } from './contact-tools.js';
import { getPipelineCatalog, pipelineStages } from './pipelines.js';
import { state } from './app-state.js';
import { conversation, oppositionDialog, sendCommands } from './app-dom.js';
// Continuam em app.js; usadas só em execução (ciclo seguro).
import { cancelContactExport } from './app-view.js';
import { sendCommand } from './app-send.js';
import { refreshLead } from './app-chat.js';
import { updateSend } from './app-composer.js';
import { refreshBoard } from './app-board.js';

// Contexto do lead: métricas, contato, oposição e equipe.
export function oppositionIsCurrent(target) {
  const user = window.crmSessionUser?.();
  return state.oppositionTarget === target && oppositionDialog.open && state.selectedId === target.id
    && state.currentLead?.id === target.id && window.crmAccess?.can('leads.edit')
    && user?.id === target.userId && user?.workspaceId === target.workspaceId;
}

export async function refreshLeadContext(id){if(!await permittedRead('dashboard.view','dashboard.view_team'))return;const request=++state.leadContextRequest;try{const result=await api('/leads/'+id+'/metrics');if(request!==state.leadContextRequest||state.selectedId!==id)return;state.leadMetrics=result;renderLeadContext();}catch{if(request===state.leadContextRequest&&state.selectedId===id){state.leadMetrics=undefined;renderLeadContext();}}}

export async function refreshTeam(){if(!await permittedRead('inbox.view','inbox.assign'))return;try{const result=await api('/team/directory');state.teamMembers=Array.isArray(result)?result:result.members||[];renderLeadContext();}catch{state.teamMembers=[];}}

export function renderContactOpposition(container, lead) {
 const marker = JSON.stringify([lead.id, lead.optedOut, lead.contactOpposition]);
 if (container.dataset.marker === marker) return;
 container.dataset.marker = marker;
 container.replaceChildren();
 if (lead.optedOut) {
  const status = make('p', 'Envios bloqueados por oposição deste contato.');
  status.id = 'lead-opposition-status';
  status.tabIndex = -1;
  status.setAttribute('role', 'status');
  container.append(status);
 } else if (lead.contactOpposition) {
  const oppose = make('button', 'Registrar oposição');
  oppose.type = 'button';
  oppose.dataset.permission = 'leads.edit';
  oppose.onclick = () => {
   const user = window.crmSessionUser?.();
   if (!user?.id || !window.crmAccess?.can('leads.edit') || state.selectedId !== lead.id || state.currentLead?.optedOut) return;
   state.oppositionTarget = { id: lead.id, userId: user.id, workspaceId: user.workspaceId };
   report(oppositionDialog);
   oppositionDialog.querySelector('[type=submit]').disabled = false;
   oppositionDialog.showModal();
  };
  container.append(oppose);
 }
}

export function renderLeadContact(body){
 if(!state.currentLead)return;const lead=state.currentLead;
 const profile=make('section',undefined,'lead-contact-editor');profile.append(make('h4','Dados de contato'));const grid=make('div',undefined,'lead-contact-grid'),name=make('input'),email=make('input');name.value=lead.name||'';name.maxLength=100;name.required=true;name.id='lead-contact-name';name.dataset.permission='leads.edit';name.dataset.permissionMode='disable';email.type='email';email.value=lead.email||(lead.channel==='email'?lead.address:'');email.maxLength=254;email.id='lead-contact-email';email.dataset.permission='leads.edit';email.dataset.permissionMode='disable';email.placeholder='nome@empresa.com';const nameLabel=make('label','Nome'),emailLabel=make('label','E-mail');nameLabel.append(name);emailLabel.append(email);grid.append(nameLabel,emailLabel);const save=make('button','Salvar contato');save.type='button';save.dataset.permission='leads.edit';save.onclick=async()=>{if(!name.reportValidity()||!email.reportValidity())return;save.disabled=true;try{await api('/leads/'+lead.id,'PATCH',{profile:{name:name.value.trim(),email:email.value.trim()}});await Promise.all([refreshLead(lead.id),refreshBoard()]);}catch(error){report(conversation,error);}finally{save.disabled=false;}};profile.append(grid,save);
 if (lead.contactExport) {
  const download = make('button', 'Baixar dados deste contato');
  download.type = 'button';
  download.dataset.permission = 'dashboard.export';
  download.onclick = async () => {
   const user = window.crmSessionUser?.();
   const isCurrent = () => {
    const session = window.crmSessionUser?.();
    return download.isConnected && download.closest('details')?.open && state.selectedId === lead.id && state.currentLead?.id === lead.id
      && user?.id && user.id === session?.id && user.workspaceId === session.workspaceId
      && window.crmAccess?.can('dashboard.export');
   };
   if (!isCurrent()) return;
   cancelContactExport();
   const controller = state.contactExport = new AbortController();
   download.disabled = true;
   report(conversation);
   try {
    await downloadContact(lead.id, controller.signal, isCurrent);
   } catch (error) {
    if (error.name !== 'AbortError' && isCurrent()) report(conversation, error);
   } finally {
    if (state.contactExport === controller) state.contactExport = undefined;
    download.disabled = false;
   }
  };
  profile.append(download);
 }
 const opposition = make('div');
 opposition.id = 'lead-opposition';
 renderContactOpposition(opposition, lead);
 profile.append(opposition);
 body.append(profile);
 const pipeline=make('section',undefined,'lead-pipeline-editor');pipeline.append(make('h4','Jornada comercial'));const chooser=make('select');chooser.id='lead-pipeline';chooser.dataset.permission='leads.edit';chooser.dataset.permissionMode='disable';for(const item of getPipelineCatalog())chooser.append(option(item.id,item.name));chooser.value=lead.pipeline_id||'default';const stage=make('select');stage.id='lead-pipeline-entry-stage';stage.dataset.permission='leads.edit';stage.dataset.permissionMode='disable';const sync=()=>{stage.replaceChildren(option('','Primeira etapa do funil'),...pipelineStages(chooser.value).map(([id,name])=>option(id,name)));if(chooser.value===(lead.pipeline_id||'default'))stage.value=lead.stage;};sync();chooser.onchange=sync;const pipelineLabel=make('label','Funil'),stageLabel=make('label','Etapa de destino');pipelineLabel.append(chooser);stageLabel.append(stage);const move=make('button','Atualizar funil');move.type='button';move.dataset.permission='leads.edit';move.onclick=async()=>{move.disabled=true;try{await api('/leads/'+lead.id,'PATCH',{pipeline:{id:chooser.value,stageId:stage.value||undefined}});await Promise.all([refreshLead(lead.id),refreshBoard()]);}catch(error){report(conversation,error);}finally{move.disabled=false;}};if (lead.canMoveWithinPipeline === false) {
   chooser.disabled = stage.disabled = move.disabled = true;
 }
 pipeline.append(pipelineLabel,stageLabel);
 if (!move.disabled) pipeline.append(make('p','Uma escolha manual preserva este funil nas próximas entradas do contato.'));
 pipeline.append(move);
 body.append(pipeline);
}

export function renderLeadContext(){
  const body=byId('lead-profile-body');if(!body||!state.currentLead)return;
  if (body.dataset.lead === String(state.currentLead.id)) {
    const editing = body.contains(document.activeElement) && document.activeElement.matches('input,textarea,select');
    const unsavedOrigin = [...body.querySelectorAll('.lead-traffic-form input')].some(input => input.value.trim());
    if (editing || unsavedOrigin) {
      const opposition = byId('lead-opposition');
      if (opposition) renderContactOpposition(opposition, state.currentLead);
      return;
    }
  }
  const attribution=(state.leadMetrics?.leadId===state.currentLead.id?state.leadMetrics.attribution:undefined)??state.currentLead.attribution;
  const marker=JSON.stringify([state.currentLead.id,state.currentLead.name,state.currentLead.email,state.currentLead.contactExport,state.currentLead.contactOpposition,state.currentLead.optedOut,state.currentLead.pipeline_id,state.currentLead.stage,getPipelineCatalog().map(item=>[item.id,item.name,item.stages]),state.currentLead.assigned_user_id,state.currentLead.outcome,state.currentLead.lost_reason,state.currentLead.value,state.teamMembers,state.leadMetrics?.leadId===state.currentLead.id?state.leadMetrics:null,attribution]);if(body.dataset.marker===marker)return;body.dataset.marker=marker;body.dataset.lead=String(state.currentLead.id);body.replaceChildren();
  renderLeadContact(body);
  const leadId=state.currentLead.id;const controls=make('div',undefined,'lead-profile-controls');const assigned=make('select');assigned.id='lead-assignee';assigned.append(option('','Não atribuído'));for(const user of state.teamMembers.filter(item=>item.active!==false))assigned.append(option(user.id,user.name||user.email));if(state.currentLead.assigned_user_id&&!state.teamMembers.some(item=>item.id===state.currentLead.assigned_user_id))assigned.append(option(state.currentLead.assigned_user_id,state.currentLead.assigned_user_name||'Usuário anterior'));assigned.value=state.currentLead.assigned_user_id||'';assigned.onchange=async()=>{assigned.disabled=true;try{await api('/leads/'+leadId,'PATCH',{assignment:{userId:assigned.value||null}});await Promise.all([refreshLead(leadId),refreshBoard()]);}catch(error){report(conversation,error);assigned.value=state.currentLead?.assigned_user_id||'';}finally{assigned.disabled=false;}};const assignment=make('label','Responsável pelo atendimento');assignment.dataset.permission='inbox.assign';assignment.append(assigned);controls.append(assignment);
  const canRecordOutcome = state.currentLead.canMoveWithinPipeline !== false;
  const outcome = make('select');
  outcome.id = 'lead-outcome';
  outcome.append(option('open','Em andamento'), option('won','Ganho'), option('lost','Perdido'));
  outcome.value = state.currentLead.outcome || 'open';
  outcome.disabled = !canRecordOutcome;
  const outcomeLabel = make('label','Resultado comercial');
  outcomeLabel.dataset.permission = 'leads.edit';
  outcomeLabel.append(outcome);
  controls.append(outcomeLabel);
  body.append(controls);
  const outcomeActions = make('div', undefined, 'lead-outcome-actions');
  outcomeActions.dataset.permission = 'leads.edit';
  const reason = make('input');
  reason.id = 'lead-lost-reason';
  reason.maxLength = 200;
  reason.disabled = !canRecordOutcome;
  reason.placeholder = 'Ex.: prazo, orçamento, concorrente';
  reason.value = state.currentLead.lost_reason || '';
  const reasonLabel = make('label', 'Motivo da perda');
  reasonLabel.append(reason);
  reasonLabel.hidden = outcome.value !== 'lost';
  outcome.onchange = () => { reasonLabel.hidden = outcome.value !== 'lost'; };
  const value = make('input');
  value.id = 'lead-value';
  value.type = 'number';
  value.min = '0';
  value.max = '1000000000000';
  value.step = 'any';
  value.disabled = !canRecordOutcome;
  value.placeholder = 'Opcional';
  value.value = state.currentLead.value ?? '';
  const valueLabel = make('label', 'Valor do negócio (R$)');
  valueLabel.append(value);
  const save = make('button', 'Atualizar resultado');
  save.type = 'button';
  save.disabled = !canRecordOutcome;
  save.onclick = async () => {
    if (!canRecordOutcome || !value.reportValidity()) return;
    save.disabled = true;
    report(conversation);
    try {
      await api('/leads/'+leadId, 'PATCH', { outcome:{
        status:outcome.value, reason:reason.value.trim(), value:value.value === '' ? null : value.valueAsNumber
      } });
      await Promise.all([refreshLead(leadId), refreshBoard()]);
    } catch (error) {
      if (state.selectedId === leadId) report(conversation, error);
    } finally { save.disabled = false; }
  };
  outcomeActions.append(reasonLabel, valueLabel, save);
  if (!canRecordOutcome) outcomeActions.append(make('p', 'Vincule o contato a um funil para registrar o resultado.'));
  body.append(outcomeActions);
  const metrics = state.leadMetrics?.leadId === leadId ? state.leadMetrics : null;
  const summary = make('div', undefined, 'lead-response-metrics');
  summary.dataset.permissionAny = 'dashboard.view dashboard.view_team';
  const measures = [
    ['Primeira resposta humana', metrics?.firstResponseSeconds, metrics?.firstResponseSamples],
    ['Média de resposta humana', metrics?.averageResponseSeconds, metrics?.responseSamples],
    ['Tempo registrado em atendimento', metrics?.handlingSeconds, metrics?.handlingSamples]
  ];
  for (const [label, seconds, samples] of measures) {
    const item = make('div');
    item.append(make('span', label), make('strong', secondsLabel(seconds)));
    if (Number.isInteger(samples)) {
      item.append(make('small', samples === 1 ? '1 amostra' : samples + ' amostras'));
    }
    summary.append(item);
  }
  body.append(summary);
  const tabs=make('div',undefined,'lead-attribution-tabs');tabs.dataset.permission='tracking.view';const table=make('dl',undefined,'lead-attribution-table');table.dataset.permission='tracking.view';const renderTraffic=()=>{table.replaceChildren();const touch=state.attributionView==='first'?attribution?.firstTouch:attribution?.lastTouch;const labels=[['utm_source','Origem'],['utm_medium','Mídia'],['utm_campaign','Campanha'],['utm_content','Conteúdo'],['utm_term','Termo'],['utm_id','ID da campanha'],['landing_url','Página de entrada'],['referrer','Referência'],['gclid','Google — GCLID'],['gbraid','Google — GBRAID'],['wbraid','Google — WBRAID'],['fbclid','Meta — FBCLID'],['fbc','Meta — identificador de clique (fbc)'],['fbp','Meta — identificador do navegador (fbp)']];if(!touch){table.append(make('p',state.currentLead.trackingHistoryReady===false?'A origem deste contato aguarda a conciliação do histórico.':'Origem ainda não registrada. WhatsApp não envia UTMs automaticamente.','ac-muted'));return;}for(const [key,label]of labels){if(!touch[key]&&!['utm_source','utm_medium','utm_campaign'].includes(key))continue;const item=make('div');item.append(make('dt',label),make('dd',touch[key]||'Não informado'));table.append(item);}if(touch.occurred_at){const item=make('div');item.append(make('dt','Registrado em'),make('dd',new Date(touch.occurred_at).toLocaleString('pt-BR')));table.append(item);}};for(const [id,text]of [['first','Primeira origem'],['last','Última origem']]){const button=make('button',text);button.type='button';button.setAttribute('aria-pressed',String(state.attributionView===id));button.onclick=()=>{state.attributionView=id;for(const child of tabs.children)child.setAttribute('aria-pressed',String(child===button));renderTraffic();};tabs.append(button);}body.append(tabs,table);renderTraffic();
  const details=make('details',undefined,'lead-traffic-editor');details.dataset.permission='tracking.manage';details.hidden=state.currentLead.trackingHistoryReady===false;details.append(make('summary','Registrar origem de uma interação'));const form=make('form',undefined,'lead-traffic-form');const fields={};for(const [key,label]of [['utm_source','Origem (utm_source)'],['utm_medium','Mídia (utm_medium)'],['utm_campaign','Campanha (utm_campaign)'],['utm_content','Conteúdo (utm_content)'],['utm_term','Termo (utm_term)'],['utm_id','ID da campanha (utm_id)'],['landing_url','URL da página de entrada'],['referrer','Página de referência'],['gclid','Google — GCLID'],['gbraid','Google — GBRAID'],['wbraid','Google — WBRAID'],['fbclid','Meta — FBCLID'],['fbc','Meta — identificador de clique (fbc)'],['fbp','Meta — identificador do navegador (fbp)']]){const control=make('input');control.maxLength=['landing_url','referrer'].includes(key)?2000:500;control.name=key;fields[key]=control;const labelElement=make('label',label);labelElement.append(control);form.append(labelElement);}form.append(make('p','Cada registro adiciona uma interação. A primeira origem é preservada e a última é atualizada. A captura pode receber UTMs e identificadores de clique da página. Informe os identificadores reais; UTMs sozinhas não comprovam a atribuição de uma venda.'));const record=make('button','Registrar origem');record.type='submit';form.append(record);form.onsubmit=async event=>{event.preventDefault();const traffic=Object.fromEntries(Object.entries(fields).map(([key,control])=>[key,control.value.trim()]).filter(([,value])=>value));if(!Object.keys(traffic).length){report(conversation,new Error('Preencha a origem ou a URL antes de registrar.'));return;}record.disabled = true;
  report(conversation);
  const { key } = sendCommand('tracking', [leadId, traffic]);
  try {
    await api('/leads/'+leadId, 'PATCH', { traffic }, key ? { 'Idempotency-Key':key } : {});
    if (sendCommands.get('tracking')?.key === key) sendCommands.delete('tracking');
    if (state.selectedId === leadId) {
      const edited = Object.entries(fields).some(([name, control]) => control.value.trim() !== (traffic[name] ?? ''));
      if (!edited) form.reset();
      await refreshLead(leadId);
    }
  } catch (error) {
    if (state.selectedId === leadId) report(conversation, error);
  } finally { record.disabled = false; }};details.append(form);body.append(details);
}

// Diálogo de oposição ao tratamento de dados do contato.
export function bindOpposition() {
  byId('cancel-contact-opposition').onclick = () => oppositionDialog.close();
  oppositionDialog.querySelector('form').onsubmit = async event => {
    event.preventDefault();
    const target = state.oppositionTarget;
    const submit = oppositionDialog.querySelector('[type=submit]');
    if (!target || !oppositionIsCurrent(target) || submit.disabled) return;
    submit.disabled = true;
    report(oppositionDialog);
    try {
      const updated = await api('/leads/' + target.id, 'PATCH', { opposition: true });
      if (!oppositionIsCurrent(target)) return;
      if (updated.optedOut !== true) throw new Error('Reabra a ficha para conferir a oposição.');
      oppositionDialog.close();
      state.currentLead = { ...state.currentLead, optedOut: true };
      state.detailRequest++;
      renderLeadContext();
      updateSend();
      byId('lead-opposition-status')?.focus();
      void refreshBoard().catch(error => {
        if (state.selectedId === target.id) report(conversation, error);
      });
    } catch (error) {
      if (oppositionIsCurrent(target)) report(oppositionDialog, error);
    } finally {
      if (state.oppositionTarget === target) submit.disabled = false;
    }
  };
  oppositionDialog.addEventListener('close', () => {
    if (!oppositionDialog.open) state.oppositionTarget = undefined;
  });
  for (const type of ['crm:lead-closed', 'crm:audience-changing', 'crm:permissions-invalidated', 'crm:permissions-changed']) {
    document.addEventListener(type, () => {
      if (oppositionDialog.open) oppositionDialog.close();
    });
  }
}
