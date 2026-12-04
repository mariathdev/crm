export function outputs(node) {
  if (node.type === 'stop' || node.type === 'handoff') return [];
  if (node.type === 'condition') {
    return [
      { key: 'yes', label: 'Sim', target: node.yes },
      { key: 'no', label: 'Não', target: node.no },
    ];
  }
  if (node.type === 'choice') {
    return (node.options || []).map((option, index) => ({
      key: 'option:' + index,
      label: option.label || option.value || 'Opção ' + (index + 1),
      target: option.next,
    }));
  }
  const result = [{ key: 'next', label: node.type === 'http' ? 'Sucesso' : 'Próximo', target: node.next }];
  if (node.type === 'http') result.push({ key: 'error', label: 'Falha', target: node.error });
  return result;
}

export function setOutput(node, key, target) {
  if (key.startsWith('option:')) node.options[Number(key.split(':')[1])].next = target;
  else node[key] = target;
}
