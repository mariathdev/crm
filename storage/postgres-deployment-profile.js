const vpsOrigin = 'https://crm.followleadz.com.br';

export function assertSyntheticWriterProfile({ bindAddress, whatsappEnabled, publicOrigin, mfaOrigin, ownerEmail,
  requireTls, captureInvitations, invitationRelay, recoveryRelay, outboundRelay, conversionCurrency, conversionRelay, imapValidation,
  vpsValidation }) {
  const syntheticOwner = typeof ownerEmail === 'string' && /^[^\s@]+@[^\s@]+\.test$/.test(ownerEmail);
  const loopback = bindAddress === '127.0.0.1';
  const mfaAtOrigin = mfaOrigin?.origin === publicOrigin;
  const validOrigin = vpsValidation
    ? publicOrigin === vpsOrigin && mfaAtOrigin && requireTls === true && !captureInvitations && !invitationRelay
      && !recoveryRelay && !outboundRelay && conversionCurrency === undefined && !conversionRelay && !imapValidation
    : !publicOrigin || (mfaAtOrigin && mfaOrigin?.hostname?.endsWith('.test'));
  if (!loopback || whatsappEnabled || !syntheticOwner || !validOrigin) {
    throw new Error('Confira a origem, o proprietário sintético, WebAuthn, TLS e o transporte do perfil PostgreSQL.');
  }
}
