import { closeSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** All server modes and the rollback command acquire the same local process lock before opening CRM data. */
export function acquireRuntimeWriterLock(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filename = join(directory, '.crm-runtime-writer.sqlite');
  try { closeSync(openSync(filename, 'wx', 0o600)); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const entry = lstatSync(filename);
  if (!entry.isFile() || entry.nlink !== 1) throw new Error('O arquivo de trava do CRM é inválido.');
  const lock = new DatabaseSync(filename);
  try { lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE'); }
  catch {
    lock.close();
    throw new Error('Já existe um processo usando este diretório do CRM.');
  }
  return () => lock.close();
}
