const vpsOrigin = 'https://crm.followleadz.com.br';

export function selectRuntimeDatabase({ setting, legacy, requirePostgres, requireTls, vpsValidation }) {
  if (![setting, requirePostgres, requireTls, vpsValidation].every(value => value === undefined || ['0','1'].includes(value))
    || !['0','1'].includes(legacy)) {
    throw new Error('Confira os parâmetros de armazenamento do CRM.');
  }
  if (legacy === '1') {
    if (setting === '1' || requirePostgres === '1' || requireTls === '1' || vpsValidation === '1') {
      throw new Error('O perfil de caracterização histórica é incompatível com PostgreSQL obrigatório.');
    }
    return '0';
  }
  if (setting === '0') throw new Error('A execução do CRM exige um escritor PostgreSQL configurado.');
  return '1';
}

export function assertSyntheticWriterProfile({ bindAddress, whatsappEnabled, publicOrigin, mfaOrigin, ownerEmail,
  requireTls, captureInvitations, invitationRelay, accountRelay, recoveryRelay, passwordChangeRelay, outboundRelay, conversionCurrency, conversionRelay, imapValidation, oauthValidation, whatsappValidationAdapter, calendarValidationDestination, workflowValidationTarget, workflowInputEnabled, workflowInbox,
  vpsValidation }) {
  const syntheticOwner = typeof ownerEmail === 'string' && /^[^\s@]+@[^\s@]+\.test$/.test(ownerEmail);
  const loopback = bindAddress === '127.0.0.1';
  const mfaAtOrigin = mfaOrigin?.origin === publicOrigin;
  const validOrigin = vpsValidation
    ? publicOrigin === vpsOrigin && mfaAtOrigin && requireTls === true && !captureInvitations && !invitationRelay
      && !recoveryRelay && !passwordChangeRelay && !outboundRelay && conversionCurrency === undefined && !conversionRelay && !imapValidation && !oauthValidation && !whatsappValidationAdapter && !calendarValidationDestination && !workflowValidationTarget && !workflowInputEnabled && !workflowInbox
    : (!oauthValidation && !whatsappValidationAdapter && !calendarValidationDestination && !workflowValidationTarget && !workflowInputEnabled && !workflowInbox && !publicOrigin) || (mfaAtOrigin && mfaOrigin?.hostname?.endsWith('.test'));
  if ((accountRelay && (!vpsValidation || typeof accountRelay.recovery !== 'function'
    || typeof accountRelay.invitation !== 'function' || typeof accountRelay.allowsRecipient !== 'function')) || (passwordChangeRelay && (!mfaAtOrigin || !recoveryRelay)) || !loopback || whatsappEnabled || !syntheticOwner || !validOrigin) {
    throw new Error('Confira a origem, o proprietário sintético, WebAuthn, TLS e o transporte do perfil PostgreSQL.');
  }
}
