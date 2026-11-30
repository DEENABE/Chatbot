/**
 * Deterministic answers for CALCULATION_QUERY and CONVERSION_QUERY.
 *
 * A local model is unreliable at arithmetic, so a calculation the app can compute exactly is computed here and
 * handed to the model as a fixed fact (or returned directly when the message is nothing but an expression).
 * The parser is a small recursive-descent evaluator: no eval / Function, no identifiers other than the
 * whitelisted functions below, bounded input length.
 */

const MAX_EXPRESSION = 200;
const FUNCTIONS = Object.freeze({
  sqrt: Math.sqrt,
  abs: Math.abs,
  round: Math.round,
  floor: Math.floor,
  ceil: Math.ceil,
  log: Math.log10,
  ln: Math.log,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
});
const CONSTANTS = Object.freeze({ pi: Math.PI, e: Math.E });

function tokenize(source) {
  const tokens = [];
  const text = source.replace(/×/g, '*').replace(/÷/g, '/').replace(/\*\*/g, '^');
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const number = text.slice(i).match(/^(?:\d[\d,]*(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?/i);
    if (number) {
      // "1,000" is a thousands separator; "f(1,2)" is not supported, so a comma inside a number is safe to drop.
      tokens.push({ type: 'num', value: Number(number[0].replace(/,/g, '')) });
      i += number[0].length;
      continue;
    }
    const word = text.slice(i).match(/^[a-z]+/i);
    if (word) {
      tokens.push({ type: 'id', value: word[0].toLowerCase() });
      i += word[0].length;
      continue;
    }
    if ('+-*/%^()'.includes(c)) {
      tokens.push({ type: 'op', value: c });
      i++;
      continue;
    }
    return null;
  }
  return tokens;
}

/** Evaluate an arithmetic expression exactly as written; null when it is not a pure expression. */
export function evaluateExpression(source) {
  const input = String(source || '').trim();
  if (!input || input.length > MAX_EXPRESSION) return null;
  const tokens = tokenize(input);
  if (!tokens || !tokens.some((t) => t.type === 'num' || t.type === 'id')) return null;
  let pos = 0;
  const peek = () => tokens[pos];
  const take = () => tokens[pos++];
  const expectOp = (value) => {
    const t = take();
    if (!t || t.type !== 'op' || t.value !== value) throw new Error('syntax');
  };
  // expression := term (('+'|'-') term)*
  const expression = () => {
    let value = term();
    while (peek()?.type === 'op' && '+-'.includes(peek().value)) {
      const op = take().value;
      const right = term();
      value = op === '+' ? value + right : value - right;
    }
    return value;
  };
  // term := power (('*'|'/'|'%') power)*
  const term = () => {
    let value = power();
    while (peek()?.type === 'op' && '*/%'.includes(peek().value)) {
      const op = take().value;
      const right = power();
      if ((op === '/' || op === '%') && right === 0) throw new Error('division by zero');
      value = op === '*' ? value * right : op === '/' ? value / right : value % right;
    }
    return value;
  };
  // power := unary ('^' power)?   (right-associative)
  const power = () => {
    const base = unary();
    if (peek()?.type === 'op' && peek().value === '^') {
      take();
      return base ** power();
    }
    return base;
  };
  const unary = () => {
    if (peek()?.type === 'op' && '+-'.includes(peek().value)) {
      const op = take().value;
      const value = unary();
      return op === '-' ? -value : value;
    }
    return primary();
  };
  const primary = () => {
    const t = take();
    if (!t) throw new Error('syntax');
    if (t.type === 'num') return t.value;
    if (t.type === 'id') {
      if (Object.hasOwn(CONSTANTS, t.value)) return CONSTANTS[t.value];
      if (Object.hasOwn(FUNCTIONS, t.value)) {
        expectOp('(');
        const arg = expression();
        expectOp(')');
        return FUNCTIONS[t.value](arg);
      }
      throw new Error('unknown identifier');
    }
    if (t.type === 'op' && t.value === '(') {
      const value = expression();
      expectOp(')');
      return value;
    }
    throw new Error('syntax');
  };
  try {
    const value = expression();
    if (pos !== tokens.length || !Number.isFinite(value)) return null;
    return value;
  } catch {
    return null;
  }
}

export function formatNumber(value) {
  if (!Number.isFinite(value)) return String(value);
  if (Number.isInteger(value) && Math.abs(value) < 1e15) return value.toLocaleString('en-US');
  const rounded = Number(value.toPrecision(12));
  return Math.abs(rounded) >= 1e-6 && Math.abs(rounded) < 1e15
    ? rounded.toLocaleString('en-US', { maximumFractionDigits: 10 })
    : rounded.toExponential(6);
}

// Factors to a base unit per dimension. Temperature is handled separately (offsets).
const UNITS = (() => {
  const table = {};
  const add = (dimension, factor, ...names) => {
    for (const name of names) table[name] = { dimension, factor };
  };
  add('length', 1, 'm', 'meter', 'meters', 'metre', 'metres');
  add('length', 1000, 'km', 'kilometer', 'kilometers', 'kilometre', 'kilometres');
  add('length', 0.01, 'cm', 'centimeter', 'centimeters', 'centimetre', 'centimetres');
  add('length', 0.001, 'mm', 'millimeter', 'millimeters', 'millimetre', 'millimetres');
  add('length', 1609.344, 'mi', 'mile', 'miles');
  add('length', 0.9144, 'yd', 'yard', 'yards');
  add('length', 0.3048, 'ft', 'foot', 'feet');
  add('length', 0.0254, 'in', 'inch', 'inches');
  add('mass', 1, 'kg', 'kilogram', 'kilograms', 'kilo', 'kilos');
  add('mass', 0.001, 'g', 'gram', 'grams');
  add('mass', 1e-6, 'mg', 'milligram', 'milligrams');
  add('mass', 1000, 't', 'tonne', 'tonnes', 'ton', 'tons');
  add('mass', 0.45359237, 'lb', 'lbs', 'pound', 'pounds');
  add('mass', 0.028349523125, 'oz', 'ounce', 'ounces');
  add('volume', 1, 'l', 'liter', 'liters', 'litre', 'litres');
  add('volume', 0.001, 'ml', 'milliliter', 'milliliters', 'millilitre', 'millilitres');
  add('volume', 3.785411784, 'gal', 'gallon', 'gallons');
  add('time', 1, 's', 'sec', 'secs', 'second', 'seconds');
  add('time', 60, 'min', 'mins', 'minute', 'minutes');
  add('time', 3600, 'h', 'hr', 'hrs', 'hour', 'hours');
  add('time', 86400, 'day', 'days');
  add('time', 604800, 'week', 'weeks');
  add('data', 1, 'b', 'byte', 'bytes');
  add('data', 1024, 'kb', 'kilobyte', 'kilobytes', 'kib');
  add('data', 1024 ** 2, 'mb', 'megabyte', 'megabytes', 'mib');
  add('data', 1024 ** 3, 'gb', 'gigabyte', 'gigabytes', 'gib');
  add('data', 1024 ** 4, 'tb', 'terabyte', 'terabytes', 'tib');
  add('speed', 1, 'mps', 'm/s');
  add('speed', 1000 / 3600, 'kmph', 'km/h', 'kph');
  add('speed', 1609.344 / 3600, 'mph');
  return Object.freeze(table);
})();
const TEMPERATURE = {
  c: 'C',
  celsius: 'C',
  '°c': 'C',
  centigrade: 'C',
  f: 'F',
  fahrenheit: 'F',
  '°f': 'F',
  k: 'K',
  kelvin: 'K',
};
const toCelsius = { C: (v) => v, F: (v) => ((v - 32) * 5) / 9, K: (v) => v - 273.15 };
const fromCelsius = { C: (v) => v, F: (v) => (v * 9) / 5 + 32, K: (v) => v + 273.15 };

const UNIT = String.raw`(°?[a-z/]+)`;
const NUMBER = String.raw`(-?\d[\d,]*(?:\.\d+)?|-?\.\d+)`;
const CONVERSION_PATTERNS = [
  // "convert 5 km to miles", "5 km in miles", "5km = ? m"
  new RegExp(String.raw`${NUMBER}\s*${UNIT}\s*(?:to|in|into|=\s*\?*\s*|as)\s*${UNIT}`, 'i'),
];
// "how many feet in 3 meters"
// "how many seconds are there in 3 hours" is the same question.
const HOW_MANY = new RegExp(String.raw`how\s+many\s+${UNIT}\s+(?:are\s+(?:there\s+)?)?(?:in|is|make)\s+${NUMBER}\s*${UNIT}`, 'i');

/** Exact unit conversion, or null when the message is not one the table covers. */
export function convertUnits(message) {
  const text = String(message || '').toLowerCase().slice(0, 300);
  let amount;
  let from;
  let to;
  const direct = CONVERSION_PATTERNS.map((p) => text.match(p)).find(Boolean);
  if (direct) [, amount, from, to] = direct;
  else {
    const howMany = text.match(HOW_MANY);
    if (!howMany) return null;
    [, to, amount, from] = howMany;
  }
  const value = Number(String(amount).replace(/,/g, ''));
  if (!Number.isFinite(value)) return null;
  from = from.replace(/\.$/, '');
  to = to.replace(/[.?]$/, '');
  if (TEMPERATURE[from] && TEMPERATURE[to]) {
    const a = TEMPERATURE[from];
    const b = TEMPERATURE[to];
    const result = fromCelsius[b](toCelsius[a](value));
    return { kind: 'conversion', input: `${formatNumber(value)} °${a}`, result, text: `${formatNumber(value)} °${a} = ${formatNumber(result)} °${b}` };
  }
  const a = UNITS[from];
  const b = UNITS[to];
  if (!a || !b || a.dimension !== b.dimension) return null;
  const result = (value * a.factor) / b.factor;
  return {
    kind: 'conversion',
    input: `${formatNumber(value)} ${from}`,
    result,
    text: `${formatNumber(value)} ${from} = ${formatNumber(result)} ${to}`,
  };
}

const PERCENT_OF = /(-?\d[\d,]*(?:\.\d+)?)\s*(?:%|percent)\s+of\s+(-?\d[\d,]*(?:\.\d+)?)/i;
// Leading words that may precede an expression: "what is 2+2", "calculate 15*4", "solve (3+4)^2".
const LEAD = /^(?:please\s+)?(?:what(?:'s| is)|calculate|compute|evaluate|solve|find|how much is)\s+/i;

/**
 * Compute what the message asks, when it is plain arithmetic, a percentage or a unit conversion.
 * `pure` is true when the message is nothing but the expression, so the result can be returned directly.
 */
export function computeDeterministic(message) {
  const text = String(message || '').trim();
  if (!text || text.length > 300) return null;
  const conversion = convertUnits(text);
  if (conversion) return { ...conversion, pure: false };
  const percent = text.match(PERCENT_OF);
  if (percent) {
    const p = Number(percent[1].replace(/,/g, ''));
    const of = Number(percent[2].replace(/,/g, ''));
    const result = (p / 100) * of;
    return {
      kind: 'calculation',
      expression: `${formatNumber(p)}% of ${formatNumber(of)}`,
      result,
      text: `${formatNumber(p)}% of ${formatNumber(of)} = ${formatNumber(result)}`,
      pure: /^(?:what(?:'s| is)\s+)?[\d.,]+\s*(?:%|percent)\s+of\s+[\d.,]+\s*\??$/i.test(text),
    };
  }
  const stripped = text.replace(LEAD, '').replace(/[?=\s]+$/, '');
  // An expression needs an operator or a function; a bare number is not a calculation.
  if (!/[+\-*/^%×÷]|\b(?:sqrt|abs|log|ln|sin|cos|tan|round|floor|ceil)\s*\(/.test(stripped))
    return null;
  const value = evaluateExpression(stripped);
  if (value === null) return null;
  return {
    kind: 'calculation',
    expression: stripped,
    result: value,
    text: `${stripped} = ${formatNumber(value)}`,
    pure: true,
  };
}
