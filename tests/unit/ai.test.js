import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateReply } from '../../src/ai/index.js';

test('monta a entrada de PDF por provedor e rejeita um anexo não autorizado', async () => {
  const result = JSON.stringify({ reply: 'Arquivo recebido.', attachmentId: 999, handoff: false });
  const cases = [
    ['openai', 'OPENAI_API_KEY', 'api.openai.com',
      body => body.input[0].content[1].file_data,
      { output: [{ content: [{ type: 'output_text', text: result }] }] }],
    ['claude', 'ANTHROPIC_API_KEY', 'api.anthropic.com',
      body => body.messages[0].content[1].source.data,
      { content: [{ type: 'text', text: result }] }],
    ['gemini', 'GEMINI_API_KEY', 'generativelanguage.googleapis.com',
      body => body.contents[0].parts[1].inlineData.data,
      { candidates: [{ content: { parts: [{ text: result }] } }] }]
  ];
  const bytes = Buffer.from('%PDF-1.7');
  for (const [provider, env, hostname, readFile, response] of cases) {
    const original = process.env[env];
    process.env[env] = 'fixture';
    try {
      const reply = await generateReply({
        config: { provider, instructions: 'Responda com brevidade.' }, history: [], incoming: 'Segue.',
        media: { bytes, kind: 'document', mime: 'application/pdf', name: 'teste.pdf' },
        attachments: [{ id: 7, title: 'Catálogo' }],
        async fetcher(url, { body }) {
          assert.equal(new URL(url).hostname, hostname);
          assert.ok(readFile(JSON.parse(body)).endsWith(bytes.toString('base64')));
          return { ok: true, json: async () => response };
        }
      });
      assert.deepEqual(reply, { reply: 'Arquivo recebido.', attachmentId: null });
    } finally {
      if (original === undefined) delete process.env[env];
      else process.env[env] = original;
    }
  }
});

for(const provider of ['openai','claude','gemini'])test(`authorized media selection uses CRM delivery independently of the ${provider} model modality`,async()=>{
 const resultText=JSON.stringify({reply:'Segue a foto do produto.',attachmentId:7,handoff:false});
 const payload=provider==='openai'?{output:[{content:[{type:'output_text',text:resultText}]}]}:provider==='claude'?{content:[{type:'text',text:resultText}]}:{candidates:[{content:{parts:[{text:resultText}]}}]};
 const result=await generateReply({config:{provider,instructions:'Atenda de forma breve.'},apiKey:'fixture-not-real',incoming:'Consegue me mandar uma foto?',attachments:[{id:7,title:'Foto do produto',kind:'image'}],fetcher:async(url,init)=>{const request=JSON.stringify(JSON.parse(init.body));assert.match(request,/o CRM realiza o envio do arquivo escolhido/);assert.match(request,/Foto do produto/);return{ok:true,json:async()=>payload};}});
 assert.equal(result.attachmentId,7);assert.equal(result.reply,'Segue a foto do produto.');
});
