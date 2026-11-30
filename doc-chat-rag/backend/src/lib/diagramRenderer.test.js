import test from 'node:test';
import assert from 'node:assert/strict';
import {
  diagramToSvg,
  diagramToPlainText,
  ensureDiagramBlock,
  parseMermaidToDiagram,
} from './diagramRenderer.js';
import { parseRichBlocks } from './documentFormatter.js';
import { blocksToHtml, blocksToText, renderDocument } from '../docintel/generation.js';
import { validateSpec } from '../docintel/explainer.js';
import JSZip from 'jszip';

test('diagramToSvg renders crisp offline SVG for timeline, flow, architecture, and cycle diagrams', () => {
  const nodes = [
    { id: 'n1', badge: '1950s', label: 'Symbolic AI', sublabel: 'Rule-based logic' },
    { id: 'n2', badge: '1980s', label: 'Expert Systems', sublabel: 'Knowledge bases' },
    { id: 'n3', badge: '2012', label: 'Deep Learning', sublabel: 'Neural networks' },
    { id: 'n4', badge: '2020s', label: 'Generative LLMs', sublabel: 'Transformers & agents' },
  ];

  for (const kind of ['timeline', 'flow', 'architecture', 'cycle']) {
    const svg = diagramToSvg({ kind, title: `AI Evolution (${kind})`, nodes });
    assert.ok(svg && svg.startsWith('<svg') && svg.endsWith('</svg>'));
    assert.ok(svg.includes('Symbolic AI'));
    assert.ok(svg.includes('Generative LLMs'));
  }
});

test('parseMermaidToDiagram and parseRichBlocks convert mermaid fences into diagram blocks', () => {
  const md = [
    '# AI Evaluation Pipeline',
    '',
    '```mermaid',
    'flowchart LR',
    '  A[Dataset] --> B[Model Inference]',
    '  B --> C[Metric Scoring]',
    '  C --> D[Error Analysis]',
    '```',
  ].join('\n');

  const blocks = parseRichBlocks(md);
  const diagram = blocks.find((b) => b.type === 'diagram');
  assert.ok(diagram, 'mermaid block should be parsed as a diagram block');
  assert.equal(diagram.nodes.length, 4);
  assert.equal(diagram.nodes[0].label, 'Dataset');
  assert.equal(diagram.nodes[3].label, 'Error Analysis');

  const timeline = parseMermaidToDiagram(
    'timeline\n  title AI History\n  1956 : Dartmouth\n  2017 : Transformers\n  2023 : Multimodal AI',
  );
  assert.equal(timeline.kind, 'timeline');
  assert.equal(timeline.nodes.length, 3);
  assert.equal(timeline.nodes[1].badge, '2017');
});

test('validateSpec and ensureDiagramBlock include visual diagram automatically for AI evolution / evaluation docs', async () => {
  const raw = {
    title: 'AI Evolution & Evaluation',
    blocks: [
      { type: 'paragraph', text: 'Artificial intelligence has evolved rapidly across major eras.' },
      { type: 'heading', level: 1, text: '1950s Symbolic AI' },
      { type: 'paragraph', text: 'Early pioneers built rule-based reasoning programs.' },
      { type: 'heading', level: 1, text: '1990s Machine Learning' },
      { type: 'paragraph', text: 'Statistical algorithms learned patterns directly from data.' },
      { type: 'heading', level: 1, text: '2012 Deep Learning' },
      { type: 'paragraph', text: 'Multi-layer neural networks transformed vision and speech.' },
      { type: 'heading', level: 1, text: '2020s Generative AI' },
      { type: 'paragraph', text: 'Large language models unlocked general reasoning and automation.' },
    ],
  };

  const spec = validateSpec(raw, false, 'Generate a PDF about AI evolution with diagram');
  assert.ok(spec);
  const diagram = spec.blocks.find((b) => b.type === 'diagram');
  assert.ok(diagram, 'diagram block should be included automatically');
  assert.equal(diagram.kind, 'timeline');
  assert.equal(diagram.nodes.length, 4);

  // HTML (used to print PDF) embeds the vector SVG diagram
  const html = blocksToHtml({ title: spec.title, blocks: spec.blocks });
  assert.ok(html.includes('<figure class="diagram-figure"><svg'));
  assert.ok(html.includes('Symbolic AI'));

  // DOCX includes styled visual diagram table in word/document.xml
  const docxRes = await renderDocument('docx', { title: spec.title, blocks: spec.blocks });
  const zip = await JSZip.loadAsync(docxRes.buffer);
  const docXml = await zip.file('word/document.xml').async('string');
  assert.ok(docXml.includes('TIMELINE DIAGRAM'));
  assert.ok(docXml.includes('Symbolic AI'));

  // Plain text / Markdown also includes diagram summary
  const text = blocksToText({ title: spec.title, blocks: spec.blocks });
  assert.ok(text.includes('→'));
  assert.ok(diagramToPlainText(diagram).includes('1950s'));

  // Idempotent when a diagram already exists
  const second = ensureDiagramBlock(spec.title, spec.blocks, 'AI evolution');
  assert.equal(second.filter((b) => b.type === 'diagram').length, 1);
});
