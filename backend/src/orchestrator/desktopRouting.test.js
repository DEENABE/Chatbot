import test from 'node:test';
import assert from 'node:assert/strict';
import { computerTask, namesAFile } from './ComputerTaskPolicy.js';
import { browserTask } from './BrowserTask.js';
import { explorerTask } from './ExplorerTask.js';
import { routeTask } from './TaskRouter.js';
import { createOrchestratorPlan } from './OrchestratorPlanner.js';
import { validateCapability } from './CapabilityContracts.js';

test('"open X and go to Y" is a browser task only for a browser or a website', () => {
  assert.equal(browserTask('open chrome and go to github.com').action, 'navigate');
  assert.equal(browserTask('open edge and go to my bank').action, 'navigate');
  assert.equal(browserTask('open notepad and go to github.com').action, 'navigate', 'a site is still a site');
  assert.equal(browserTask('open file explorer and go to downloads'), null);
  assert.equal(browserTask('open vlc and search for jazz'), null);
  assert.equal(browserTask('open firefox and search for jazz').action, 'search');
});

test('a folder named after another application stays that application\u2019s goal', () => {
  assert.equal(explorerTask('open vlc player then play movie1 that location on downloads'), null);
  assert.equal(explorerTask('open notepad and save it in documents'), null);
  assert.ok(explorerTask('open file explorer and go to downloads'));
  assert.ok(explorerTask('open downloads folder'));
  assert.ok(explorerTask('open the downloads folder and list the files'));
  const vlc = computerTask('open vlc player then play movie1 that location on downloads');
  assert.deepEqual(
    [vlc.compound?.app, vlc.compound?.play],
    ['vlc player', true],
    'a named file is opened in the named app (native file argument)',
  );
  assert.ok(computerTask('open file explorer and go to downloads').explorer);
});

test('the orchestrator routes and plans File Explorer tasks with the shared explorer runner', async () => {
  const task = 'open file explorer and go to downloads and list the files';
  const route = await routeTask(task);
  assert.deepEqual([route.mode, route.taskType, route.via], ['agentic', 'file_explorer', 'keyword']);
  const plan = await createOrchestratorPlan({ task, taskType: route.taskType });
  assert.equal(plan.steps.length, 1);
  assert.equal(plan.steps[0].tool, 'explorer');
  assert.equal(validateCapability(plan.steps[0].tool, plan.steps[0].action, plan.steps[0].params), null);
  assert.match(validateCapability('explorer', 'deleteEverything', {}), /not allowed/);
  assert.match(validateCapability('explorer', 'approveRoot', { path: 'C:\\x', hours: 999 }), /Invalid/);
});

test('"play X" opens a named file in the app; vague goals stay inside the app', () => {
  const route = (m) => {
    const c = computerTask(m);
    return c?.compound?.play ? `file:${c.compound.app}|${c.compound.query}` : c?.explorer ? 'explorer' : 'ui';
  };
  assert.equal(route('open vlc then play movies location downlods jailer 2'), 'file:vlc|movies location downlods jailer 2');
  assert.equal(
    route('open vlc player play this movie Downloads this location jailer 2 is there that movie play'),
    'file:vlc player|this movie Downloads this location jailer 2 is there that movie play',
  );
  assert.equal(
    route('open vlc and play C:\\Windows\\Media\\Alarm01.wav'),
    'file:vlc|C:\\Windows\\Media\\Alarm01.wav',
  );
  assert.equal(
    route('open vlc player downlods location movie1 play that video'),
    'file:vlc player|downlods location movie1 that video',
    'file described before "play"',
  );
  assert.equal(route('open vlc player downloads movie1 play'), 'file:vlc player|downloads movie1');
  assert.equal(route('open vlc play jailer 2 movie location D:\\'), 'file:vlc|jailer 2 movie location D:\\');
  assert.equal(route('play jailer 2 in vlc'), 'file:vlc|jailer 2', 'a media player plays files');
  assert.equal(route('play jailer 2 in D drive'), 'file:default|jailer 2 D drive', 'a location is not an app');
  assert.equal(route('open teams and play the recording'), 'ui');
  assert.equal(route('launch VLC play the movie'), 'ui', 'no file named');
  assert.equal(route('open spotify and play some jazz'), 'ui', 'streaming goal, not a file');
  assert.equal(route('open downloads folder'), 'explorer');
  assert.equal(namesAFile('this movie Downloads this location jailer 2 is there'), true);
  assert.equal(namesAFile('the movie'), false);
});
