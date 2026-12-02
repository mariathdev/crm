// Transação do CRM com a fila de avisos de entrada: os avisos só saem depois do COMMIT e são descartados no ROLLBACK.
// Transações aninhadas guardam e restauram a fila da transação externa.
export function createTransaction(db, onInbound) {
  let pendingInbound = [];
  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    const previousNotifications = pendingInbound;
    pendingInbound = [];
    try {
      const result = action();
      db.exec('COMMIT');
      const committed = pendingInbound;
      pendingInbound = previousNotifications;
      if (onInbound) for (const notification of committed) queueMicrotask(() => onInbound(notification));
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      pendingInbound = previousNotifications;
      throw error;
    }
  }

  // Registra um aviso de mensagem recebida na transação em andamento.
  const queueInbound = notification => { pendingInbound.push(notification); };

  return { transaction, queueInbound };
}
