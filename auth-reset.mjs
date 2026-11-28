import { resolve } from 'node:path';
import { createAuth } from './auth.js';

if (!process.argv.includes('--confirm')) {
  console.error('Pare o servidor antes de recuperar o acesso. Isso encerra as sessões, preserva os dados do CRM e permite criar uma nova senha.');
  console.error('Para continuar: node --env-file-if-exists=.env auth-reset.mjs --confirm');
  process.exitCode = 1;
} else {
  const directory = resolve(process.env.DATA_DIR || 'data');
  const port = Number(process.env.PORT || 3000);
  try {
    const auth = createAuth({ directory, port, recovery: true });
    try {
      auth.prepareRecovery();
    } finally {
      auth.close();
    }
    const delivery = process.env.CRM_PUBLIC_ORIGIN
      ? 'disponível em DATA_DIR/setup-private/first-access.txt'
      : 'exibido no terminal';
    console.log(`Recuperação preparada. Inicie o servidor e abra o novo link de primeiro acesso ${delivery}.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
