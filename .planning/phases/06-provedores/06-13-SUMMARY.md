---
phase: 06-provedores
plan: '13'
status: complete
requirements: [INT-01, IDT-02, JOB-01, CRY-01]
---

# PROV-13 · Retorno HTTPS OAuth no navegador

O fluxo usa a sessão PostgreSQL e o documento de conclusão existente. O callback confere a URI, o emissor e todos os parâmetros. A troca envia código e verificador ao emissor sintético em loopback. O certificado é conferido no handshake, seguido de nova verificação da sessão antes de enviar o corpo.

O Chromium concluiu uma troca, recusou emissor divergente e replay e bloqueou o envio do código ao trocar de empresa durante o handshake. A cópia cancelou um ticket pendente. A revisão independente confirmou a ausência de POST com certificado incorreto e conferiu os módulos na imagem Docker. O ensaio integrado terminou com código zero. A jornada depende do perfil local de teste e os provedores comerciais permanecem pausados. [Plano](06-13-PLAN.md)
