import { withWorkspaceTransaction } from '../../core/postgres.js';
import { createSavedReply, readSavedReplyAttachment, readSavedReplyLibrary, readSavedReplyReceipt, retireSavedReply } from '../../operations/saved-replies.js';

// Respostas salvas do ensaio de escrita: leitura da biblioteca, recibos e criação ou retirada.
export function createWriterSavedReplies({ writerPool, keyProvider, workspaceId }) {
  let savedReplyVersion = 0;

  return {
    readSavedReplyArchive({ after, id }, requireViewer) {
      return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
        await requireViewer(tx);
        return id ? readSavedReplyAttachment(tx,keyProvider,workspaceId,id)
          : readSavedReplyLibrary(tx,keyProvider,workspaceId,after);
      });
    },
    savedReplyVersion: () => savedReplyVersion,
    savedReplyReceipt(commandId, requestFingerprint, requireManager) {
      return withWorkspaceTransaction(writerPool,workspaceId,async tx =>
        readSavedReplyReceipt(tx,keyProvider,workspaceId,await requireManager(tx),commandId,requestFingerprint));
    },
    async mutateSavedReply(command, requireManager) {
      const result = await withWorkspaceTransaction(writerPool, workspaceId, async tx => {
        const member = await requireManager(tx);
        return command.id ? retireSavedReply(tx,keyProvider,workspaceId,member,command.id,command.commandId)
          : createSavedReply(tx,keyProvider,workspaceId,member,command);
      });
      if (command.id) savedReplyVersion++;
      return result;
    },
  };
}
