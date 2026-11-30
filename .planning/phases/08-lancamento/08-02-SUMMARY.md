---
phase: 08-lancamento
plan: '02'
status: complete
completed: 2026-11-29
---

# Verificação do pacote recebido

O manifesto vincula a revisão Git a nove insumos versionados de build, ingress, CI, Compose e PostgreSQL. Dois ensaios da revisão local `040c2ee` produziram o mesmo manifesto. O verificador aceitou os bytes canônicos, rejeitou com código 1 um TAR que recebeu um byte extra e usou código 2 quando o arquivo estava ausente. [Verificador](../../../deploy/release-fingerprint.py) · [Procedimento da VPS](../../../deploy/VPS.md)

A promoção ainda requer a versão de produto e os aceites de homologação, recuperação e avaliação independente.
