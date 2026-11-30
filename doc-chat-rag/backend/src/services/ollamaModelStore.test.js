import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  countModelManifests,
  emptyModelListHint,
  ollamaModelFolders,
  savedOllamaModelsSetting,
} from './ollamaModelStore.js';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ollama-store-'));
const addModel = (folder, name, tag) => {
  const dir = path.join(folder, 'manifests', 'registry.ollama.ai', 'library', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, tag), '{}');
};
const regOutput = (value) => ({
  stdout: `\r\nHKEY_CURRENT_USER\\Environment\r\n    OLLAMA_MODELS    REG_SZ    ${value}\r\n`,
});

test('the saved OLLAMA_MODELS setting is read from the Windows environment', () => {
  const calls = [];
  const folders = savedOllamaModelsSetting({
    platform: 'win32',
    run: (cmd, args) => (
      calls.push([cmd, ...args]),
      args[1].startsWith('HKCU') ? regOutput('D:\\.ollama\\models') : { stdout: '' }
    ),
  });
  assert.deepEqual(folders, ['D:\\.ollama\\models']);
  assert.equal(calls[0][0], 'reg');
  assert.deepEqual(savedOllamaModelsSetting({ platform: 'linux' }), []);
});

test('manifests are counted per model tag; a folder without them counts zero', () => {
  const folder = temp();
  try {
    assert.equal(countModelManifests(folder), 0);
    addModel(folder, 'qwen3', '8b');
    addModel(folder, 'nomic-embed-text', 'latest');
    assert.equal(countModelManifests(folder), 2);
    assert.equal(countModelManifests(path.join(folder, 'missing')), 0);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('an empty model list is explained when the configured folder has models', () => {
  const home = temp();
  const moved = temp();
  const saved = process.env.OLLAMA_MODELS;
  delete process.env.OLLAMA_MODELS;
  try {
    addModel(moved, 'qwen3', '8b');
    const options = { home, platform: 'win32', run: () => regOutput(moved), refresh: true };
    assert.deepEqual(ollamaModelFolders(options), [
      path.resolve(moved),
      path.join(home, '.ollama', 'models'),
    ]);
    const hint = emptyModelListHint(options);
    assert.match(hint, /lists no models/);
    assert.ok(hint.includes(path.resolve(moved)));
    assert.match(hint, /contains 1\b/);
    assert.match(hint, /start it again/);
    // No models anywhere: nothing to explain.
    assert.equal(
      emptyModelListHint({ home, platform: 'win32', run: () => ({ stdout: '' }), refresh: true }),
      '',
    );
  } finally {
    if (saved === undefined) delete process.env.OLLAMA_MODELS;
    else process.env.OLLAMA_MODELS = saved;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(moved, { recursive: true, force: true });
  }
});
