import test from 'node:test';
import assert from 'node:assert/strict';
import {distribution,stageDistribution,sourceDistribution} from '../../web/dashboard-distributions.js';

test('percentage charts keep a consistent denominator and round to exactly 100 percent',()=>{
 const value=distribution([{label:'A',value:1},{label:'B',value:1},{label:'C',value:1}]);
 assert.equal(value.total,3);assert.equal(value.items.reduce((sum,item)=>sum+Math.round(item.percentage*10),0),1000);assert.deepEqual(value.items.map(item=>item.percentage),[33.4,33.3,33.3]);
 assert.deepEqual(distribution([{label:'A',value:0},{label:'B',value:-1},{label:'C',value:NaN}]),{total:0,items:[]});
});

test('stage charts use current stage stock and acquisition charts use complete source cohorts, never the truncated lead list or event totals',()=>{
 const snapshot={summary:{won:25,lost:5,open:100},leads:[{outcome:'won'}],funnel:[{name:'Entrada',current:8},{name:'Proposta',current:2}],sources:[{source:'google',campaign:'A',leads:6},{source:'google',campaign:'B',leads:3},{source:'meta',leads:1}]};
 assert.equal(stageDistribution(snapshot).total,10);assert.deepEqual(stageDistribution(snapshot).items.map(item=>item.percentage),[80,20]);
 assert.equal(sourceDistribution(snapshot).total,10);assert.deepEqual(sourceDistribution(snapshot).items.map(item=>[item.label,item.value,item.percentage]),[['google',9,90],['meta',1,10]]);
});

test('small slices remain represented by an explicit aggregate, keeping all lead counts',()=>{
 const result=distribution(Array.from({length:20},(_,index)=>({label:'Origem '+index,value:index+1})),{otherLabel:'Outras origens'});
 assert.equal(result.items.length,6);assert.equal(result.total,210);assert.equal(result.items.at(-1).label,'Outras origens');assert.equal(result.items.reduce((sum,item)=>sum+item.value,0),210);assert.equal(result.items.reduce((sum,item)=>sum+Math.round(item.percentage*10),0),1000);
});
