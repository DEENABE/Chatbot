/**
 * Offline LaTeX-to-MathML converter for Chromium/Electron's native MathML Core engine.
 * Zero external fonts or CDN dependencies. Produces clean semantic MathML AST nodes
 * rendered safely as React elements (no dangerouslySetInnerHTML).
 */

const GREEK_AND_SYMBOLS = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ',
  tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  infty: '∞', partial: '∂', nabla: '∇', pm: '±', mp: '∓', times: '×',
  div: '÷', cdot: '·', ast: '∗', star: '⋆', circ: '∘', bullet: '•',
  leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈',
  equiv: '≡', sim: '∼', simeq: '≃', prop: '∝', propto: '∝',
  in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇',
  cup: '∪', cap: '∩', emptyset: '∅', forall: '∀', exists: '∃', neg: '¬',
  land: '∧', lor: '∨', to: '→', rightarrow: '→', leftarrow: '←',
  leftrightarrow: '↔', Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔',
  mapsto: '↦', sum: '∑', prod: '∏', int: '∫', iint: '∬', oint: '∮',
  dots: '…', ldots: '…', cdots: '⋯', vdots: '⋮', ddots: '⋱',
  angle: '∠', degree: '°', prime: '′', therefore: '∴', because: '∵',
};

const TEXT_FUNCTIONS = new Set([
  'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos', 'arctan',
  'sinh', 'cosh', 'tanh', 'log', 'ln', 'exp', 'lim', 'max', 'min', 'sup',
  'inf', 'det', 'gcd', 'lcm', 'arg', 'mod', 'Pr',
]);

const BIG_OPERATORS = new Set(['sum', 'prod', 'int', 'iint', 'oint', 'lim']);

function createParser(input) {
  let pos = 0;
  const str = String(input || '').trim();

  const skipWs = () => {
    while (pos < str.length && /\s/.test(str[pos])) pos += 1;
  };

  const peek = () => {
    skipWs();
    return str[pos];
  };

  const readBracedGroup = () => {
    skipWs();
    if (str[pos] !== '{') return null;
    pos += 1;
    let depth = 1;
    const start = pos;
    while (pos < str.length && depth > 0) {
      if (str[pos] === '\\') {
        pos += 2;
        continue;
      }
      if (str[pos] === '{') depth += 1;
      else if (str[pos] === '}') depth -= 1;
      if (depth > 0) pos += 1;
    }
    const content = str.slice(start, pos);
    if (str[pos] === '}') pos += 1;
    return content;
  };

  const readArg = () => {
    skipWs();
    if (pos >= str.length) return { tag: 'mrow', children: [] };
    if (str[pos] === '{') {
      const inner = readBracedGroup();
      return parseLatexToAst(inner);
    }
    return parseAtom();
  };

  const parseAtom = () => {
    skipWs();
    if (pos >= str.length) return null;
    const ch = str[pos];

    if (ch === '{') {
      const inner = readBracedGroup();
      return parseLatexToAst(inner);
    }

    if (ch === '\\') {
      pos += 1;
      if (pos >= str.length) return { tag: 'mo', text: '\\' };

      // Escaped symbol like \{ \} \% \_
      if (!/[a-zA-Z]/.test(str[pos])) {
        const sym = str[pos];
        pos += 1;
        if (sym === ',' || sym === ';' || sym === ':' || sym === ' ') {
          return { tag: 'mspace', width: sym === ',' ? '0.16em' : '0.28em' };
        }
        return { tag: 'mo', text: sym };
      }

      const cmdMatch = /^[a-zA-Z]+/.exec(str.slice(pos));
      const cmd = cmdMatch ? cmdMatch[0] : '';
      pos += cmd.length;

      if (cmd === 'left' || cmd === 'right') {
        skipWs();
        const delim = str[pos] === '\\' ? str.slice(pos, pos + 2) : str[pos] || '';
        if (str[pos] === '\\') pos += 2;
        else if (pos < str.length) pos += 1;
        const clean = delim === '.' ? '' : delim.replace(/^\\/, '');
        return clean ? { tag: 'mo', text: clean } : null;
      }

      if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
        const num = readArg();
        const den = readArg();
        return { tag: 'mfrac', children: [num, den] };
      }

      if (cmd === 'sqrt') {
        skipWs();
        if (str[pos] === '[') {
          const closeIdx = str.indexOf(']', pos + 1);
          if (closeIdx !== -1) {
            const rootDegree = parseLatexToAst(str.slice(pos + 1, closeIdx));
            pos = closeIdx + 1;
            const radicand = readArg();
            return { tag: 'mroot', children: [radicand, rootDegree] };
          }
        }
        return { tag: 'msqrt', children: [readArg()] };
      }

      if (cmd === 'text' || cmd === 'textrm' || cmd === 'mathrm' || cmd === 'textbf' || cmd === 'mathbf' || cmd === 'operatorname') {
        const rawText = readBracedGroup();
        const content = rawText !== null ? rawText : '';
        return {
          tag: cmd === 'mathbf' ? 'mi' : 'mtext',
          text: content,
          mathvariant: cmd === 'mathbf' || cmd === 'textbf' ? 'bold' : undefined,
        };
      }

      if (cmd === 'hat' || cmd === 'bar' || cmd === 'vec' || cmd === 'tilde') {
        const accentMap = { hat: '^', bar: '¯', vec: '→', tilde: '~' };
        return {
          tag: 'mover',
          accent: true,
          children: [readArg(), { tag: 'mo', text: accentMap[cmd] }],
        };
      }

      if (cmd === 'begin') {
        const env = readBracedGroup();
        const endMarker = `\\end{${env}}`;
        const endIdx = str.indexOf(endMarker, pos);
        const body = endIdx === -1 ? str.slice(pos) : str.slice(pos, endIdx);
        pos = endIdx === -1 ? str.length : endIdx + endMarker.length;
        const rows = body.split(/\\\\/).map((rowStr) => ({
          tag: 'mtr',
          children: rowStr.split('&').map((cellStr) => ({
            tag: 'mtd',
            children: [parseLatexToAst(cellStr)],
          })),
        }));
        const table = { tag: 'mtable', children: rows };
        if (env === 'pmatrix') {
          return {
            tag: 'mrow',
            children: [{ tag: 'mo', text: '(' }, table, { tag: 'mo', text: ')' }],
          };
        }
        if (env === 'bmatrix') {
          return {
            tag: 'mrow',
            children: [{ tag: 'mo', text: '[' }, table, { tag: 'mo', text: ']' }],
          };
        }
        if (env === 'vmatrix') {
          return {
            tag: 'mrow',
            children: [{ tag: 'mo', text: '|' }, table, { tag: 'mo', text: '|' }],
          };
        }
        return table;
      }

      if (TEXT_FUNCTIONS.has(cmd)) {
        return { tag: 'mi', text: cmd, isBigOp: BIG_OPERATORS.has(cmd), mathvariant: 'normal' };
      }

      if (GREEK_AND_SYMBOLS[cmd]) {
        const glyph = GREEK_AND_SYMBOLS[cmd];
        const isOp = BIG_OPERATORS.has(cmd) || !/[a-zA-Zα-ωΑ-Ω]/.test(glyph);
        return { tag: isOp ? 'mo' : 'mi', text: glyph, isBigOp: BIG_OPERATORS.has(cmd) };
      }

      return { tag: 'mi', text: cmd };
    }

    // Number literal
    if (/[0-9]/.test(ch)) {
      const m = /^\d+(?:\.\d+)?/.exec(str.slice(pos));
      pos += m[0].length;
      return { tag: 'mn', text: m[0] };
    }

    // Variable letter
    if (/[a-zA-Z]/.test(ch)) {
      pos += 1;
      return { tag: 'mi', text: ch };
    }

    // Operator or delimiter
    pos += 1;
    const mapped = ch === '-' ? '−' : ch === '*' ? '·' : ch;
    return { tag: 'mo', text: mapped };
  };

  const parseExpression = () => {
    const nodes = [];
    while (pos < str.length) {
      skipWs();
      if (pos >= str.length) break;
      let atom = parseAtom();
      if (!atom) continue;

      // Handle chained subscripts & superscripts: x_i^2 or x^2_i
      let sub = null;
      let sup = null;
      for (let step = 0; step < 2; step += 1) {
        const next = peek();
        if (next === '_' && !sub) {
          pos += 1;
          sub = readArg();
        } else if (next === '^' && !sup) {
          pos += 1;
          sup = readArg();
        } else {
          break;
        }
      }

      if (sub && sup) {
        atom = {
          tag: atom.isBigOp ? 'munderover' : 'msubsup',
          children: [atom, sub, sup],
        };
      } else if (sub) {
        atom = {
          tag: atom.isBigOp ? 'munder' : 'msub',
          children: [atom, sub],
        };
      } else if (sup) {
        atom = {
          tag: atom.isBigOp ? 'mover' : 'msup',
          children: [atom, sup],
        };
      }

      nodes.push(atom);
    }

    if (nodes.length === 1) return nodes[0];
    return { tag: 'mrow', children: nodes };
  };

  return { parseExpression };
}

export function parseLatexToAst(latex = '') {
  return createParser(latex).parseExpression();
}
