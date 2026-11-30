import test from 'node:test';
import assert from 'node:assert/strict';
import { hideReferences, stripReferenceTags } from './references.js';
import { markdownToBlocks } from '../fileagent/documents.js';
import { answerBlocks } from './agent.js';
import { blocksToText } from './generation.js';

test('reference tags are removed without touching links, placeholders or code', () => {
  assert.equal(
    stripReferenceTags('Revenue grew 12% [p.3]. Terms apply [§ Payment terms, fees] and [para 4-6].'),
    'Revenue grew 12%. Terms apply and.',
  );
  assert.equal(stripReferenceTags('See [Source 1, 2] and [sheet Sales].'), 'See and.');
  assert.equal(
    stripReferenceTags('Dear [Name], see [the guide](https://x.y)'),
    'Dear [Name], see [the guide](https://x.y)',
  );
  assert.equal(stripReferenceTags('```js\nconst a = b[p.1];\n```'), '```js\nconst a = b[p.1];\n```');
});

test('hideReferences drops italic Source lines', () => {
  const text = 'Total is **42**.\n\n_Source: sales.xlsx › sheet "Q1"_\n';
  assert.equal(hideReferences(text), 'Total is **42**.');
});

test('markdown keeps its structure in generated files', () => {
  const blocks = markdownToBlocks(
    '## Benefits\nThe main benefits are:\n- Fast [p.2]\n- Cheap\n\n### Steps\n1. Install\n2. Run\n**Notes**\nPlain text here.\n| A | B |\n|---|---|\n| 1 | 2 |',
  );
  assert.deepEqual(
    blocks.map((b) => b.type),
    ['heading', 'paragraph', 'bullets', 'heading', 'numbered', 'heading', 'paragraph', 'table'],
  );
  assert.deepEqual(blocks[2].items, ['Fast', 'Cheap']);
  assert.deepEqual(blocks[4].items, ['Install', 'Run']);
  assert.deepEqual(blocks[7].rows, [['1', '2']]);
});

test('exported chat answers keep headings, lists, tables and drop references', () => {
  const { blocks, tables } = answerBlocks(
    '# Report\nIntro line [p.1]\n- **Point** one\n- two\n\n| X | Y |\n| --- | --- |\n| a | b |\n\n_Source: report.pdf_',
  );
  assert.deepEqual(
    blocks.map((b) => b.type),
    ['heading', 'paragraph', 'bullets', 'table'],
  );
  assert.equal(blocks[1].text, 'Intro line');
  assert.equal(blocks[2].items[0], '**Point** one');
  assert.equal(tables.length, 1);
  assert.ok(!blocksToText({ title: 'R', blocks }).includes('**'));
});
