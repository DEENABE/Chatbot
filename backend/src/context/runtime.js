/**
 * Process-wide Context Orchestrator bound to the app database, the per-user upload store (for explicit references
 * to files uploaded in other chats) and a model cache under APP_DATA (classifier trained once per registry digest).
 */
import path from 'node:path';
import { db } from '../services/db.js';
import { config } from '../config.js';
import { otherConversationUploads } from '../services/documentsStore.js';
import { createContextOrchestrator } from './index.js';

export const contextOrchestrator = createContextOrchestrator({
  db,
  cacheDir: path.join(config.appDataPath, 'storage', 'context-orchestrator'),
  uploads: (userId, conversationId) => otherConversationUploads(userId, conversationId),
});

// Train (first run, ~2-4 s) or load (later runs, from the cache above) the classifier right after start-up, so the
// first chat message does not wait for it. Skipped when the orchestrator is switched off.
if (process.env.CONTEXT_ORCHESTRATOR !== 'off') contextOrchestrator.warmup();
