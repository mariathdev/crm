import { readFile } from 'node:fs/promises';
import { createSyntheticAuthRelay } from './email/mailer.js';
import { createSyntheticAdConversionRelay } from './db/ads/relay.js';
import { readEmailSmtpValidationProfile } from './db/email/smtp-validation-profile.js';
import { readEmailImapValidationProfile } from './db/email/imap-validation-profile.js';
import { readCalendarValidationProfile } from './db/calendar/validation-profile.js';
import { readWorkflowHttpValidationProfile } from './db/workflow/http-validation-profile.js';
import { readWorkflowInboxValidationProfile, readWorkflowInputValidationProfile } from './db/workflow/input-validation-profile.js';
import { createSyntheticOAuthProvider } from './db/oauth/validation-provider.js';

// Relays e perfis sintéticos de validação, lidos na ordem da configuração. Todos são opcionais.
export async function readDemoProfiles({ invitationRelayPort, outboundRelayPort, originPolicy, conversionRelayPort, conversionRelayCertificate, imapValidationFile, mailboxSmtpValidationFile, calendarValidationFile, workflowValidationFile, workflowInputFile, workflowInboxFile, usesOAuthValidation, oauthValidationPort, oauthValidationCertificate }) {
  const authRelay=invitationRelayPort === undefined ? undefined
    : createSyntheticAuthRelay({port:Number(invitationRelayPort),origin:originPolicy.origin});
  const outboundRelay=outboundRelayPort === undefined ? undefined
    : createSyntheticAuthRelay({port:Number(outboundRelayPort),origin:originPolicy.origin}).outbound;
  const conversionRelay=conversionRelayPort === undefined ? undefined
    : createSyntheticAdConversionRelay(Number(conversionRelayPort), await readFile(conversionRelayCertificate));
  const imapValidation = imapValidationFile === undefined ? undefined : await readEmailImapValidationProfile(imapValidationFile);
  const provisionedOutbound = mailboxSmtpValidationFile === undefined ? undefined :
    await readEmailSmtpValidationProfile(mailboxSmtpValidationFile,imapValidation);
  const calendarValidation = calendarValidationFile === undefined ? undefined : await readCalendarValidationProfile(calendarValidationFile);
  const workflowValidation = workflowValidationFile === undefined ? undefined : await readWorkflowHttpValidationProfile(workflowValidationFile);
  const workflowInput = workflowInputFile === undefined ? undefined : await readWorkflowInputValidationProfile(workflowInputFile);
  const workflowInbox = workflowInboxFile === undefined ? undefined : await readWorkflowInboxValidationProfile(workflowInboxFile);
  const oauthValidation = usesOAuthValidation ? createSyntheticOAuthProvider({
    port: Number(oauthValidationPort), certificate: await readFile(oauthValidationCertificate), origin: originPolicy.origin
  }) : undefined;
  return { authRelay, outboundRelay, conversionRelay, imapValidation, provisionedOutbound, calendarValidation, workflowValidation, workflowInput, workflowInbox, oauthValidation };
}
