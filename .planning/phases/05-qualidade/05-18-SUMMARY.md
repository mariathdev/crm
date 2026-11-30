---
phase: 05-qualidade
plan: '18'
status: complete
completed: 2026-11-30
---

# Primeiros ganhos na ficha do contato

A ficha consulta os comprovantes PostgreSQL do contato selecionado. A rota abre os envelopes após conferir anúncios e acesso ao contato. Ela revalida a sessão e a carteira antes de devolver funil, etapa, data e valor. O indicador de origem exige também permissão de rastreamento. A resposta usa cache privado desabilitado.

O corte integrado passou 16 testes. A ficha preservou o valor inicial após reabertura, trouxe o primeiro ganho de outro funil e devolveu o mesmo resultado depois do restauro. Foram verificadas a perda de acesso ao contato, a ausência de permissão de anúncios e a projeção sem indicador para quem consulta anúncios sem rastreamento.

Chromium em 1440 e 390 px abriu o resumo pelo teclado, conferiu o valor anterior e limpou o painel na troca de contato. Cinco testes da rota e a revisão independente, com 33 testes e sondagens, cobriram a mudança de carteira, respostas atrasadas e envelopes autênticos com formato inválido.
