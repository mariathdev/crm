---
phase: 04-migracao
plan: '100'
status: complete
completed: 2026-11-30
---

# Recepção IMAP com cursor PostgreSQL

A migração 114 grava a mensagem RFC 822 cifrada e autentica o cursor por empresa, caixa e geração. O sampler abre INBOX com EXAMINE, consulta a janela por UID e confere todos os resultados de FETCH, inclusive o tamanho. A transação coordena a concorrência pelo cursor. A troca de UIDVALIDITY conserva a geração anterior e o papel da aplicação não pode reativá-la nem retroceder um cursor.

O Compose confirmou dois UIDs esparsos, lote interrompido, UID ausente, rollback após falha de chave, corrida com duas submissões e reinício sem duplicação. O backup pelo papel de leitura restaurou três estados de geração e quatro mensagens em duas empresas, sem remetente, assunto ou data em claro. O ensaio conjunto passou IMAP, WebAuthn, SMTP, automação e conversões.

A revisão independente conferiu o transporte TLS com ImapFlow 2.11, certificado divergente, tamanho divergente, corrida, reversão e zeroização. A aceitação cobre a caixa de teste com certificado fixado. A importação comercial exige limites para respostas ESEARCH e tratamento de mensagens acima do limite de ensaio. A caixa do CRM recebe a projeção no plano 04-101.
