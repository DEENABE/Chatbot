import fs from 'node:fs';
import path from 'node:path';
import { serializeBlackboard, restoreBlackboard } from './Blackboard.js';

/**
 * Durable blackboard checkpoints. Same discipline as CheckpointStore.js: atomic replace,
 * fsync before rename, owner check on load, 0600 files. One file per task.
 */
export function createBlackboardStore(directory) {
  if (!directory) throw new Error('Blackboard store directory is required');
  const fileFor = (taskId) => {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(String(taskId)))
      throw new Error('Invalid blackboard task id');
    return path.join(directory, `${taskId}.json`);
  };
  const save = (board) => {
    const target = fileFor(board.taskId);
    fs.mkdirSync(directory, { recursive: true });
    const temporary = `${target}.tmp`;
    const fd = fs.openSync(temporary, 'w', 0o600);
    try {
      fs.writeFileSync(fd, serializeBlackboard(board));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, target);
  };
  const load = (taskId, ownerId) => {
    let raw;
    try {
      raw = fs.readFileSync(fileFor(taskId), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT')
        throw Object.assign(new Error('Blackboard not found.'), { status: 404 });
      throw error;
    }
    const board = restoreBlackboard(raw);
    // Same 404 for "missing" and "someone else's" so task ids cannot be probed.
    if (ownerId === undefined || ownerId === null || board.ownerId !== String(ownerId))
      throw Object.assign(new Error('Blackboard not found.'), { status: 404 });
    return board;
  };
  const remove = (taskId, ownerId) => {
    load(taskId, ownerId);
    fs.rmSync(fileFor(taskId), { force: true });
  };
  /** Owner of an existing board, or null if there is none. For overwrite guards only; never returned to clients. */
  const ownerOf = (taskId) => {
    try {
      return restoreBlackboard(fs.readFileSync(fileFor(taskId), 'utf8')).ownerId;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  };
  return { save, load, remove, ownerOf };
}
