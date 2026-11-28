---
phase: 03-postgresql
plan: '05'
status: complete
completed: 2026-11-28
---

# Custódia de chaves de dados via OpenBao Transit

O adaptador resolve uma chave encapsulada pelo catálogo e chama a operação de abertura num destino HTTPS configurado pela instalação. O contexto autenticado inclui empresa, finalidade e versão de chave. A resposta tem limite de 8 KiB. O prazo cobre catálogo, credencial, conexão e corpo. O provedor recusa redirecionamento e só aceita uma chave de 32 bytes. A revisão independente conferiu validação de escopo e formato, limites de rede, tratamento de falhas e a política separada de provisionamento.

Os cinco testes focados passaram em Windows e Linux. O ensaio isolado passou duas vezes com OpenBao 2.7.3 e PostgreSQL 18.7. O papel de serviço abriu a chave e teve criação de chave, rotação, cifragem e abertura de outra chave negadas. As versões anteriores permaneceram legíveis após a rotação. A cópia de envelope e catálogo exigiu credencial de serviço. A queda do OpenBao interrompeu uma escrita sem inserir contato ou mensagem. O dump lógico de três pares preservou as duas versões sem texto claro dos campos protegidos. [OpenBao Transit](https://openbao.org/docs/secrets/transit/)

Para implantar, fornecer catálogo durável de envelopes por escopo com orçamento próprio de conexão, credencial renovável de serviço, CA adequada ao ambiente e custódia da chave mestra separada das cópias do CRM. O isolamento da fixture usa rede privada e autoridade temporária. A aplicação de prévia usa SQLite. [Adaptador](../../../storage/transit-key-provider.js) · [Ensaio](../../../tests/openbao-key-smoke.py) · [Diário](../../../progress.txt)
