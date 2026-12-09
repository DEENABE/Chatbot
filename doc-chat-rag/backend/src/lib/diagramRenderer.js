/**
 * @module lib/diagramRenderer
 * @description 100% offline vector SVG diagram renderer & parser for generated
 * documents (PDF, HTML, DOCX, PPTX, MD, TXT).
 *
 * Supports:
 *  - `timeline` (evolution, history, phases, roadmaps)
 *  - `flow` (processes, evaluation pipelines, workflows, decision flows)
 *  - `architecture` (layered systems, stacks, components)
 *  - `cycle` (iterative loops, continuous evaluation / training cycles)
 *
 * Also parses ```mermaid / ```diagram fenced blocks and can automatically
 * synthesize an accurate visual diagram from a document's own sections when
 * generating PDFs/DOCXs about evolutions, evaluations, workflows, or architectures.
 */

import { stripInlineRefs } from './cleanReferences.js';

const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const PALETTE = [
  { fill: '#eef2ff', stroke: '#4f6ef7', badge: '#4f6ef7', text: '#1e293b' },
  { fill: '#f0f9ff', stroke: '#0284c7', badge: '#0284c7', text: '#1e293b' },
  { fill: '#f5f3ff', stroke: '#7c3aed', badge: '#7c3aed', text: '#1e293b' },
  { fill: '#ecfdf5', stroke: '#059669', badge: '#059669', text: '#1e293b' },
  { fill: '#fffbeb', stroke: '#d97706', badge: '#d97706', text: '#1e293b' },
  { fill: '#fdf2f8', stroke: '#db2777', badge: '#db2777', text: '#1e293b' },
];

/** Wrap short SVG text into at most `maxLines` lines of `maxChars` chars each. */
function wrapText(text, maxChars = 18, maxLines = 3) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const lines = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (candidate.length <= maxChars) {
      line = candidate;
    } else {
      if (line) lines.push(line);
      line = word.length > maxChars ? `${word.slice(0, maxChars - 1)}…` : word;
      if (lines.length >= maxLines - 1) break;
    }
  }
  if (line && lines.length < maxLines) lines.push(line);
  return lines;
}

/** Validate & normalize a raw diagram block into a clean canonical shape. */
export function normalizeDiagramBlock(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rawKind = String(raw.kind || 'flow').toLowerCase().trim();
  const kind = ['timeline', 'flow', 'architecture', 'cycle'].includes(rawKind)
    ? rawKind
    : /evolution|history|roadmap|phase|era|chronolog/.test(rawKind)
      ? 'timeline'
      : /arch|layer|stack|hierarch|tree|system/.test(rawKind)
        ? 'architecture'
        : /cycle|loop|iterat|feedback/.test(rawKind)
          ? 'cycle'
          : 'flow';
  const title = stripInlineRefs(String(raw.title || 'Visual Overview').slice(0, 120)).trim();
  const nodes = (Array.isArray(raw.nodes) ? raw.nodes : [])
    .slice(0, 10)
    .map((n, i) => {
      if (typeof n === 'string') {
        const label = stripInlineRefs(n).slice(0, 80);
        return label ? { id: `n${i + 1}`, label, sublabel: '' } : null;
      }
      if (!n || typeof n !== 'object') return null;
      const label = stripInlineRefs(String(n.label || n.title || n.name || '')).slice(0, 80);
      if (!label) return null;
      const sublabel = stripInlineRefs(String(n.sublabel || n.detail || n.description || '')).slice(
        0,
        110,
      );
      const badge = stripInlineRefs(String(n.badge || n.era || n.year || n.step || '')).slice(0, 20);
      return {
        id: String(n.id || `n${i + 1}`).slice(0, 40),
        label,
        sublabel,
        ...(badge ? { badge } : {}),
      };
    })
    .filter(Boolean);
  if (nodes.length < 2) return null;

  const nodeIds = new Set(nodes.map((n) => n.id));
  const rawEdges = Array.isArray(raw.edges) ? raw.edges : [];
  const edges = rawEdges
    .map((e) => {
      if (!e || typeof e !== 'object') return null;
      const from = String(e.from || '');
      const to = String(e.to || '');
      if (!nodeIds.has(from) || !nodeIds.has(to) || from === to) return null;
      return {
        from,
        to,
        label: stripInlineRefs(String(e.label || '')).slice(0, 32),
      };
    })
    .filter(Boolean);

  // If no valid edges were given, connect nodes sequentially (and close the loop for `cycle`).
  if (!edges.length) {
    for (let i = 0; i < nodes.length - 1; i++) {
      edges.push({ from: nodes[i].id, to: nodes[i + 1].id, label: '' });
    }
    if (kind === 'cycle' && nodes.length >= 3) {
      edges.push({ from: nodes[nodes.length - 1].id, to: nodes[0].id, label: '' });
    }
  }

  return { type: 'diagram', kind, title, nodes, edges };
}

/** Parse a ```mermaid code block (flowchart/graph/timeline/sequenceDiagram) into a diagram block. */
export function parseMermaidToDiagram(code, fallbackTitle = 'Diagram') {
  const lines = String(code || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('%%'));
  if (!lines.length) return null;

  const header = lines[0].toLowerCase();
  const body = lines.slice(1);

  // 1. Mermaid timeline
  if (header.startsWith('timeline')) {
    let title = fallbackTitle;
    const nodes = [];
    for (const line of body) {
      if (/^title\s+/i.test(line)) {
        title = line.replace(/^title\s+/i, '').trim();
        continue;
      }
      if (/^section\s+/i.test(line)) continue;
      const parts = line.split(/\s*:\s*/).map((p) => p.trim()).filter(Boolean);
      if (parts.length >= 2) {
        nodes.push({
          id: `t${nodes.length + 1}`,
          badge: parts[0].slice(0, 18),
          label: parts[1].slice(0, 60),
          sublabel: parts.slice(2).join(' · ').slice(0, 90),
        });
      } else if (parts.length === 1) {
        nodes.push({ id: `t${nodes.length + 1}`, label: parts[0].slice(0, 60), sublabel: '' });
      }
    }
    return normalizeDiagramBlock({ kind: 'timeline', title, nodes });
  }

  // 2. Mermaid flowchart / graph / sequence
  const nodeMap = new Map();
  const edges = [];
  const parseNodeToken = (tok) => {
    const clean = tok.trim();
    const m = clean.match(/^([A-Za-z0-9_-]+)\s*(?:\[\s*"?([^\]"]+)"?\s*\]|\(\s*"?([^)"]+)"?\s*\)|\{\s*"?([^}"]+)"?\s*\})?$/);
    if (!m) return null;
    const id = m[1];
    const label = (m[2] || m[3] || m[4] || id).trim();
    if (!nodeMap.has(id) || (m[2] || m[3] || m[4])) {
      nodeMap.set(id, { id, label, sublabel: '' });
    }
    return id;
  };

  for (const line of body) {
    if (/^(?:subgraph|end|style|classDef|class|linkStyle)\b/i.test(line)) continue;
    // Match A[Start] -->|Label| B[End]  or  A --> B
    const edgeMatch = line.match(
      /^(.+?)\s*(?:--+>|==+>|-\.+->|->)\s*(?:\|([^|]+)\|\s*)?(.+?);?$/,
    );
    if (edgeMatch) {
      const fromId = parseNodeToken(edgeMatch[1]);
      const toId = parseNodeToken(edgeMatch[3]);
      if (fromId && toId) {
        edges.push({ from: fromId, to: toId, label: (edgeMatch[2] || '').trim() });
      }
      continue;
    }
    parseNodeToken(line.replace(/;$/, ''));
  }

  const nodes = [...nodeMap.values()];
  if (nodes.length < 2) return null;
  const kind = header.includes('tb') || header.includes('td') ? 'architecture' : 'flow';
  return normalizeDiagramBlock({ kind, title: fallbackTitle, nodes, edges });
}

/** Parse a ```diagram JSON block cleanly. */
export function parseDiagramJson(code) {
  try {
    const parsed = JSON.parse(String(code || '').trim());
    return normalizeDiagramBlock(parsed);
  } catch {
    return null;
  }
}

// ---------- SVG Rendering Engines ----------

const SVG_DEFS = `<defs>
  <marker id="dg-arrow" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
    <path d="M 0 1.2 L 9 5 L 0 8.8 z" fill="#475569"/>
  </marker>
  <filter id="dg-shadow" x="-6%" y="-6%" width="114%" height="120%">
    <feDropShadow dx="0" dy="2" stdDeviation="2.5" flood-color="#0f172a" flood-opacity="0.08"/>
  </filter>
</defs>`;

function svgHeader(width, height, title) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" style="max-width:${width}px;height:auto;display:block;margin:0 auto;font-family:'Segoe UI','Inter',Arial,sans-serif;" role="img" aria-label="${esc(title)}">${SVG_DEFS}
  <rect x="1" y="1" width="${width - 2}" height="${height - 2}" rx="12" fill="#f8fafd" stroke="#cbd5e1" stroke-width="1.2"/>
  <rect x="1" y="1" width="${width - 2}" height="38" rx="12" fill="#1f3864"/>
  <rect x="1" y="24" width="${width - 2}" height="15" fill="#1f3864"/>
  <text x="18" y="25" font-size="13" font-weight="700" fill="#ffffff">${esc(title)}</text>`;
}

function renderFlowOrTimelineSvg(diagram) {
  const { title, nodes, kind } = diagram;
  const isTimeline = kind === 'timeline';
  const width = 760;
  const cols = nodes.length <= 4 ? nodes.length : nodes.length <= 6 ? 3 : 4;
  const rows = Math.ceil(nodes.length / cols);
  const padX = 24;
  const gapX = 28;
  const gapY = 34;
  const boxW = Math.floor((width - padX * 2 - gapX * (cols - 1)) / cols);
  const boxH = isTimeline ? 92 : 82;
  const startY = 58;
  const height = startY + rows * boxH + (rows - 1) * gapY + 26;

  const parts = [svgHeader(width, height, title)];

  // Precompute card centers
  const pos = nodes.map((_, idx) => {
    const r = Math.floor(idx / cols);
    const cRaw = idx % cols;
    // Snake left-to-right on even rows, right-to-left on odd rows for natural flow reading
    const c = r % 2 === 0 ? cRaw : cols - 1 - cRaw;
    const x = padX + c * (boxW + gapX);
    const y = startY + r * (boxH + gapY);
    return { x, y, r, c, cx: x + boxW / 2, cy: y + boxH / 2 };
  });

  // Draw connectors between consecutive nodes
  for (let i = 0; i < nodes.length - 1; i++) {
    const a = pos[i];
    const b = pos[i + 1];
    if (a.r === b.r) {
      const forward = b.x > a.x;
      const x1 = forward ? a.x + boxW + 2 : a.x - 2;
      const x2 = forward ? b.x - 4 : b.x + boxW + 4;
      const y = a.cy;
      parts.push(
        `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="#64748b" stroke-width="2" marker-end="url(#dg-arrow)"/>`,
      );
    } else {
      // Vertical connector down to next row
      const x = a.cx;
      const y1 = a.y + boxH + 2;
      const y2 = b.y - 4;
      parts.push(
        `<line x1="${x}" y1="${y1}" x2="${x}" y2="${y2}" stroke="#64748b" stroke-width="2" marker-end="url(#dg-arrow)"/>`,
      );
    }
  }

  // Draw cards
  nodes.forEach((node, i) => {
    const { x, y } = pos[i];
    const pal = PALETTE[i % PALETTE.length];
    const badgeText = node.badge || (isTimeline ? `Stage ${i + 1}` : `Step ${i + 1}`);
    const titleLines = wrapText(node.label, Math.max(13, Math.floor(boxW / 8.5)), 2);
    const subLines = node.sublabel
      ? wrapText(node.sublabel, Math.max(16, Math.floor(boxW / 7)), 2)
      : [];

    parts.push(
      `<g filter="url(#dg-shadow)">
        <rect x="${x}" y="${y}" width="${boxW}" height="${boxH}" rx="10" fill="${pal.fill}" stroke="${pal.stroke}" stroke-width="1.5"/>
        <rect x="${x + 10}" y="${y - 9}" width="${Math.min(boxW - 20, Math.max(54, badgeText.length * 6.8 + 16))}" height="18" rx="9" fill="${pal.badge}"/>
        <text x="${x + 18}" y="${y + 3.5}" font-size="9.5" font-weight="700" fill="#ffffff">${esc(badgeText)}</text>
      </g>`,
    );

    let textY = y + 27;
    for (const line of titleLines) {
      parts.push(
        `<text x="${x + 12}" y="${textY}" font-size="11.5" font-weight="700" fill="${pal.text}">${esc(line)}</text>`,
      );
      textY += 15;
    }
    for (const line of subLines) {
      parts.push(
        `<text x="${x + 12}" y="${textY + 2}" font-size="9.5" fill="#475569">${esc(line)}</text>`,
      );
      textY += 13;
    }
  });

  parts.push('</svg>');
  return parts.join('\n');
}

function renderArchitectureSvg(diagram) {
  const { title, nodes } = diagram;
  const width = 760;
  const layerH = 54;
  const gapY = 18;
  const startY = 54;
  const padX = 36;
  const boxW = width - padX * 2;
  const height = startY + nodes.length * layerH + (nodes.length - 1) * gapY + 22;

  const parts = [svgHeader(width, height, title)];

  nodes.forEach((node, i) => {
    const y = startY + i * (layerH + gapY);
    const pal = PALETTE[i % PALETTE.length];
    if (i < nodes.length - 1) {
      const cx = width / 2;
      parts.push(
        `<line x1="${cx}" y1="${y + layerH + 1}" x2="${cx}" y2="${y + layerH + gapY - 3}" stroke="#64748b" stroke-width="2" marker-end="url(#dg-arrow)"/>`,
      );
    }
    parts.push(
      `<g filter="url(#dg-shadow)">
        <rect x="${padX}" y="${y}" width="${boxW}" height="${layerH}" rx="10" fill="${pal.fill}" stroke="${pal.stroke}" stroke-width="1.5"/>
        <rect x="${padX}" y="${y}" width="8" height="${layerH}" rx="4" fill="${pal.badge}"/>
        <text x="${padX + 22}" y="${y + (node.sublabel ? 23 : 32)}" font-size="12.5" font-weight="700" fill="${pal.text}">${esc(node.label)}</text>
        ${
          node.sublabel
            ? `<text x="${padX + 22}" y="${y + 41}" font-size="10.2" fill="#475569">${esc(node.sublabel.slice(0, 96))}</text>`
            : ''
        }
      </g>`,
    );
  });

  parts.push('</svg>');
  return parts.join('\n');
}

function renderCycleSvg(diagram) {
  const { title, nodes } = diagram;
  const count = Math.min(6, nodes.length);
  const shown = nodes.slice(0, count);
  const width = 760;
  const height = 350;
  const cx = width / 2;
  const cy = 198;
  const rx = 245;
  const ry = 105;
  const boxW = 152;
  const boxH = 58;

  const parts = [svgHeader(width, height, title)];

  // Center emblem
  parts.push(
    `<circle cx="${cx}" cy="${cy}" r="42" fill="#eef2ff" stroke="#4f6ef7" stroke-width="1.5" stroke-dasharray="4 3"/>
     <text x="${cx}" y="${cy + 4}" text-anchor="middle" font-size="10.5" font-weight="700" fill="#1f3864">Continuous</text>`,
  );

  const coords = shown.map((_, i) => {
    const angle = -Math.PI / 2 + (2 * Math.PI * i) / count;
    return {
      x: cx + rx * Math.cos(angle) - boxW / 2,
      y: cy + ry * Math.sin(angle) - boxH / 2,
      mx: cx + rx * Math.cos(angle),
      my: cy + ry * Math.sin(angle),
      angle,
    };
  });

  // Curved arrows along the ellipse
  for (let i = 0; i < count; i++) {
    const next = (i + 1) % count;
    const a1 = coords[i].angle + 0.28;
    const a2 = coords[next].angle - 0.28;
    const x1 = cx + rx * Math.cos(a1);
    const y1 = cy + ry * Math.sin(a1);
    const x2 = cx + rx * Math.cos(a2);
    const y2 = cy + ry * Math.sin(a2);
    parts.push(
      `<path d="M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${rx} ${ry} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)}" fill="none" stroke="#64748b" stroke-width="2" marker-end="url(#dg-arrow)"/>`,
    );
  }

  // Stage cards
  shown.forEach((node, i) => {
    const { x, y } = coords[i];
    const pal = PALETTE[i % PALETTE.length];
    const lines = wrapText(node.label, 18, 2);
    parts.push(
      `<g filter="url(#dg-shadow)">
        <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${boxW}" height="${boxH}" rx="10" fill="${pal.fill}" stroke="${pal.stroke}" stroke-width="1.5"/>
        <circle cx="${(x + 14).toFixed(1)}" cy="${(y + 14).toFixed(1)}" r="8" fill="${pal.badge}"/>
        <text x="${(x + 14).toFixed(1)}" y="${(y + 17.5).toFixed(1)}" text-anchor="middle" font-size="9" font-weight="700" fill="#ffffff">${i + 1}</text>
      </g>`,
    );
    lines.forEach((line, li) => {
      parts.push(
        `<text x="${(x + 28).toFixed(1)}" y="${(y + 22 + li * 15).toFixed(1)}" font-size="11" font-weight="700" fill="${pal.text}">${esc(line)}</text>`,
      );
    });
    if (node.sublabel) {
      parts.push(
        `<text x="${(x + 12).toFixed(1)}" y="${(y + 49).toFixed(1)}" font-size="9" fill="#475569">${esc(node.sublabel.slice(0, 24))}</text>`,
      );
    }
  });

  parts.push('</svg>');
  return parts.join('\n');
}

/** Render a normalized diagram block into crisp print-ready SVG markup. */
export function diagramToSvg(rawBlock) {
  const diagram = normalizeDiagramBlock(rawBlock);
  if (!diagram) return null;
  if (diagram.kind === 'architecture') return renderArchitectureSvg(diagram);
  if (diagram.kind === 'cycle') return renderCycleSvg(diagram);
  return renderFlowOrTimelineSvg(diagram);
}

/** Plain-text / Markdown representation of a diagram block. */
export function diagramToPlainText(rawBlock, { markdown = false } = {}) {
  const diagram = normalizeDiagramBlock(rawBlock);
  if (!diagram) return '';
  const chain = diagram.nodes
    .map((n, i) => `${n.badge ? `[${n.badge}] ` : `${i + 1}. `}${n.label}${n.sublabel ? ` (${n.sublabel})` : ''}`)
    .join('  →  ');
  return markdown
    ? `### ${diagram.title}\n\n> **Diagram (${diagram.kind}):** ${chain}`
    : `${diagram.title}\n  ${chain}`;
}

const DIAGRAM_TOPIC_RE =
  /\b(diagram|flowchart|flow\s*chart|timeline|evolution|evlaution|evaluation|architecture|workflow|pipeline|process|lifecycle|life\s*cycle|roadmap|stages|phases|steps|cycle|framework|system\s+design|visual|overview)\b/i;

const cleanDiagramText = (s) =>
  String(s || '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .replace(/(^|\s)_([^_]+)_(?=\s|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();

function trimAtWord(text, maxChars) {
  const s = cleanDiagramText(text);
  if (s.length <= maxChars) return s;
  const cut = s.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(' ');
  const base = lastSpace >= Math.floor(maxChars * 0.55) ? cut.slice(0, lastSpace) : cut;
  return base.replace(/[,;:\-–—\s]+$/, '').trim();
}

/**
 * Automatically synthesize a clean, truthful diagram from the document's OWN headings
 * or numbered steps whenever a generated document has no diagram block yet and covers
 * a visual/structured topic (evolution, evaluation, workflow, architecture, timeline, etc.).
 */
export function ensureDiagramBlock(title, blocks, request = '') {
  const list = Array.isArray(blocks) ? [...blocks] : [];
  if (list.some((b) => b?.type === 'diagram' || b?.type === 'chart')) return list;

  const combinedText = `${title || ''} ${request || ''}`;
  const headings = list
    .filter((b) => b?.type === 'heading' && b.text)
    .filter((b) => !/^(?:introduction|overview|conclusion|summary|key takeaways|next steps|references?|sources?)$/i.test(b.text.trim()));
  const numbered = list.find((b) => b?.type === 'numbered' && b.items?.length >= 3);

  // Only synthesize a diagram when the title or request explicitly involves a visual/process topic
  // (avoid injecting an unwanted "Visual Flow Diagram" into ordinary comparison or Q&A exports).
  const shouldAdd = DIAGRAM_TOPIC_RE.test(combinedText);
  if (!shouldAdd) return list;

  // Choose the most appropriate diagram style from the topic
  const kind = /evolution|history|timeline|roadmap|era|generation|milestone/i.test(combinedText)
    ? 'timeline'
    : /architecture|layer|stack|infrastructure|component/i.test(combinedText)
      ? 'architecture'
      : /cycle|loop|continuous|iterative|feedback/i.test(combinedText)
        ? 'cycle'
        : 'flow';

  let nodes = [];
  if (headings.length >= 3) {
    nodes = headings.slice(0, 6).map((h, i) => {
      // Grab the first short detail phrase right after this heading if available
      const idx = list.indexOf(h);
      const next = list[idx + 1];
      let sublabel = '';
      if (next?.type === 'paragraph' && next.text) {
        sublabel = trimAtWord(cleanDiagramText(next.text).split(/[.!?]/)[0], 72);
      } else if ((next?.type === 'bullets' || next?.type === 'numbered') && next.items?.[0]) {
        sublabel = trimAtWord(next.items[0], 72);
      }
      // Pull a year/era badge like "1950s" or "Phase 1" if present in heading
      const eraMatch = h.text.match(/\b((?:19|20)\d{2}s?(?:\s*[-–]\s*(?:19|20)?\d{2}s?)?|Phase\s+\d+|Stage\s+\d+|Step\s+\d+)\b/i);
      const cleanLabel = eraMatch ? h.text.replace(eraMatch[0], '').replace(/^[\s:–-]+|[\s:–-]+$/g, '') || h.text : h.text;
      return {
        id: `s${i + 1}`,
        badge: eraMatch ? eraMatch[1] : undefined,
        label: trimAtWord(cleanLabel, 56),
        sublabel,
      };
    });
  } else if (numbered) {
    nodes = numbered.items.slice(0, 6).map((item, i) => {
      const clean = cleanDiagramText(item);
      const colonIdx = clean.indexOf(':');
      return {
        id: `s${i + 1}`,
        label: trimAtWord(colonIdx > 2 && colonIdx < 45 ? clean.slice(0, colonIdx) : clean, 48),
        sublabel: colonIdx > 2 && colonIdx < 45 ? trimAtWord(clean.slice(colonIdx + 1), 72) : '',
      };
    });
  }

  const diagram = normalizeDiagramBlock({
    kind,
    title: `${stripInlineRefs(title || 'Document')} — Visual ${
      kind === 'timeline'
        ? 'Timeline'
        : kind === 'architecture'
          ? 'Architecture'
          : kind === 'cycle'
            ? 'Cycle'
            : 'Flow Diagram'
    }`,
    nodes,
  });
  if (!diagram) return list;

  // Insert cleanly right after the opening overview paragraph (or at the top)
  const insertAt = list.findIndex((b, idx) => idx > 0 && b?.type === 'heading');
  const pos = insertAt > 0 && insertAt <= 3 ? insertAt : Math.min(1, list.length);
  list.splice(pos, 0, diagram);
  return list;
}
