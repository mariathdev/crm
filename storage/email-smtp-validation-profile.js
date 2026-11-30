import { createHash, X509Certificate } from 'node:crypto';
import { checkServerIdentity } from 'node:tls';
import nodemailer from 'nodemailer';
import SMTPConnection from 'nodemailer/lib/smtp-connection/index.js';
import { syntheticOutboundAddress } from './email-outbound.js';
import { readPrivateTlsAuthority } from './postgres-transport.js';
import { readPrivateValidationSettings } from './private-validation-settings.js';

const host='127.0.0.1';
const invalid=()=>new Error('Confira o relay SMTP privado da caixa de validação.');
const failed=()=>new Error('O SMTP da caixa provisionada não confirmou o envio.');

export async function readEmailSmtpValidationProfile(path,imap) {
  try {
    const preferences=await readPrivateValidationSettings(path);
    if (!preferences || Object.keys(preferences).sort().join()!=='certificateFile,port' || !imap) throw invalid();
    const {port,certificateFile}=preferences;
    if (!Number.isInteger(port) || port<1024 || port>65535) throw invalid();
    const authorities=await readPrivateTlsAuthority(certificateFile);
    if (authorities.length!==1) throw invalid();
    const trusted=new X509Certificate(authorities[0]);
    const {workspaceId,mailbox}=imap;
    const {id:accountId,email,ownerUserId}=mailbox;
    if (syntheticOutboundAddress(email)!==email) throw invalid();
    const revision=createHash('sha256').update(JSON.stringify([workspaceId,accountId,email,ownerUserId,port,trusted.fingerprint256])).digest('hex');
    const formatter=nodemailer.createTransport({streamTransport:true,buffer:true,newline:'windows',
      disableFileAccess:true,disableUrlAccess:true});

    const tls={ ca:authorities[0],minVersion:'TLSv1.2',rejectUnauthorized:true,
      checkServerIdentity:(_name,certificate)=>checkServerIdentity(host,certificate) ||
        (certificate.fingerprint256===trusted.fingerprint256 ? undefined : failed()) };
    return Object.freeze({workspaceId,accountId,revision,
      async send(command,beforeSmtp) {
        const {fromAddress,to,subject,text,messageId,replyMessageId}=command;
        if (command.workspaceId!==workspaceId || command.accountId!==accountId || command.mailboxRevision!==revision ||
          typeof beforeSmtp!=='function' || fromAddress!==email || syntheticOutboundAddress(to)!==to) throw failed();
        const formatted=await formatter.sendMail({from:{address:email,name:'Follow Leadz CRM'},to:{address:to},
          subject:'[CRM] '+subject,text,messageId,...(replyMessageId && {inReplyTo:replyMessageId,references:[replyMessageId]}),
          disableFileAccess:true,disableUrlAccess:true});
        if (formatted.messageId!==messageId) throw failed();
        return new Promise((resolve,reject)=>{
          const smtp=new SMTPConnection({host,port,secure:false,requireTLS:true,tls,
            connectionTimeout:5000,greetingTimeout:5000,socketTimeout:7000,debug:false,logger:false});
          let settled=false;
          const finish=(error,result)=>{
            if(settled)return;
            settled=true;
            clearTimeout(deadline);
            smtp.close();
            if(error)reject(failed());
            else resolve(result);
          };
          const deadline=setTimeout(()=>finish(failed()),8000);
          smtp.on('error',finish);
          smtp.once('end',()=>finish(failed()));
          smtp.connect(()=>{
            void (async()=>{
              if(!smtp.secure)throw failed();
              const approved=await beforeSmtp();
              if(settled)return;
              if(!approved){finish(null,null);return;}
              smtp.send({from:email,to:[to],size:formatted.message.length},formatted.message,(error,result)=>{
                if(error || !result?.accepted?.includes(to) || result.rejected?.length){finish(failed());return;}
                finish(null,{accepted:true,messageId});
              });
            })().catch(finish);
          });
        });
      }
    });
  } catch { throw invalid(); }
}
