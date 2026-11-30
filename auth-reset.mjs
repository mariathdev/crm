import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { createAuth } from './auth.js';
import { acquireRuntimeWriterLock } from './storage/runtime-writer-lock.js';
import { selectRuntimeDatabase } from './storage/postgres-deployment-profile.js';

if (!process.argv.includes('--confirm')) {
  console.error('Pare o servidor antes de recuperar o acesso. Isso encerra as sessões, preserva os dados do CRM e permite criar uma nova senha.');
  console.error('Para continuar: node --env-file-if-exists=.env auth-reset.mjs --confirm');
  process.exitCode = 1;
} else {
  const directory = resolve(process.env.DATA_DIR || 'data');
  const port = Number(process.env.PORT || 3000);
  try {
    const database = selectRuntimeDatabase({ setting: process.env.CRM_DEMO_POSTGRES,
      legacy: process.env.CRM_LEGACY_SQLITE_CHARACTERIZATION ?? '0',
      requirePostgres: process.env.CRM_REQUIRE_POSTGRES, requireTls: process.env.CRM_REQUIRE_POSTGRES_TLS,
      vpsValidation: process.env.CRM_VPS_SYNTHETIC_STAGING });
    if (database === '1') {
      const result = spawnSync(process.execPath, [fileURLToPath(new URL('./server.js', import.meta.url)), '--prepare-demo-auth-recovery'],
        { stdio: 'inherit' });
      if (result.error) throw result.error;
      process.exitCode = result.status ?? 1;
    } else {
      const release = acquireRuntimeWriterLock(directory);
      try {
        if (lstatSync(resolve(directory, 'postgres-demo-writer.json'), { throwIfNoEntry: false })) {
          throw new Error('Use a configuração PostgreSQL do CRM para preparar a recuperação deste diretório.');
        }
        const auth = createAuth({ directory, port, recovery: true });
        try {
          auth.prepareRecovery();
        } finally {
          auth.close();
        }
      } finally {
        release();
      }
      const delivery = process.env.CRM_PUBLIC_ORIGIN
        ? 'disponível em DATA_DIR/setup-private/first-access.txt'
        : 'exibido no terminal';
      console.log(`Recuperação preparada. Inicie o servidor e abra o novo link de primeiro acesso ${delivery}.`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
