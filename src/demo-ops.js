import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { writePrivateRestoredSuppression } from './db/inbox/restore-suppressions.js';
import { readPrivateValidationSettings } from './db/core/private-validation-settings.js';
import { readVpsValidationSeed } from './db/core/validation-provision.js';
import { importDemoLegacySchedules } from './db/demo/legacy-schedules.js';
import { createPrivateBootstrapDelivery } from './auth/bootstrap.js';

// Argumentos das operações de demonstração. Falha na partida quando a combinação é inválida,
// mesmo fora do modo de demonstração.
export function parseDemoArguments(argv = process.argv) {
  const revertDemo = argv.includes('--revert-demo-postgres');
  const importDemoIdentity = argv.includes('--import-demo-auth-identity');
  const importDemoSchedules = argv.includes('--import-demo-schedules');
  const importDemoAuthority = argv.includes('--import-demo-inbox-authority');
  const indexDemoMedia = argv.includes('--index-demo-inbox-media');
  const prepareDemoRecovery = argv.includes('--prepare-demo-auth-recovery');
  const prepareRestoredAuth = argv.includes('--prepare-restored-auth');
  const suppressionRequestPrefix = '--capture-restore-suppression=';
  const suppressionProofPrefix = '--restore-suppression-file=';
  const suppressionRequests = argv.slice(2).filter(argument=>argument.startsWith(suppressionRequestPrefix));
  const suppressionProofs = argv.slice(2).filter(argument=>argument.startsWith(suppressionProofPrefix));
  const captureRestoredSuppression = suppressionRequests.length>0;
  if (suppressionRequests.length>1 || suppressionProofs.length>1 || (suppressionProofs.length && !prepareRestoredAuth)
    || argv.includes('--capture-restore-suppression') || argv.includes('--restore-suppression-file')) {
    throw new Error('Confira os argumentos da supressão na cópia.');
  }
  const importDemoCampaigns = argv.includes('--import-demo-campaigns');
  const verifyDemoCampaigns = argv.includes('--verify-demo-campaign-archive');
  const prepareCampaignAudiences = argv.includes('--materialize-campaign-audiences');
  if (prepareCampaignAudiences && !verifyDemoCampaigns) throw campaignArchiveManifestError();
  const provisionVpsValidation = argv.includes('--provision-vps-validation');
  const demoOperations = [revertDemo, importDemoIdentity, importDemoSchedules, importDemoAuthority, indexDemoMedia, prepareDemoRecovery,
    prepareRestoredAuth, captureRestoredSuppression, importDemoCampaigns, verifyDemoCampaigns, provisionVpsValidation].filter(Boolean).length;
  return { revertDemo, importDemoIdentity, importDemoSchedules, importDemoAuthority, indexDemoMedia, prepareDemoRecovery, prepareRestoredAuth, suppressionRequestPrefix, suppressionProofPrefix, suppressionRequests, suppressionProofs, captureRestoredSuppression, importDemoCampaigns, verifyDemoCampaigns, prepareCampaignAudiences, provisionVpsValidation, demoOperations };
}

// Executa a única operação pedida, imprime o relatório JSON e encerra o processo.
export async function runDemoOperation(args, { demoWriter, directory, vpsValidation, releaseRuntimeWriter, argv = process.argv }) {
  const { revertDemo, importDemoIdentity, importDemoSchedules, importDemoAuthority, indexDemoMedia, prepareDemoRecovery, prepareRestoredAuth, suppressionRequestPrefix, suppressionProofPrefix, suppressionRequests, suppressionProofs, captureRestoredSuppression, importDemoCampaigns, verifyDemoCampaigns, prepareCampaignAudiences, provisionVpsValidation, demoOperations } = args;
  if (!demoWriter || demoOperations !== 1) throw new Error('Informe uma operação em modo de demonstração.');
  const opened = new Map();
  try {
    const archiveOperation = importDemoCampaigns || verifyDemoCampaigns;
    const identity = importDemoIdentity || prepareRestoredAuth || captureRestoredSuppression || archiveOperation || provisionVpsValidation ? null : await demoWriter.openAuth();
    const workspaces = identity?.allWorkspaces().map(({ id }) => ({ id, directory: identity.workspaceDirectory(id) }));
    const runtimeFor = workspaceId => {
      if (!opened.has(workspaceId)) opened.set(workspaceId, demoWriter.attach({ workspaceId, auth: identity }));
      return opened.get(workspaceId);
    };
    let report;
    if (provisionVpsValidation) {
      if (vpsValidation !== '1') throw Object.assign(new Error('O primeiro acesso exige o perfil sintético da VPS.'), { code: 'VPS_VALIDATION_REQUIRED' });
      const paths = argv.slice(2).filter(argument => argument.startsWith('--owner-seed='));
      const seed = await readVpsValidationSeed(paths.length === 1 ? paths[0].slice('--owner-seed='.length) : undefined);
      report = await demoWriter.provisionVpsValidation(seed);
    } else if (captureRestoredSuppression) {
      const input=await readPrivateValidationSettings(suppressionRequests[0].slice(suppressionRequestPrefix.length));
      if(!input || Object.keys(input).sort().join()!=='contactId,outputFile,workspaceId') throw new Error('Confira o pedido de supressão.');
      const proof=await demoWriter.captureRestoredSuppression(input.workspaceId,input.contactId);
      await writePrivateRestoredSuppression(input.outputFile,proof);
      report={ suppressionCaptured:true };
    } else if (prepareRestoredAuth) {
      const suppressionProof=suppressionProofs.length ? await readPrivateValidationSettings(suppressionProofs[0].slice(suppressionProofPrefix.length)) : undefined;
      report = await demoWriter.prepareRestoredAuth({suppressionProof});
      createPrivateBootstrapDelivery(directory).clear();
    } else if (prepareDemoRecovery) {
      if (!identity.prepareRecovery) throw new Error('A recuperação PostgreSQL exige WebAuthn ativo.');
      const delivery = createPrivateBootstrapDelivery(directory);
      delivery.write(await identity.prepareRecovery());
      report = { recoveryPrepared: true };
    }
    else if (importDemoIdentity) report = await demoWriter.importAuthIdentity();
    else if (revertDemo) {
      const identityReturn = await demoWriter.planReturnIdentity();
      report = await demoWriter.restoreHistory(workspaces);
      await demoWriter.resetSessions();
      const restoredMemberships = demoWriter.applyReturnIdentity(identityReturn);
      if (restoredMemberships) report.restoredMemberships = restoredMemberships;
    }
    else if (importDemoSchedules) {
      for (const { id, directory: workspaceDirectory } of workspaces) {
        await demoWriter.importInboxScheduleHistory(id, workspaceDirectory);
      }
      report = await importDemoLegacySchedules(workspaces, runtimeFor);
    }
    else if (importDemoCampaigns) {
      const actual = new Set((await demoWriter.campaignArchiveWorkspaces()).map(item => item.id));
      const manifest = await readCampaignArchiveFile('--campaign-source-manifest=', argv);
      if (manifest.formatVersion !== 1 || !Array.isArray(manifest.workspaces) || !manifest.workspaces.length
        || manifest.workspaces.some(item => !actual.has(item?.id) || !Array.isArray(item.databases))
        || new Set(manifest.workspaces.map(item => item.id)).size !== manifest.workspaces.length) throw campaignArchiveManifestError();
      report = { workspaces: manifest.workspaces.length, campaigns: 0, steps: 0, replayedWorkspaces: 0, proof: [] };
      for (const { id, databases, provisioned } of manifest.workspaces) {
        const file = id === 'default' ? 'inbox.sqlite' : 'workspaces/' + id + '/inbox.sqlite';
        const accepted = databases.find(source => source.file === file);
        const counts = await demoWriter.importCampaignArchive(id, accepted, provisioned === false);
        report.campaigns += counts.campaigns;
        report.steps += counts.steps;
        report.replayedWorkspaces += Number(counts.replayed);
        if (counts.manifest) report.proof.push({ id, records: counts.records, manifest: counts.manifest });
      }
    }
    else if (verifyDemoCampaigns) {
      const archiveWorkspaces = await demoWriter.campaignArchiveWorkspaces();
      const proofFile = await readCampaignArchiveFile('--campaign-archive-proof=', argv);
      report = { workspaces: archiveWorkspaces.length, verified: 0, proof: [] };
      for (const { id } of archiveWorkspaces) {
        const proof = await demoWriter.verifyCampaignArchive(id);
        report.verified += proof.records;
        if (proof.manifest) report.proof.push({ id, ...proof });
      }
      const ordered = proof => [...proof].sort((left, right) => left.id.localeCompare(right.id));
      if (!Array.isArray(proofFile.proof) || proofFile.proof.some(item => typeof item?.id !== 'string')
        || !isDeepStrictEqual(ordered(proofFile.proof), ordered(report.proof))) {
        throw campaignArchiveManifestError();
      }
      if (prepareCampaignAudiences) {
        for (const witness of report.proof) await demoWriter.verifyCampaignArchive(witness.id, witness);
      }
    }
    else if (indexDemoMedia) {
      report = { workspaces: workspaces.length, indexed: 0, replayed: 0, unindexed: 0 };
      for (const { id, directory: workspaceDirectory } of workspaces) {
        const counts = await demoWriter.indexInboxMedia(id, workspaceDirectory);
        report.indexed += counts.indexed;
        report.replayed += counts.replayed;
        report.unindexed += counts.unindexed;
      }
    } else {
      report = { workspaces: workspaces.length, imported: 0, replayed: 0 };
      for (const { id, directory: workspaceDirectory } of workspaces) {
        const counts = await demoWriter.importLeadAuthority(id, workspaceDirectory);
        report.imported += counts.imported;
        report.replayed += counts.replayed;
      }
    }
    console.log(JSON.stringify(report));
  } catch(error) {
    console.error(error.code || (prepareRestoredAuth ? 'RESTORE_AUTH_PREPARATION_FAILED'
      : prepareDemoRecovery ? 'DEMO_AUTH_RECOVERY_FAILED' : revertDemo ? 'DEMO_ROLLBACK_FAILED' : 'DEMO_IMPORT_FAILED'));
    process.exitCode=1;
  } finally {
    await demoWriter.close();
    releaseRuntimeWriter();
  }
  process.exit(process.exitCode ?? 0);
}

function campaignArchiveManifestError() {
  return Object.assign(new Error('A evidência do arquivo de campanha não confere.'), { code: 'CAMPAIGN_ARCHIVE_EVIDENCE_MISMATCH' });
}

async function readCampaignArchiveFile(prefix, argv) {
  const options = argv.slice(2).filter(argument => argument.startsWith(prefix));
  if (options.length !== 1 || !options[0].slice(prefix.length)) throw campaignArchiveManifestError();
  let value;
  try { value = JSON.parse(await readFile(resolve(options[0].slice(prefix.length)), 'utf8')); }
  catch { throw campaignArchiveManifestError(); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw campaignArchiveManifestError();
  return value;
}
