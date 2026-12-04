export function stageDetails(catalog, pipelineId) {
  return (catalog?.stages ?? [])
    .filter(stage => stage.pipelineId === pipelineId)
    .sort((a, b) => a.position - b.position)
    .map(({ id, name, position, outcome }) => ({ id, name, position, outcome }));
}

export function stagePairs(rows) {
  return rows.map(({ id, name }) => [id, name]);
}

export function routingDestinations(catalog) {
  return (catalog?.pipelines ?? []).map(({ id, name, active, isDefault }) => ({
    id, name, active, isDefault, stages: stagePairs(stageDetails(catalog, id)),
  }));
}
