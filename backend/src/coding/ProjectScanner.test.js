import test from 'node:test';
import assert from 'node:assert/strict';
import { describeScan, scanProject, summarizeProject } from './ProjectScanner.js';
import { classifyCodingTask } from './TaskClassifier.js';

const f = (path) => ({ path, type: 'file' });

test('React + Electron + Express + TypeScript project is recognised and its checks found', () => {
  const scan = summarizeProject(
    [
      f('package.json'),
      f('tsconfig.json'),
      f('src/App.tsx'),
      f('src/main.ts'),
      f('server/index.js'),
      f('src/App.test.tsx'),
      f('node_modules/react/index.js'),
      { path: 'src', type: 'directory' },
    ],
    {
      'package.json': {
        name: 'demo',
        scripts: { test: 'vitest run', build: 'vite build', lint: 'eslint .' },
        dependencies: { react: '^18', express: '^4', mongoose: '^8' },
        devDependencies: { electron: '^30', vite: '^5', typescript: '^5', vitest: '^1' },
      },
    },
  );
  assert.equal(scan.fileCount, 6);
  for (const name of ['React', 'Electron', 'Express', 'Vite', 'TypeScript', 'MongoDB', 'Vitest'])
    assert.ok(scan.frameworks.includes(name), name);
  assert.deepEqual(scan.commands.test, ['npm test']);
  assert.deepEqual(scan.commands.build, ['npm run build']);
  assert.deepEqual(scan.commands.typecheck, ['npx tsc --noEmit']);
  assert.equal(scan.testFileCount, 1);
  assert.equal(scan.languages[0].name, 'TypeScript');
  assert.match(describeScan(scan), /stack: .*React/);
});

test('Python, ASP.NET, Java and SQL projects get language-specific commands', () => {
  const py = summarizeProject([f('app.py'), f('tests/test_app.py'), f('requirements.txt')], {
    'requirements.txt': 'fastapi\npytest\npymongo\n',
  });
  assert.ok(py.frameworks.includes('FastAPI') && py.frameworks.includes('MongoDB'));
  assert.deepEqual(py.commands.test, ['python -m pytest']);
  const net = summarizeProject([f('Api/Api.csproj'), f('Api/Program.cs')], {
    'Api/Api.csproj':
      '<Project Sdk="Microsoft.NET.Sdk.Web"><PackageReference Include="xunit"/></Project>',
  });
  assert.ok(net.frameworks.includes('ASP.NET Core'));
  assert.deepEqual(net.commands.test, ['dotnet test --no-restore']);
  const java = summarizeProject([f('pom.xml'), f('src/main/java/App.java')], {
    'pom.xml': '<artifactId>spring-boot-starter-web</artifactId>',
  });
  assert.ok(java.frameworks.includes('Spring Boot'));
  assert.deepEqual(java.commands.test, ['mvn test']);
  const sql = summarizeProject([f('schema.sql'), f('queries/report.sql')]);
  assert.ok(sql.frameworks.includes('SQL scripts'));
});

test('scanProject reads manifests through the workspace service and survives failures', async () => {
  const reads = [];
  const files = {
    list: async () => ({ entries: [f('package.json'), f('index.js')] }),
    read: async ({ path }) => {
      reads.push(path);
      return { content: JSON.stringify({ scripts: { test: 'node --test' } }) };
    },
  };
  const scan = await scanProject(files);
  assert.deepEqual(reads, ['package.json']);
  assert.deepEqual(scan.commands.test, ['npm test']);
  const broken = await scanProject({
    list: async () => {
      throw Object.assign(new Error('nope'), { code: 'WORKSPACE_PATH_DENIED' });
    },
  });
  assert.equal(broken.empty, true);
  assert.equal(broken.error, 'WORKSPACE_PATH_DENIED');
});

test('task classifier separates new projects, bug fixes, refactors, tests and APIs', () => {
  const existing = summarizeProject([f('package.json'), f('src/a.js')], {
    'package.json': { scripts: { test: 'jest', build: 'tsc' }, devDependencies: { jest: '1' } },
  });
  assert.equal(classifyCodingTask('Create a todo app with React', null).taskType, 'new_project');
  assert.equal(classifyCodingTask('Create a todo app with React', null).scope, 'new_project');
  const bug = classifyCodingTask('Fix the login crash when password is empty', existing);
  assert.equal(bug.taskType, 'bugfix');
  assert.deepEqual(bug.checks, ['tests', 'build']);
  assert.equal(classifyCodingTask('Refactor the user service', existing).taskType, 'refactor');
  assert.equal(classifyCodingTask('Write unit tests for utils', existing).taskType, 'tests');
  assert.equal(classifyCodingTask('Add a REST endpoint for orders', existing).taskType, 'api');
  const noRun = classifyCodingTask('Add a footer. Do not run tests.', existing);
  assert.deepEqual(noRun.checks, []);
  assert.ok(
    classifyCodingTask('Add a mongoose model for orders', existing).stacks.includes('MongoDB'),
  );
  assert.ok(classifyCodingTask('Build an ASP.NET API', null).stacks.includes('ASP.NET'));
});
