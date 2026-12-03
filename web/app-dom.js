import { byId } from './app-support.js';

// Elementos fixos da tela principal e coleções compartilhadas.
export const demo = byId('demo');
export const conversation = byId('conversation');
export const channel = byId('channel');
export const reply = byId('reply');
export const stage = byId('lead-stage');
export const sendCommands = new Map();
export const pipelineEditor = byId('pipeline-editor');
export const quickDialog = byId('quick-dialog');
export const flowDialog = byId('flow-dialog');
export const scheduleDialog = byId('schedule-dialog');
export const saveDraftDialog = byId('save-draft-dialog');
export const oppositionDialog = byId('contact-opposition-dialog');
export const draftPreviewUrls = [];
