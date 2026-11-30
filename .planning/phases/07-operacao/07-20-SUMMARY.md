---
phase: 07-operacao
plan: '20'
status: complete
completed: 2026-11-30
---

# Conferência de recebimento IMAP em cópias restauradas

O cursor autentica quantas mensagens foram aceitas a partir do UID coberto. A preparação offline verifica os totais, a posição dos UIDs e a geração ativa por caixa no PostgreSQL. O relatório distingue gerações completas, parcialmente cobertas e anteriores ao comprovante. O cursor anterior conserva leitura e sua prova começa no próximo intervalo confirmado.

O ensaio Docker restaurou quatro mensagens em duas empresas. Uma cópia separada omitiu uma mensagem abaixo do cursor e outra cópia omitiu a geração ativa inteira. Ambas foram recusadas para a empresa afetada. O preparo de autenticação repetiu o relatório com dois registros verificados no banco do Chromium. O teste integrado encerrou com código zero, incluindo conversões, SMTP e WebAuthn.

Quatro testes Node e uma revisão independente com AEAD conferiram a restauração, a compatibilidade anterior, a ausência de geração ativa e o limite de 119 dos 128 bytes. A contagem comprova a cardinalidade das mensagens. A abertura do envelope autentica o conteúdo de cada mensagem. O inventário do backup cobre a omissão da própria caixa junto de todas as gerações.
