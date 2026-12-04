import { resolve } from 'node:path';
import { createPublicOriginPolicy } from './http/origin.js';
import { selectRuntimeDatabase } from './db/core/deployment-profile.js';

// Lê e valida as variáveis de ambiente. Falha na partida, com mensagem em português, em combinação inválida.
export function readConfig(env = process.env, platform = process.platform) {
  const directory=resolve(env.DATA_DIR||'data');
  const port=Number(env.PORT??3000);if(!Number.isInteger(port)||port<1||port>65535)throw new Error('PORT inválida');
  const bindAddress=env.CRM_BIND_ADDRESS??'127.0.0.1';
  if(!['127.0.0.1','0.0.0.0'].includes(bindAddress))throw new Error('CRM_BIND_ADDRESS deve ser 127.0.0.1 ou 0.0.0.0.');
  const originPolicy=createPublicOriginPolicy({configuredOrigin:env.CRM_PUBLIC_ORIGIN,port,bindAddress});
  const mfaSetting=env.CRM_REQUIRE_PRIVILEGED_MFA??'0';
  if(!['0','1'].includes(mfaSetting))throw new Error('CRM_REQUIRE_PRIVILEGED_MFA deve ser 0 ou 1.');
  const postgresRequired = env.CRM_REQUIRE_POSTGRES ?? '0';
  const postgresTlsRequired = env.CRM_REQUIRE_POSTGRES_TLS ?? '0';
  const syntheticInvites = env.CRM_DEMO_INVITATION_CAPTURE ?? '0';
  const vpsValidation = env.CRM_VPS_SYNTHETIC_STAGING ?? '0';
  const accountMailFile = env.CRM_VPS_ACCOUNT_MAIL_FILE;
  const ownerTotpFile = env.CRM_OWNER_TOTP_FILE;
  const invitationRelayPort = env.CRM_DEMO_INVITATION_SMTP_PORT;
  const outboundRelayPort = env.CRM_DEMO_OUTBOUND_SMTP_PORT;
  const conversionCurrency = env.CRM_DEMO_AD_CONVERSION_CURRENCY;
  const conversionRelayPort = env.CRM_DEMO_AD_CONVERSION_RELAY_PORT;
  const conversionRelayCertificate = env.CRM_DEMO_AD_CONVERSION_RELAY_CERT;
  const imapValidationFile = env.CRM_DEMO_IMAP_VALIDATION_FILE;
  const mailboxSmtpValidationFile = env.CRM_DEMO_MAILBOX_SMTP_VALIDATION_FILE;
  const calendarValidationFile = env.CRM_DEMO_CALENDAR_VALIDATION_FILE;
  const workflowValidationFile = env.CRM_DEMO_WORKFLOW_VALIDATION_FILE;
  const workflowInputFile = env.CRM_DEMO_WORKFLOW_INPUT_FILE;
  const workflowInboxFile = env.CRM_DEMO_WORKFLOW_INBOX_FILE;
  const oauthValidationPort = env.CRM_DEMO_OAUTH_VALIDATION_PORT;
  const oauthValidationCertificate = env.CRM_DEMO_OAUTH_VALIDATION_CERT;
  const usesOAuthValidation = oauthValidationPort !== undefined || oauthValidationCertificate !== undefined;
  if (!['0','1'].includes(postgresRequired)) throw new Error('CRM_REQUIRE_POSTGRES deve ser 0 ou 1.');
  if (!['0','1'].includes(postgresTlsRequired)) throw new Error('CRM_REQUIRE_POSTGRES_TLS deve ser 0 ou 1.');
  const postgresSetting = selectRuntimeDatabase({ setting: env.CRM_DEMO_POSTGRES,
    legacy: env.CRM_LEGACY_SQLITE_CHARACTERIZATION ?? '0', requirePostgres: postgresRequired,
    requireTls: postgresTlsRequired, vpsValidation });
  if (!['0','1'].includes(vpsValidation) || (vpsValidation === '1' && (postgresSetting !== '1' || postgresRequired !== '1'))) {
    throw new Error('A homologação sintética na VPS exige um escritor PostgreSQL configurado.');
  }
  if (!['0','1'].includes(syntheticInvites) || (syntheticInvites === '1' && postgresSetting !== '1')) {
    throw new Error('A captura de convites exige o modo PostgreSQL de demonstração.');
  }
  if (accountMailFile !== undefined && (!accountMailFile || vpsValidation !== '1' || postgresTlsRequired !== '1' || mfaSetting !== '1'
    || originPolicy.origin !== 'https://crm.followleadz.com.br' || syntheticInvites === '1' || invitationRelayPort !== undefined)) {
    throw new Error('O SMTP de contas exige o perfil HTTPS PostgreSQL da VPS.');
  }
  if (ownerTotpFile !== undefined && (!ownerTotpFile || postgresSetting !== '1' || mfaSetting !== '1'
    || !originPolicy.origin || (vpsValidation === '1'
      ? postgresTlsRequired !== '1' || originPolicy.origin !== 'https://crm.followleadz.com.br'
      : !new URL(originPolicy.origin).hostname.endsWith('.test')))) {
    throw new Error('O autenticador do titular exige o perfil HTTPS PostgreSQL autorizado.');
  }
  if (invitationRelayPort !== undefined && (syntheticInvites !== '1' || mfaSetting !== '1')) {
    throw new Error('O relay SMTP sintético exige convite PostgreSQL e WebAuthn ativos.');
  }
  if (outboundRelayPort !== undefined && (postgresSetting !== '1' || vpsValidation === '1' || mfaSetting !== '1')) {
    throw new Error('O relay de saída exige a validação PostgreSQL local com WebAuthn.');
  }
  if (conversionCurrency !== undefined && (postgresSetting !== '1' || vpsValidation === '1' || !/^[A-Z]{3}$/.test(conversionCurrency))) {
    throw new Error('A moeda de conversão sintética exige a validação PostgreSQL local.');
  }
  if ((conversionRelayPort !== undefined || conversionRelayCertificate !== undefined)
    && (!conversionRelayPort || !conversionRelayCertificate || !conversionCurrency || mfaSetting !== '1' || !originPolicy.origin)) {
    throw new Error('O receptor de conversões exige porta, certificado dedicado, moeda sintética e WebAuthn.');
  }
  if (imapValidationFile !== undefined && (!imapValidationFile || postgresSetting !== '1' || vpsValidation === '1'
    || mfaSetting !== '1' || !originPolicy.origin)) {
    throw new Error('A caixa IMAP de validação exige PostgreSQL local e WebAuthn.');
  }
  if (mailboxSmtpValidationFile !== undefined && (!mailboxSmtpValidationFile || !imapValidationFile || postgresSetting !== '1'
    || vpsValidation === '1' || mfaSetting !== '1' || !originPolicy.origin || !new URL(originPolicy.origin).hostname.endsWith('.test'))) {
    throw new Error('O SMTP da caixa provisionada exige IMAP, PostgreSQL local, WebAuthn e domínio de teste.');
  }
  if (calendarValidationFile !== undefined && (postgresSetting !== '1' || vpsValidation === '1'
    || mfaSetting !== '1' || !originPolicy.origin || !new URL(originPolicy.origin).hostname.endsWith('.test'))) {
    throw new Error('A publicação de agenda de validação exige PostgreSQL local, WebAuthn e um domínio de teste.');
  }
  if (workflowValidationFile !== undefined && (!workflowValidationFile || postgresSetting !== '1' || vpsValidation === '1'
    || mfaSetting !== '1' || !originPolicy.origin || !new URL(originPolicy.origin).hostname.endsWith('.test'))) {
    throw new Error('A automação HTTPS de validação exige PostgreSQL local, WebAuthn e um domínio de teste.');
  }
  if (workflowInputFile !== undefined && (!workflowInputFile || postgresSetting !== '1' || vpsValidation === '1'
    || mfaSetting !== '1' || !originPolicy.origin || !new URL(originPolicy.origin).hostname.endsWith('.test'))) {
    throw new Error('O gatilho HTTPS exige PostgreSQL local, WebAuthn e um domínio de teste.');
  }
  if (workflowInboxFile !== undefined && (!workflowInboxFile || postgresSetting !== '1' || vpsValidation === '1'
    || mfaSetting !== '1' || !originPolicy.origin || !new URL(originPolicy.origin).hostname.endsWith('.test'))) {
    throw new Error('A automação da caixa exige PostgreSQL local, WebAuthn e um domínio de teste.');
  }
  if (usesOAuthValidation && (!oauthValidationPort || !oauthValidationCertificate || postgresSetting !== '1'
    || vpsValidation === '1' || mfaSetting !== '1' || !originPolicy.origin || !new URL(originPolicy.origin).hostname.endsWith('.test'))) {
    throw new Error('A validação OAuth exige PostgreSQL local, WebAuthn e um domínio de teste.');
  }
  if ((postgresRequired === '1' || postgresTlsRequired === '1') && postgresSetting !== '1') {
    throw new Error('O perfil exige um escritor PostgreSQL configurado.');
  }
  if (postgresSetting === '1' && platform !== 'linux') {
    throw new Error('O escritor PostgreSQL exige Linux. Use a prévia pelo Docker Compose.');
  }
  return {directory, port, bindAddress, originPolicy, mfaSetting, postgresRequired, postgresTlsRequired, syntheticInvites, vpsValidation, accountMailFile, ownerTotpFile, invitationRelayPort, outboundRelayPort, conversionCurrency, conversionRelayPort, conversionRelayCertificate, imapValidationFile, mailboxSmtpValidationFile, calendarValidationFile, workflowValidationFile, workflowInputFile, workflowInboxFile, oauthValidationPort, oauthValidationCertificate, usesOAuthValidation, postgresSetting};
}
