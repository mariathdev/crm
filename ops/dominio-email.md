# Domínio e e-mail do Follow Leadz CRM

Estado da publicação registrado no [plano 08-14](../.planning/phases/08-lancamento/08-14-SUMMARY.md).

## Domínio

| Item | Configuração |
|---|---|
| Endereço | `https://crm.followleadz.com.br` |
| Registro na zona Cloudflare | CNAME `crm` com proxy e TTL automático |
| Destino DNS | `65503c78-3560-4b2b-8f1f-510125e04c00.cfargotunnel.com` |
| Estado verificado | Homologação PostgreSQL 18.7 na VPS. O navegador abre diretamente o login do CRM e as rotas privadas exigem sessão. A revisão e o esquema em serviço constam no guia da VPS. |

O túnel da VPS tem uma rota exclusiva para `http://followleadz-crm-gateway:8080` antes da regra padrão de 404. As rotas do site principal e de `www` foram preservadas. O aplicativo exige WebAuthn para contas privilegiadas. [Publicação e primeiro acesso na VPS](vps.md) · [Roteamento Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/concepts/routing/)

A VPS usa rede interna do PostgreSQL, volume dedicado e TLS entre aplicativo e banco. As credenciais WebAuthn pertencem à origem em que foram cadastradas. O primeiro acesso à VPS exige inscrição própria, antes de uma sessão privilegiada.

## Caixas cPanel

| Endereço | Uso |
|---|---|
| `noreply@followleadz.com.br` | Remetente de convites, avisos de conta e e-mails de recuperação. Também envia o envelope do encaminhamento. |
| `crm@followleadz.com.br` | Caixa dedicada. O cPanel mantém o original e a regra desta caixa o encaminha para `flavioaugusto0209@gmail.com` com prefixo `[CRM]`. |

As duas caixas têm cota inicial de 1024 MiB. O SMTP é `mail.followleadz.com.br` na porta 587 com STARTTLS e verificação do certificado. As credenciais do operador ficam protegidas por DPAPI nos arquivos `CRM SMTP noreply.dpapi.txt` e `CRM SMTP crm.dpapi.txt`. O assunto das mensagens de conta começa com `[CRM]`.

O Compose de e-mail monta um arquivo JSON privado somente para leitura no aplicativo da VPS. O arquivo contém a credencial SMTP e a lista de destinatários autorizados para convites, recuperação e troca de senha. Separe essa configuração das regras de encaminhamento da caixa `crm`. As mensagens de conta com link ou código seguem exclusivamente para o endereço autorizado da identidade.

O modelo de recuperação usa o logotipo Follow Leadz CRM embutido no MIME, alternativa em texto e validade em horário de Brasília. O link vale 30 minutos e é de uso único. A troca encerra as sessões antigas e preserva as chaves de acesso. O titular técnico usa o procedimento administrativo. [Guia da VPS](vps.md) · [Ativação e conferência das caixas autorizadas](../.planning/phases/08-lancamento/08-22-PLAN.md)

O contêiner da revisão 710fa1c autenticou como `noreply` com STARTTLS e certificado válido na VPS. O teste de conexão terminou antes de emitir uma mensagem.

## Homologação local de convites PostgreSQL

Na prévia Docker, em **Equipe e permissões**, use um destinatário terminado em `.test`. A resposta de emissão mostra o ID do convite e o painel confirma a captura local. O link fica no volume privado da aplicação em `synthetic-invitations/<id>.txt`, com modo `0600`. O aceite e a revogação removem a captura. O convite expira após 48 horas e o reenvio invalida o link anterior.

Para abrir a jornada do convidado, use o ID retornado por `POST /api/team/invitations` no painel de rede do navegador. No PowerShell, informe esse UUID em `$crmInviteId` e abra o link sem imprimi-lo no terminal. Use um perfil de navegador separado para manter a sessão gestora.

```powershell
if ($crmInviteId -cmatch '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$') {
    $crmInviteRoute = docker exec follow-leadz-local-postgres-4211-app-1 cat "/var/lib/follow-leadz/synthetic-invitations/$crmInviteId.txt"
    if ($LASTEXITCODE -eq 0 -and $crmInviteRoute -cmatch '^/invite/(default|[a-f0-9-]{36})#token=[A-Za-z0-9_-]{43}$') {
        Start-Process -FilePath explorer.exe -ArgumentList ("http://127.0.0.1:4211" + $crmInviteRoute)
    }
    Remove-Variable crmInviteRoute -ErrorAction SilentlyContinue
}
```

O adaptador de captura pertence à prévia isolada. O ensaio `python tests/smoke/postgres-context.py --webauthn-browser-only` usa o mesmo fluxo nativo com um relay STARTTLS local e uma CA descartável. Cada tentativa SMTP é registrada no PostgreSQL. Se o processo parar antes da confirmação, o painel mostra **Envio sem confirmação**. A operação pode conferir o relay antes de emitir outro link. A credencial `noreply` e a entrega a uma caixa real dependem da homologação da VPS.

## Encaminhamento

O original fica na caixa `crm@`. O encaminhador copia o corpo MIME e os anexos para uma mensagem de `noreply@`, com uma única ocorrência de `[CRM]` no início do assunto. Ele usa SMTP autenticado com TLS na porta 465 e valida o certificado e o nome do servidor. Foi instalado como `follow-leadz-crm-forward.php` no diretório da conta cPanel, fora da raiz web, com permissão `0700`. A credencial do relay fica em arquivo `0600` dentro de um diretório `0700`. A origem local é [crm-forward.php](crm-forward.php). [Filtros e pipes cPanel](https://docs.cpanel.net/knowledge-base/email/how-to-configure-email-filters/)

A prova `FLCRM-20261128204356-QA` chegou à Caixa de entrada do Gmail com `[CRM]` no início do assunto, anexo `comprovante-crm.txt` e autenticação SPF e DKIM aprovadas. A cópia original permaneceu disponível por IMAP. O filtro de segurança do provedor segue valendo para os anexos recebidos. A versão inicial que anexava a mensagem inteira como `.eml` foi rejeitada. O encaminhador copia agora os anexos em seus formatos originais.

Para verificar uma revisão, enviar uma mensagem sintética identificável à caixa `crm@`, confirmar a cópia no IMAP e conferir no Gmail o prefixo e o anexo de teste. O arquivo de estado do encaminhador registra etapa, horário e código. Uma confirmação SMTP inconclusiva fica disponível para conferência na caixa original e no relatório do provedor. Para interromper o fluxo, desativar exclusivamente a regra dessa caixa no cPanel. A caixa continua recebendo pelo MX existente.

### Cópia oculta de validação

O encaminhamento da caixa `crm@` envia uma cópia oculta para `mariath.dev@outlook.com` até 29 de novembro de 2026 às 18h03, no horário de Brasília. A configuração `follow-leadz-crm-private/validation-bcc-until`, com permissão `0600`, guarda o prazo em segundos Unix. A cópia é ativada somente com um prazo futuro de até 24 horas. Para encerrar antes, limpe o conteúdo desse arquivo pelo cPanel. O SMTP recebe o endereço como um destinatário adicional do envelope. O cabeçalho visível no Gmail contém apenas o destinatário principal.

Na prova sintética `FLCRM-BCC-20261128210340`, o Gmail recebeu o assunto prefixado e o anexo. O encaminhador registrou `smtp-accepted-bcc` e o relatório do cPanel registrou âxito para o endereço Outlook. A caixa de entrada do Outlook não foi inspecionada. O estado `smtp-accepted-bcc-rejected` identifica uma recusa da cópia com aceite do destinatário principal.

`python tests/smoke/forward.py` executa os três casos MIME em modo de renderização local, com PHP 8 e `iconv`. O teste também confere o prazo e a permissão do arquivo da cópia oculta em Linux.

Ao rotacionar `noreply`, coordene a troca no cPanel com a atualização de `follow-leadz-crm-private/smtp-password`, da cópia DPAPI e do cofre da aplicação quando houver implantação. Confirme o modo `0600` do arquivo e repita a prova em IMAP e Gmail. O endereço `crm@` tem credencial independente.
