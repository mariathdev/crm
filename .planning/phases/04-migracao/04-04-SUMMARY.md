---
phase: 04-migracao
plan: '04'
status: complete
requirements: [DAT-01, IDT-01, IDT-02, CRY-01]
---

# MIG-03 · Reconciliação da identidade e das autorias

O leitor de identidade usa a mesma cópia congelada do inventário. O SQLite é aberto em modo imutável e somente leitura. O inventário confere o hash de cada banco antes e depois das consultas. A reconciliação compara a estrutura e os hashes com o manifesto aceito, e devolve o SHA-256 determinístico desse manifesto.

A projeção conserva os identificadores e estados globais, os vínculos, papéis, revisões e permissões por empresa. A conta raiz precisa ter proprietário ativo e protegido. Os padrões de permissões do legado aplicam-se a esquemas anteriores à coluna. O esquema atual exige um valor legível, incluindo `[]` quando a escolha vazia é explícita. Autorias e atribuições históricas da caixa de entrada são conferidas no escopo da empresa, inclusive o destinatário registrado nos eventos. O vínculo revogado permanece disponível para reconciliar autoria. A ausência da caixa de uma empresa provisionada impede o aceite.

Consultas selecionam campos de identidade e os identificadores necessários para validar referências. E-mail e dados de instalação usados na comparação ficam no processo de leitura. A saída contém apenas IDs, estados, capacidades, revisões, contagens e o hash do manifesto. O fluxo de corte requer novo login. A transferência de autenticação tem contrato próprio.

As provas usam dois espaços sintéticos, usuário com permissões diferentes, vínculo revogado, convite pendente, sessão aberta e registros de autoria. Também cobrem corrupção, manifesto divergente, autor de outra empresa, esquema sem as colunas modernas e caixa obrigatória ausente. A revisão independente confirmou o tratamento de permissões nulas e de capacidades incompletas do proprietário após a correção, com 35 testes focados aprovados em Windows.

A carga do próximo lote usa o checkpoint PostgreSQL aprovado em MIG-02. [Plano 04-05](04-05-PLAN.md)
