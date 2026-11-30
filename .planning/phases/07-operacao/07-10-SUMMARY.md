---
phase: 07-operacao
plan: '10'
status: complete
completed: 2026-11-30
---

# Carga assimétrica e isolamento da caixa em duas empresas

A prévia descartável na porta 4237 executou 540 operações em 13,526 s. Foram 480 requisições de oito clientes da empresa principal e 60 de dois clientes da secundária, com zero erros. Cada quadro foi comparado com os marcadores exclusivos das duas empresas durante a carga. As 54 repetições devolveram o recibo original e as métricas conferiram a contagem de respostas confirmadas.

Os dois streams SSE foram mantidos abertos. Cada escrita de controle atualizou somente a assinatura da sua empresa. A sessão principal recebeu 409 quando tentou acessar o quadro com o identificador da secundária no cabeçalho.

| Empresa | Quadro p95 | Envio p95 | Indicador p95 |
| --- | ---: | ---: | ---: |
| Principal | 624,78 ms | 680,88 ms | 266,30 ms |
| Secundária | 471,23 ms | 647,54 ms | 183,42 ms |

O ensaio usa transporte simulado e o mesmo titular sintético com duas sessões de empresa. O perfil contratado de volume, usuários e seus limites continua no aceite operacional. [Sonda](../../../tests/postgres-load-smoke.py)
