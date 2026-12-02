import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeContact,adReferral,adRanking} from '../../src/leads/tools.js';
test('normalizes phone or email imports and rejects incomplete identifiers',()=>{
 assert.equal(normalizeContact({telefone:'+55 (11) 98765-4321'}).address,'5511987654321@s.whatsapp.net');
 assert.equal(normalizeContact({email:'A@example.com'}).address,'a@example.com');
 assert.throws(()=>normalizeContact({nome:'Ana'}));
});
test('valida endereços e nomes novos sem alterar o leitor de contatos legados', () => {
  const strict = { strict: true };
  for (const email of ['dois@enderecos@example.test', 'controle\u0000@example.test']) {
    assert.throws(() => normalizeContact({ email }, strict), { status: 400, message: 'Informe um e-mail válido.' });
  }
  assert.throws(() => normalizeContact({ nome: { toString: 'inválido' }, email: 'a@example.test' }, strict),
    { status: 400, message: 'Registro inválido.' });
  assert.equal(normalizeContact({ email: 'A@example.test' }, strict).address, 'a@example.test');
});
test('CTWA metadata identifies the ad; later clicks cannot claim an earlier sale',()=>{
 const ref=adReferral({extendedTextMessage:{contextInfo:{externalAdReply:{sourceType:'ad',sourceId:'123',ctwaClid:'click',title:'Campanha A'}}}});
 assert.equal(ref.ctwa_clid,'click');assert.equal(adReferral({conversation:'click'}),undefined);
 const touch={...ref,lead_id:2,occurred_at:'2026-01-01',id:1};
 const sale={lead_id:2,pipeline_id:'p',type:'outcome',outcome:'won',created_at:'2026-02-01',details:'{"value":130}'};
 const rows=adRanking({touches:[touch,{...touch,wa_ad_id:'456',occurred_at:'2026-03-01'}],events:[sale,sale]},new Set([2]));
 assert.equal(rows[0].id,'123');assert.equal(rows[0].sales,1);assert.equal(rows[0].value,130);assert.equal(rows[1].sales,0);
});
