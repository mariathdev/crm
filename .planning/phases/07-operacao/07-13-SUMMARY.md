---
phase: 07-operacao
plan: '13'
status: complete
completed: 2026-11-30
---

# Restauro seletivo da caixa mista

O primeiro checkpoint restaura o legado e repete os importadores sobre o destino congelado. Após essa prova, duas entradas nativas de mesma coordenada são criadas em empresas distintas. A entrada da empresa selecionada ativa a supressão e a entrada da outra continua normal.

O segundo checkpoint usa RLS para extrair seis tabelas, incluindo a autoridade e o comprovante de entrada. A cópia que perdeu o comprovante foi recusada pela chave estrangeira da mensagem, dentro da transação. A cópia íntegra recuperou texto, anexo e supressão com a chave histórica da empresa selecionada. As seis projeções coincidiram e a auditoria confirmou a ausência de registros e objetos da outra empresa. O ensaio PostgreSQL passou, assim como doze sondagens independentes da orquestração.

O recorte cobre o histórico e a política de contato do núcleo da caixa. A preparação seletiva de credenciais globais e a reintegração a provedores seguem no roteiro.
