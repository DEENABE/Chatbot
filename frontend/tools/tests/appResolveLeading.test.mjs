import test from 'node:test';
import assert from 'node:assert/strict';
import { AppService } from '../services/AppService.js';

// Registry entries shaped like real discovered rows (see AppRegistryService); no PowerShell or disk access.
const entry = (id, name, exe, aliases) => ({
  id,
  name,
  displayName: name,
  normalizedName: name.toLowerCase(),
  executablePath: `C:\\Program Files\\${name}\\${exe}`,
  executable: exe,
  launchTarget: `C:\\Program Files\\${name}\\${exe}`,
  source: 'app_paths',
  launchType: 'executable',
  launchArgs: [],
  available: true,
  aliases,
});
function service(apps, errors = []) {
  const registry = {
    directory: null,
    apps,
    aliases: {},
    errors,
    scannedAt: 1,
    ensureTrusted: async () => {},
    refresh: async () => ({ count: apps.length }),
  };
  return new AppService({ request: async () => true }, { registry, permissions: { levelFor: () => 'modify' } });
}
const apps = [
  entry('notepad', 'Notepad', 'notepad.exe', ['notepad']),
  entry('vlc', 'VLC media player', 'vlc.exe', ['vlc media player', 'vlc', 'vlc player']),
  entry('word', 'Word', 'winword.exe', ['word', 'microsoft word']),
];

test('an app name run straight into an instruction resolves by its leading words', async () => {
  const app = service(apps);
  const r = await app.resolve('notepad pasted 1,000 for 500+500 this');
  assert.equal(r.success, true);
  assert.equal(r.app.id, 'notepad');
  assert.equal(r.matchedQuery, 'notepad');
  assert.equal(r.ignoredWords, 'pasted 1,000 for 500+500 this');
  const v = await app.resolve('vlc player play the movie');
  assert.equal(v.app.id, 'vlc');
  assert.equal(v.matchedQuery, 'vlc player', 'longest leading match wins');
});

test('leading words never turn a longer name into a different app', async () => {
  const app = service(apps);
  const r = await app.resolve('word count tool');
  assert.equal(r.success, false, '"count tool" is more name, not an instruction');
  assert.notEqual(r.app?.id, 'word');
  assert.equal((await app.resolve('notepad')).matchedQuery, undefined, 'exact names are unchanged');
});

test('a failed discovery scan is reported as such, never as "not installed"', async () => {
  const app = service([], ['discovery_script_failed']);
  const r = await app.resolve('notepad pasted text');
  assert.equal(r.success, false);
  assert.equal(r.status, 'REGISTRY_REFRESH_FAILED');
  assert.notEqual(r.suggestion?.type, 'INSTALL_REQUIRED');
});
