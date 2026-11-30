---
phase: 07-operacao
plan: '19'
status: complete
completed: 2026-11-30
---

# Custódia Transit do arquivo de campanhas

A configuração opcional do escritor usa uma chave Transit e um token dedicados para abrir os envelopes de campanha, audiência e manifesto. O catálogo versionado fica no PostgreSQL. A aplicação valida a autoridade TLS e relê o token em arquivo privado. Novas gravações exigem a chave ativa. Arquivos anteriores usam o ID local fixado e conservam o manifesto original.

OpenBao e PostgreSQL em rede isolada verificaram rotação, separação entre tokens, recusa de arquivo com acesso compartilhado e leitura legada durante uma pane. A falha no Transit recusou gravação nova e repetição sem avançar o checkpoint. A restauração PostgreSQL conferiu 29 envelopes Transit, 15 versões ativas e três arquivos de campanha sem conteúdo sintético em claro. O ensaio de transporte conferiu TLS PostgreSQL e WebAuthn de validação. Sete testes Node e a revisão independente cobriram prazo, encerramento e escopo.

A opção permanece disponível para homologação isolada. A ativação na VPS depende da operação da custódia, da distribuição do token e da verificação de recuperação no destino.
