/** Shared, deterministic chart data for the dashboard and its PDF export. */
export const distributionColors = Object.freeze(['#2463F4','#22A092','#C68726','#8664B2','#5596C9','#8392A9']);

export function distribution(entries, { maxSlices = 6, otherLabel = 'Outros' } = {}) {
 const grouped = new Map();
 for (const entry of entries || []) {
  const value = Number(entry.value), label = String(entry.label || 'Sem identificação');
  if (!Number.isFinite(value) || value <= 0) continue;
  grouped.set(label, (grouped.get(label) || 0) + value);
 }
 const all = [...grouped].map(([label,value]) => ({label,value})).sort((a,b) => b.value - a.value || a.label.localeCompare(b.label,'pt-BR'));
 const total = all.reduce((sum,item) => sum + item.value,0);
 if (!total) return {total:0,items:[]};
 const limit = Math.max(2,Math.min(10,Math.floor(Number(maxSlices) || 6)));
 const items = all.length > limit ? [...all.slice(0,limit-1),{label:otherLabel,value:all.slice(limit-1).reduce((sum,item) => sum + item.value,0)}] : all;
 const portions = items.map((item,index) => ({...item,index,units:Math.floor(item.value/total*1000),remainder:item.value/total*1000%1}));
 let missing = 1000 - portions.reduce((sum,item) => sum + item.units,0);
 const order = [...portions].sort((a,b) => b.remainder - a.remainder || a.index - b.index);
 for (let index=0;missing>0;index++,missing--) order[index % order.length].units++;
 return {total,items:portions.map(({label,value,units},index) => ({label,value,percentage:units/10,color:distributionColors[index%distributionColors.length]}))};
}

export function stageDistribution(snapshot = {}) {
 return distribution((snapshot.funnel || []).map(row => ({label:row.name || row.id,value:row.current})),{otherLabel:'Demais etapas'});
}

export function sourceDistribution(snapshot = {}) {
 return distribution((snapshot.sources || []).map(row => ({label:row.source || 'Sem atribuição',value:row.leads})),{otherLabel:'Outras origens'});
}
