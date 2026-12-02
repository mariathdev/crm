import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, openSync, readSync, realpathSync, writeSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { acquireRuntimeWriterLock } from '../src/db/core/runtime-writer-lock.js';
import { setTimeout as sleep } from 'node:timers/promises';

/** Require sustained failure and stable recovery before emitting an event. */
export function createPostgresHealthEvents(emit, active = null) {
  let incident = active?.incident??null;
  let failures = 0;
  let recoveries = 0;
  let firstFailure = active?.firstFailure;

  return function observe(ready, reason, now = Date.now()) {
    if (!ready) {
      recoveries = 0;
      if (incident) return;
      firstFailure ??= now;
      failures += 1;
      if (failures === 3) {
        firstFailure=Math.min(firstFailure,now);
        incident = randomUUID();
        emit({event:'postgres_unready',severity:'error',incident,reason,observedAt:new Date(now).toISOString()}, {incident,firstFailure});
      }
      return;
    }
    failures = 0;
    if (incident) {
      recoveries += 1;
      if (recoveries < 2) return;
      emit({ event: 'postgres_recovered', severity: 'info', incident,
        observedAt: new Date(now).toISOString(), observedDurationMs: Math.max(0, now - firstFailure) }, null);
      incident = null;
      recoveries = 0;
    }
    firstFailure = undefined;
  };
}

export async function probePostgresHealth(port, signal, fetcher = fetch) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new TypeError('Informe uma porta local válida.');
  try {
    const result = await fetcher(`http://127.0.0.1:${port}/health/postgres`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]), redirect: 'error', cache: 'no-store'
    });
    await result.body?.cancel();
    if (result.status === 204) return { ready: true };
    return { ready: false, reason: result.status === 503 ? 'unready' : 'unexpected_status' };
  } catch {
    return { ready: false, reason: 'transport' };
  }
}

const reasonCodes=new Set(['transport','unready','unexpected_status']);
const alertId=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const invalidJournal=()=>new Error('O diário privado de prontidão diverge do formato esperado.');

function verifyRecord(record){
  if(!record || Object.keys(record).sort().join()!=='active,event,version')throw invalidJournal();
  const {event,active,version}=record;
  const observed=typeof event?.observedAt==='string' ? Date.parse(event.observedAt) : NaN;
  if(version!==1 || typeof event?.incident!=='string' || !alertId.test(event.incident) || !Number.isFinite(observed) ||
    new Date(observed).toISOString()!==event.observedAt)throw invalidJournal();
  if(event.event==='postgres_unready'){
    if(Object.keys(event).sort().join()!=='event,incident,observedAt,reason,severity' || event.severity!=='error' || !reasonCodes.has(event.reason) || active?.incident!==event.incident ||
      Object.keys(active).sort().join()!=='firstFailure,incident' || !Number.isSafeInteger(active.firstFailure) || active.firstFailure<0 || active.firstFailure>observed)throw invalidJournal();
    return;
  }
  if(Object.keys(event).sort().join()!=='event,incident,observedAt,observedDurationMs,severity' ||
    event.event!=='postgres_recovered' || event.severity!=='info' || active!==null ||
    !Number.isSafeInteger(event.observedDurationMs) || event.observedDurationMs<0)throw invalidJournal();
}

function syncDirectory(directory){
  const descriptor=openSync(directory,'r');
  try{fsyncSync(descriptor);}finally{closeSync(descriptor);}
}

export function openPostgresHealthJournal(directory,port=4211){
  if(process.platform!=='linux'||typeof directory!=='string'||!isAbsolute(directory)||
    !Number.isInteger(port)||port<1024||port>65535)throw invalidJournal();
  const base=lstatSync(directory);
  if(!base.isDirectory() || base.uid!==process.geteuid() || (base.mode&0o022)!==0 ||
    realpathSync(directory)!==resolve(directory))throw invalidJournal();
  const privateDirectory=join(directory,`postgres-observer-${port}`);
  const unlock=acquireRuntimeWriterLock(privateDirectory);
  let fd;
  try{
    fd=openSync(join(privateDirectory,'events.jsonl'),constants.O_CREAT|constants.O_RDWR|constants.O_APPEND|constants.O_NOFOLLOW,0o600);
    const {size,mode,uid,nlink}=fstatSync(fd);
    if((mode&0o170000)!==0o100000 || (mode&0o077)!==0 || uid!==process.geteuid() || nlink!==1)throw invalidJournal();
    let active=null;
    if(size){
      const tail=Buffer.alloc(Math.min(size,4096));
      if(readSync(fd,tail,0,tail.length,size-tail.length)!==tail.length)throw invalidJournal();
      const end=tail.lastIndexOf(10);
      const suffix=tail.length-1-end;
      if(suffix>=1024 || (end<0 && size>tail.length))throw invalidJournal();
      if(end>=0){
        const start=(end===0 ? -1 : tail.lastIndexOf(10,end-1))+1;
        if(!start&&size>tail.length)throw invalidJournal();
        let record;
        try{record=JSON.parse(tail.toString('utf8',start,end));}
        catch{throw invalidJournal();}
        verifyRecord(record);
        active=record.active;
      }
      if(suffix){
        ftruncateSync(fd,size-suffix);
        fsyncSync(fd);
      }
    }
    syncDirectory(privateDirectory);
    syncDirectory(directory);
    let closed=false;
    return {
      get active(){return active && {...active};},
      append(event,state){
        if(closed)throw invalidJournal();
        const entry={version:1,event,active:state};
        verifyRecord(entry);
        if(state ? active!==null : active?.incident!==event.incident)throw invalidJournal();
        const line=Buffer.from(JSON.stringify(entry)+'\n');
        if(line.length>1024 || writeSync(fd,line,0,line.length)!==line.length)throw invalidJournal();
        fsyncSync(fd);
        active=state && {...state};
      },
      close(){
        if(closed)return;
        closed=true;
        try{closeSync(fd);}finally{unlock();}
      }
    };
  }catch(error){
    try{if(fd!==undefined)closeSync(fd);}finally{unlock();}
    throw error;
  }
}

if (import.meta.main) {
  const port = Number(process.env.CRM_PREVIEW_PORT ?? 4211);
  const shutdown = new AbortController();
  process.once('SIGINT', () => shutdown.abort());
  process.once('SIGTERM', () => shutdown.abort());
  const journalDirectory=process.env.CRM_HEALTH_JOURNAL_DIRECTORY;
  const journal=journalDirectory===undefined ? null : openPostgresHealthJournal(journalDirectory,port);
  const observe=createPostgresHealthEvents((event,state)=>{
    journal?.append(event,state);
    process.stdout.write(JSON.stringify(event)+'\n');
  },journal?.active);
  try{
    while (!shutdown.signal.aborted) {
      const { ready, reason } = await probePostgresHealth(port, shutdown.signal);
      if (shutdown.signal.aborted) break;
      observe(ready, reason);
      try { await sleep(2000, undefined, { signal: shutdown.signal }); }
      catch (error) { if (error.name !== 'AbortError') throw error; }
    }
  }finally{journal?.close();}
}
