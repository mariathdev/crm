// Apoio ao atendimento por IA: pedido de atendente humano e leitura do resultado.
/** A direct request is different from mentioning, quoting or declining human assistance. */
export function requestsHumanAttendance(input) {
  const text=String(input||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/["“][^"”]*["”]|'[^']*'|`[^`]*`/g,' ');
  return text.split(/[.!?;\n]/).some(part=>{
    const person='(?:atendente|humano|pessoa|consultor|equipe humana|atendimento humano)';
    if(/\b(?:hipoteticamente|caso eu|se eu (?:quiser|pedir|precisar|disser|solicitar))\b/.test(part))return false;
    const clause=part.replace(new RegExp('\\b(?:nao|nem)\\s+(?:quero|preciso|desejo|prefiro|me (?:passe|transfira|encaminhe)|gostaria)[^,;.!?]{0,45}'+person,'g'),' ');
    const intent='(?:quero|preciso|desejo|prefiro|gostaria)(?:\\s+de)?';
    const direct=new RegExp('\\b'+intent+'\\s+(?:de\\s+)?(?:(?:um|uma|o|a)\\s+)?'+person+'\\b');
    const conversation=new RegExp('\\b'+intent+'\\s+(?:falar|conversar|ser atendid[oa]|receber atendimento|atendimento|ajuda)[^,;.!?]{0,25}\\b'+person+'\\b');
    const transfer=new RegExp('\\b(?:me transfira|me passe|me encaminhe|transfira|chame|pode chamar|pode me (?:passar|transferir|encaminhar)|posso falar|poderia chamar)[^,;.!?]{0,35}\\b'+person+'\\b');
    return direct.test(clause)||conversation.test(clause)||transfer.test(clause)||new RegExp('^\\s*'+person+'(?:\\s+(?:por favor|agora|pfv|pf))?\\s*$').test(clause);
  });
}
export function aiCompletion(result,config={}) {
  const status=result?.conversationStatus;
  if(!['success','lost'].includes(status)||result.awaitReply===true||result.actions?.some(action=>action.status==='confirmation_required'))return null;
  const criterion=status==='success'?(config.completionCriteria?.success||config.training?.success):(config.completionCriteria?.loss||config.training?.loss);
  return typeof criterion==='string'&&criterion.trim()&&typeof result.completionReason==='string'&&result.completionReason.trim()?status:null;
}
