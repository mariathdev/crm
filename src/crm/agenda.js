// Agenda e automação: fluxos, campanhas, mensagens agendadas, configuração de automação e restauração de saídas confirmadas.
export function createAgenda({ db, transaction, enqueueFlow, readSession, updateSchedule, autoConfig, cancelAutomation, optedOut, findSchedules, withAttachment, storeAttachment, nextSchedule, manualSchedule, recordOutbound, enterNode, addDetails, restoreScheduleState }) {
  const aiContext = db.prepare('SELECT m.direction,m.body,d.name AS attachment_name,d.kind AS attachment_kind FROM messages m LEFT JOIN attachment_details d ON d.id=m.audio_id WHERE m.lead_id=? AND m.account=? ORDER BY m.created_at DESC,m.id DESC');

  return {
    startFlow: (...args) => transaction(() => enqueueFlow(...args)),
    listForJob(job) {
      if (job.automation_kind !== 'graph') return;
      const session = readSession.get(job.lead_id);
      if (session?.job_id !== job.id) return;
      const node = JSON.parse(session.graph).nodes.find(item => item.id === session.node);
      if (node?.format !== 'list') return;
      return { prompt: node.body, rows: node.options.map((option, index) => ({
        title: option.label, rowId: 'inbox:' + job.id + ':' + (index + 1)
      })) };
    },
    aiHistory: (id, account) => aiContext.all(id, account).reverse().map(item => ({
      role: item.direction === 'out' ? 'assistant' : 'user', text: item.body,...(item.attachment_name&&{attachment:{name:item.attachment_name,kind:item.attachment_kind}})
    })),
    skipAi: id => updateSchedule.run('cancelled', id, 'sending'),
    autoConfig,
    retireLegacyAutomation() {
      return transaction(() => {
        const cancelled = db.prepare("UPDATE scheduled_messages SET status='cancelled' WHERE automation_kind IN ('welcome','graph','ai') AND status IN ('pending','waiting')").run().changes;
        db.prepare("UPDATE scheduled_messages SET status='uncertain' WHERE automation_kind IN ('welcome','graph','ai') AND status='sending'").run();
        db.prepare('DELETE FROM auto_sessions').run();
        return { cancelled };
      });
    },
    configs: () => db.prepare('SELECT account, config FROM auto_configs').all().map(row => ({ account: row.account, config: JSON.parse(row.config) })),
    saveAutoConfig(account, config) {
      transaction(() => {
        db.prepare('INSERT INTO auto_configs VALUES (?, ?) ON CONFLICT(account) DO UPDATE SET config=excluded.config').run(account, JSON.stringify(config));
        if (!config.welcomeEnabled) db.prepare("UPDATE scheduled_messages SET status='cancelled' WHERE account=? AND automation_kind='welcome' AND status='pending'").run(account);
        if (!config.ai?.enabled) db.prepare("UPDATE scheduled_messages SET status='cancelled' WHERE account=? AND automation_kind='ai' AND status='pending'").run(account);
        if (!config.graphEnabled) {
          for (const row of db.prepare('SELECT lead_id FROM auto_sessions WHERE account=?').all(account)) cancelAutomation(row.lead_id, false);
        }
      });
    },
    optedOut: id => Boolean(optedOut.get(id)),
    campaigns: account => db.prepare(`
      SELECT c.*, COUNT(s.id) AS total, SUM(s.status='sent') AS sent,
        SUM(s.status IN ('pending','waiting','sending')) AS remaining,
        SUM(s.status='uncertain') AS uncertain
      FROM campaigns c JOIN scheduled_messages s ON c.id=s.campaign_id
      WHERE c.account=? GROUP BY c.id ORDER BY c.id DESC LIMIT 30
    `).all(account),
    startCampaign(account, title, leadIds, steps, interval, duration, now) {
      return transaction(() => {
        const start = new Date(now).toISOString();
        const end = new Date(now + duration * 1000).toISOString();
        const { lastInsertRowid } = db.prepare('INSERT INTO campaigns (account,title,ends_at,next_at,interval_seconds) VALUES (?,?,?,?,?)')
          .run(account,title,end,start,interval);
        leadIds.forEach((id, index) => enqueueFlow(id, account, steps, new Date(now + index * interval * 1000).toISOString(), { campaignId: lastInsertRowid }));
        return lastInsertRowid;
      });
    },
    cancelCampaign(account, id) {
      return db.prepare(`UPDATE scheduled_messages SET status='cancelled' WHERE campaign_id =
        (SELECT id FROM campaigns WHERE id=? AND account=?) AND status IN ('pending','waiting')`).run(id, account);
    },
    schedules: id => findSchedules.all(id).map(withAttachment),
    addSchedule(leadId,dueAt,body,audioId,account,metadata={}) {
      return transaction(()=>withAttachment(db.prepare(`
        INSERT INTO scheduled_messages (lead_id,due_at,body,audio_id,account,channel_id,sender_user_id) VALUES(?,?,?,?,?,?,?)
        RETURNING id,due_at,body,audio_id,status,channel_id,account
      `).get(leadId,dueAt,body,storeAttachment(audioId),account,metadata.channelId??null,metadata.userId??null)));
    },
    cancelSchedule(leadId, identity) {
      return transaction(() => {
        const id = typeof identity === 'string' ? db.prepare('SELECT schedule_id FROM recovered_manual_sends WHERE intent_id=?').get(identity)?.schedule_id : identity;
        if (!id) return { changes: 0 };
        const job = db.prepare('SELECT run_id, status FROM scheduled_messages WHERE id = ? AND lead_id = ?').get(id, leadId);
        if (job?.run_id && ['pending', 'waiting', 'blocked'].includes(job.status)) {
          return db.prepare("UPDATE scheduled_messages SET status = 'cancelled' WHERE run_id = ? AND status IN ('pending', 'waiting', 'blocked')").run(job.run_id);
        }
        const result = db.prepare("UPDATE scheduled_messages SET status = 'cancelled' WHERE id = ? AND lead_id = ? AND status IN ('pending', 'blocked')").run(id, leadId);
        if (result.changes) db.prepare('DELETE FROM auto_sessions WHERE job_id=?').run(id);
        return result;
      });
    },
    nextSchedule(now, account) {
      db.prepare(`UPDATE scheduled_messages SET status='cancelled' WHERE status IN ('pending','waiting')
        AND campaign_id IN (SELECT id FROM campaigns WHERE ends_at < ?)`).run(now);
      return nextSchedule.get(now, now, now, account);
    },
    claimSchedule: id => updateSchedule.run('sending', id, 'pending'),
    blockSchedule(id, reason) {
      return transaction(() => {
        const job = db.prepare("UPDATE scheduled_messages SET status = 'blocked', blocked_reason = ? WHERE id = ? AND status = 'pending' RETURNING run_id").get(reason, id);
        if (job?.run_id) db.prepare("UPDATE scheduled_messages SET status = 'blocked', blocked_reason = ? WHERE run_id = ? AND status = 'waiting'").run(reason, job.run_id);
        return Boolean(job);
      });
    },
    flagUncertain(id) {
      transaction(() => {
        updateSchedule.run('uncertain', id, 'sending');
        db.prepare('DELETE FROM auto_sessions WHERE job_id=?').run(id);
        db.prepare(`UPDATE scheduled_messages SET status='cancelled' WHERE status IN ('pending','waiting')
          AND campaign_id=(SELECT campaign_id FROM scheduled_messages WHERE id=?)`).run(id);
        db.prepare("UPDATE scheduled_messages SET status = 'blocked' WHERE status = 'waiting' AND run_id = (SELECT run_id FROM scheduled_messages WHERE id = ?)").run(id);
      });
    },
    recoverSchedules() {
      transaction(() => db.exec(`
        UPDATE scheduled_messages SET status = 'blocked' WHERE status = 'waiting' AND run_id IN
          (SELECT run_id FROM scheduled_messages WHERE status = 'sending');
        DELETE FROM auto_sessions WHERE job_id IN (SELECT id FROM scheduled_messages WHERE status='sending');
        UPDATE scheduled_messages SET status='cancelled' WHERE status IN ('pending','waiting','blocked')
          AND campaign_id IN (SELECT campaign_id FROM scheduled_messages WHERE status='sending' AND campaign_id IS NOT NULL);
        UPDATE scheduled_messages SET status = 'uncertain' WHERE status = 'sending';
        UPDATE scheduled_messages SET status = 'blocked', blocked_reason = 'actor_missing'
          WHERE status IN ('pending', 'waiting') AND ${manualSchedule} AND NULLIF(sender_user_id, '') IS NULL;
      `));
    },
    finishSchedule(job, externalId, now = Date.now(), actor) {
      transaction(() => {
        const row = db.prepare("SELECT lead_id FROM scheduled_messages WHERE id = ? AND status = 'sending'").get(job.id);
        if (!row) throw new Error('Agendamento sem reserva ativa.');
        recordOutbound(row.lead_id, externalId, job.body, false, job.audio_id, job.account, {
          channelId: job.channel_id, senderKind: actor ? 'human' : job.automation_kind === 'ai' ? 'ai' : 'automation',
          userId: actor?.id, userName: actor?.name || actor?.email
        });
        updateSchedule.run('sent', job.id, 'sending');
        if (job.campaign_id) {
          const { interval_seconds } = db.prepare('SELECT interval_seconds FROM campaigns WHERE id=?').get(job.campaign_id);
          db.prepare('UPDATE campaigns SET next_at=? WHERE id=?')
            .run(new Date(now + interval_seconds * 1000).toISOString(), job.campaign_id);
        }
        const session = readSession.get(row.lead_id);
        if (session?.job_id === job.id) {
          const graph = JSON.parse(session.graph);
          const node = graph.nodes.find(item => item.id === session.node);
          if (node.options.length) db.prepare('UPDATE auto_sessions SET job_id=NULL WHERE lead_id=?').run(row.lead_id);
          else enterNode(row.lead_id, session.account, graph, node.next);
        }
        if (job.run_id) {
          const next = db.prepare("SELECT id, delay_seconds FROM scheduled_messages WHERE run_id = ? AND step_no = ? AND status = 'waiting'")
            .get(job.run_id, job.step_no + 1);
          if (next) db.prepare("UPDATE scheduled_messages SET status = 'pending', due_at = ? WHERE id = ?")
            .run(new Date(now + next.delay_seconds * 1000).toISOString(), next.id);
        }
      });
    },
    recordOutbound: (leadId, reference, body, usedDraft, audioId, account, metadata) =>
      transaction(() => recordOutbound(leadId, reference, body, usedDraft, audioId, account, metadata)),
    restoreConfirmedOutbound(messageId, leadId, reference, body, account, metadata, media, schedule) {
      if (!Number.isSafeInteger(messageId) || messageId < 1) throw new TypeError('Informe o ID original da mensagem confirmada.');
      return transaction(() => {
        if (media) {
          db.prepare('INSERT INTO audio_clips(id,bytes) VALUES (?,?)').run(media.id, media.bytes);
          addDetails.run(media.id, media.kind, media.name, media.mime);
        }
        recordOutbound(leadId, reference, body, false, media?.id, account, metadata, messageId);
        if (schedule?.pending) restoreScheduleState(schedule, media?.id);
      });
    },
    restoreScheduleState: (schedule, attachment) => transaction(() => restoreScheduleState(schedule, attachment)),
  };
}
