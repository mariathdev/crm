import { json, RequestError } from '../http/utils.js';

// Configuração do e-mail de envio e convites da equipe. Devolve true quando a rota respondeu.
export async function handleMailRoutes({ path, method, response, mailer, readWorkspaceJson, request, user, auth }) {
  if(path==='/api/mail/settings'){
   if(method==='GET'){ json(response,200,mailer.status()); return true; }
   if(method==='PUT'){ json(response,200,await mailer.configure(await readWorkspaceJson(request,16*1024))); return true; }
   if(method==='DELETE'){ json(response,200,await mailer.clear()); return true; }
  }
  if(path==='/api/mail/test'&&method==='POST'){ json(response,200,await mailer.test()); return true; }
  if(path==='/api/mail/send-test'&&method==='POST'){ json(response,200,await mailer.sendTest(user.email)); return true; }
  if(path==='/api/team/invitations'&&method==='GET'){const status=mailer.status();json(response,200,{...auth.invitations(request),mail:{configured:status.configured,verified:status.verified,localOnly:status.localOnly||!status.publicBaseUrl}}); return true;}
  const invitationAction=/^\/api\/team\/invitations\/([a-f0-9-]{36})(?:\/(resend))?$/.exec(path);
  if(invitationAction&&method==='DELETE'&&!invitationAction[2]){ json(response,200,auth.revokeInvitation(invitationAction[1],request)); return true; }
  if((path==='/api/team/invitations'&&method==='POST')||(invitationAction?.[2]==='resend'&&method==='POST')){
   const settings=mailer.status();
   if(!settings.configured)throw new RequestError(409,'Configure e teste o e-mail de envio na seção Equipe antes de convidar pessoas.');
   if(settings.localOnly||!settings.publicBaseUrl)throw new RequestError(409,'Configure um domínio público HTTPS do CRM para que a pessoa consiga abrir o convite.');
   const created=invitationAction?auth.resendInvitation(invitationAction[1],request,{publicBaseUrl:settings.publicBaseUrl}):auth.createInvitation(await readWorkspaceJson(request,32*1024),request,{publicBaseUrl:settings.publicBaseUrl});
   const invite=created.invitation;
   let delivery,deliveryError;
   try{
    delivery=await mailer.sendInvitation({to:invite.email,name:invite.name,workspaceName:invite.workspaceName,inviterName:user.name||user.email,roleLabel:invite.roleLabel,permissionsSummary:invite.permissionLabels,url:created.url,expiresAt:invite.expiresAt});
   }catch(error){deliveryError=error.status?error.message:'O servidor de e-mail não confirmou o envio. Revise a conexão e tente reenviar.';}
   const delivered=auth.markInvitationDelivery(invite.id,{deliveryVersion:created.deliveryVersion,...(deliveryError?{status:'failed',error:deliveryError}:{status:'sent',sentAt:Date.parse(delivery.sentAt),messageId:delivery.messageId})});
   json(response,invitationAction?200:201,delivered); return true;
  }
  return false;
}
