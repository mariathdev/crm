---
phase: 04-migracao
plan: '25'
status: complete
requirements: [DAT-01, ADS-01, JOB-01, CRY-01]
---

# MIG-23 · Carga cifrada das entregas de conversão

O seletor lê somente a página da cópia conferida. A carga autentica a venda e a configuração pausada da mesma empresa. Os identificadores, recibos, destinos e mensagens de erro ficam cifrados. As marcas de tentativa original e os horários UTC são autenticados junto ao estado da entrega.

A deduplicação usa um HMAC por empresa com a versão fixada junto ao primeiro lote. A carga confere a recuperação da chave pelo ID e usa um verificador separado para recusar material divergente após o primeiro lote. O ensaio confirmou que uma rotação da chave ativa preserva a unicidade do evento nas próximas páginas.

Uma entrega confirmada permanece terminal mesmo quando precisa de conciliação por falta de destino. Um envio interrompido fica incerto para a retomada. Destino incompatível exige revisão. Todas as entregas permanecem pausadas. A cópia restaurou seis entregas e seis checkpoints de duas empresas. Passaram cinco verificações da história no PostgreSQL, 510 testes no Compose Linux e a revisão independente. [Carga de conversões](04-26-PLAN.md)
