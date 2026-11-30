/**
 * A small JSON-Schema subset validator (type, required, properties, additionalProperties:false, items, enum, const,
 * minimum/maximum, minLength/maxLength, minItems/maxItems, pattern). Used to validate entity JSON, resolutions,
 * plans and tool arguments before anything acts on them. Dependency-free and synchronous.
 */
const typeOf = (value) => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
};
const matchesType = (value, type) => {
  const actual = typeOf(value);
  if (type === 'number') return actual === 'number' || actual === 'integer';
  return actual === type;
};

/**
 * @param {*} value
 * @param {object} schema
 * @returns {{valid:boolean, errors:string[]}}
 */
export function validate(value, schema, path = '') {
  const errors = [];
  const at = (suffix) => (path ? `${path}${suffix}` : suffix.replace(/^\./, ''));
  const check = (v, s, p) => {
    if (!s || typeof s !== 'object') return;
    const here = p || '(root)';
    if (s.type) {
      const types = Array.isArray(s.type) ? s.type : [s.type];
      if (!types.some((t) => matchesType(v, t))) {
        errors.push(`${here}: expected ${types.join('|')}, got ${typeOf(v)}`);
        return;
      }
    }
    if (v === null || v === undefined) return;
    if (s.const !== undefined && v !== s.const)
      errors.push(`${here}: must equal ${JSON.stringify(s.const)}`);
    if (s.enum && !s.enum.includes(v)) errors.push(`${here}: must be one of ${s.enum.join(', ')}`);
    if (typeof v === 'number') {
      if (s.minimum !== undefined && v < s.minimum)
        errors.push(`${here}: below minimum ${s.minimum}`);
      if (s.maximum !== undefined && v > s.maximum)
        errors.push(`${here}: above maximum ${s.maximum}`);
    }
    if (typeof v === 'string') {
      if (s.minLength !== undefined && v.length < s.minLength)
        errors.push(`${here}: shorter than ${s.minLength}`);
      if (s.maxLength !== undefined && v.length > s.maxLength)
        errors.push(`${here}: longer than ${s.maxLength}`);
      if (s.pattern && !new RegExp(s.pattern, 'u').test(v))
        errors.push(`${here}: does not match ${s.pattern}`);
    }
    if (Array.isArray(v)) {
      if (s.minItems !== undefined && v.length < s.minItems)
        errors.push(`${here}: fewer than ${s.minItems} items`);
      if (s.maxItems !== undefined && v.length > s.maxItems)
        errors.push(`${here}: more than ${s.maxItems} items`);
      if (s.items) v.forEach((item, i) => check(item, s.items, `${p}[${i}]`));
    }
    if (typeOf(v) === 'object') {
      for (const key of s.required || [])
        if (v[key] === undefined) errors.push(`${p ? `${p}.` : ''}${key}: is required`);
      for (const [key, sub] of Object.entries(s.properties || {}))
        if (v[key] !== undefined) check(v[key], sub, p ? `${p}.${key}` : key);
      if (s.additionalProperties === false)
        for (const key of Object.keys(v))
          if (!s.properties?.[key]) errors.push(`${p ? `${p}.` : ''}${key}: is not allowed`);
    }
  };
  check(value, schema, at(''));
  return { valid: errors.length === 0, errors };
}

/** Throwing variant for internal contracts. */
export function assertValid(value, schema, label = 'value') {
  const result = validate(value, schema);
  if (!result.valid) {
    const error = new Error(`Invalid ${label}: ${result.errors.slice(0, 5).join('; ')}`);
    error.code = 'CONTEXT_SCHEMA_INVALID';
    error.errors = result.errors;
    throw error;
  }
  return value;
}
