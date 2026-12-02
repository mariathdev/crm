import { convertVoiceNote } from '../audio.js';
export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function json(response, status, payload, maximumBytes) {
  const body = JSON.stringify(payload);
  if (maximumBytes !== undefined && Buffer.byteLength(body) > maximumBytes) {
    throw new RequestError(422, 'O histórico excede o limite de tamanho desta operação.');
  }
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(body);
}

const inboxEventChecks = new WeakMap();

export async function writeAuthorizedInboxEvent(response, frame) {
  if (response.destroyed || response.writableEnded) return;
  const pending = inboxEventChecks.get(response);
  if (pending) {
    if (!frame) pending.recheck = true;
    if (frame && (!pending.frame || frame.startsWith('event:'))) pending.frame = frame;
    return;
  }
  const state = { frame, recheck: false };
  inboxEventChecks.set(response, state);
  try {
    while (!response.destroyed && !response.writableEnded) {
      state.recheck = false;
      if (!await response.crmSessionCurrent()) {
        response.end();
        break;
      }
      // A change may have reached the stream after the previous database read.
      if (state.recheck) continue;
      if (state.frame && !response.destroyed && !response.writableEnded) {
        if (response.writableNeedDrain) response.destroy();
        else response.write(state.frame);
      }
      break;
    }
  } catch {
    response.destroy();
  } finally {
    inboxEventChecks.delete(response);
  }
}

export async function readJsonBytes(request, limit = 16384) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new RequestError(415, 'Use application/json.');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > limit) throw new RequestError(413, 'Requisição muito grande.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

export async function readJson(request, limit = 16384) {
  const raw = await readJsonBytes(request, limit);
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    return data;
  } catch {
    throw new RequestError(400, 'JSON inválido.');
  }
}

export function requiredText(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new RequestError(400, `Preencha o texto com até ${max} caracteres.`);
  }
  return value.trim();
}

export const mediaLimit = 24 * 1024 * 1024;
export const messageLimit = 4 * Math.ceil(mediaLimit / 3) + 16384;
export const historyPageResponseLimit = 4 * 1024 * 1024;
export const contactExportResponseLimit = 32 * 1024 * 1024;

export function sendAttachment(response, media, rangeHeader) {
  const document = media.kind === 'document';
  const headers = { 'Content-Type': document ? 'application/octet-stream' : media.mime };
  if (document) {
    const encoded = encodeURIComponent(media.name.toWellFormed()).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16));
    headers['Content-Disposition'] = "attachment; filename*=UTF-8''" + encoded;
  } else {
    headers['Accept-Ranges'] = 'bytes';
  }

  const range = document ? null : /^bytes=(\d+)-(\d*)$/.exec(rangeHeader ?? '');
  if (range) {
    const start = Number(range[1]);
    const last = media.bytes.length - 1;
    const end = range[2] ? Math.min(Number(range[2]), last) : last;
    if (start > end) {
      response.writeHead(416, { 'Content-Range': 'bytes */' + media.bytes.length });
      return response.end();
    }
    headers['Content-Range'] = `bytes ${start}-${end}/${media.bytes.length}`;
    headers['Content-Length'] = end - start + 1;
    response.writeHead(206, headers);
    return response.end(media.bytes.subarray(start, end + 1));
  }
  response.writeHead(200, { ...headers, 'Content-Length': media.bytes.length });
  return response.end(media.bytes);
}

export async function uploadedAttachment({ name, mime, mode, data }, { deferAudio = false } = {}) {
  const filename = requiredText(name, 240).replace(/[\x00-\x1f\x7f/\\]/g, '_').toWellFormed();
  if (typeof data !== 'string' || data.length > 4 * Math.ceil(mediaLimit / 3)
      || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw new RequestError(400, 'Selecione um arquivo de até 24 MB.');
  }
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length || bytes.length > mediaLimit) throw new RequestError(400, 'Selecione um arquivo de até 24 MB.');
  if (mode === 'audio') {
    const prepareBytes = () => convertVoiceNote(bytes).catch(error => { throw new RequestError(422, error.message); });
    let converted;
    try {
      if (bytes.length > 8 * 1024 * 1024) throw new RequestError(400, 'Selecione um áudio de até 8 MB.');
      converted = deferAudio ? bytes : await prepareBytes();
      return { kind: 'audio', bytes: converted, name: filename, mime: 'audio/ogg', ...(deferAudio && { prepareBytes }) };
    } finally { if (converted !== bytes) bytes.fill(0); }
  }
  if (mode === 'media') {
    if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return { kind: 'image', bytes, name: filename, mime: 'image/jpeg' };
    if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return { kind: 'image', bytes, name: filename, mime: 'image/png' };
    if (/\.mp4$/i.test(filename) && bytes.toString('ascii', 4, 8) === 'ftyp') return { kind: 'video', bytes, name: filename, mime: 'video/mp4' };
    throw new RequestError(422, 'Use JPG, PNG ou MP4 para mídia. Para outros formatos, escolha Arquivo.');
  }
  if (mode !== 'document') throw new RequestError(400, 'Escolha o tipo de anexo.');
  const safeMime = typeof mime === 'string' && mime.length <= 120 && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(mime)
    ? mime : 'application/octet-stream';
  return { kind: 'document', bytes, name: filename, mime: safeMime };
}

export function attachmentMessageBody(caption, { kind, name }) {
  if (typeof caption !== 'string' || caption.trim().length > 4000) throw new RequestError(400, 'Use até 4000 caracteres na legenda.');
  return kind === 'audio' ? '[Áudio] ' + name : caption.trim();
}

