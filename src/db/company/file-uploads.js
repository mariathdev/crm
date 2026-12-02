import { createHash } from 'node:crypto';
import { extractKnowledge } from '../../ai/platform.js';
import { operationText } from '../../operations/validation.js';
import { RequestError } from '../../http/utils.js';
import { legacyCompanyMaterialMaxBytes } from '../legacy/company-profile.js';

const png=Buffer.from('89504e470d0a1a0a','hex');
const jpeg=Buffer.from([255,216,255]);

export function logoMime(bytes){
  if(bytes.subarray(0,8).equals(png))return 'image/png';
  if(bytes.subarray(0,3).equals(jpeg))return 'image/jpeg';
  if(bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP')return 'image/webp';
  return null;
}

export async function prepareCompanyFile({name,mime,data,kind='document'}){
  const label=operationText(name,240,'Nome do arquivo').replace(/[\x00-\x1f\x7f/\\]/g,'_');
  if(!label||!label.isWellFormed()||!['document','logo'].includes(kind)||typeof data!=='string'
    ||data.length>4*Math.ceil(legacyCompanyMaterialMaxBytes/3)||data.length%4||!/^[A-Za-z0-9+/]+={0,2}$/.test(data)){
    throw new RequestError(400,'Envie um arquivo válido de até 8 MB.');
  }
  const bytes=Buffer.from(data,'base64');
  let ready=false;
  try{
    if(!bytes.length||bytes.length>legacyCompanyMaterialMaxBytes||bytes.toString('base64')!==data){
      throw new RequestError(400,'Envie um arquivo válido de até 8 MB.');
    }
    let format,extracted='';
    if(kind==='logo'){
      format=logoMime(bytes);
      if(!format)throw new RequestError(422,'Use um logotipo PNG, JPG ou WebP.');
    }else{
      const parsed=await extractKnowledge({name:label,mime,bytes});
      format=parsed.mime;
      extracted=parsed.extracted;
    }
    const hash=createHash('sha256').update(bytes).digest('hex');
    ready=true;
    return {name:label,mime:format,kind,extracted,hash,size:bytes.length,bytes};
  }finally{if(!ready)bytes.fill(0);}
}
