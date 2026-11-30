/**
 * @module toolExecution/validation/SchemaValidator
 * @description High-performance, zero-dependency Zod/Pydantic-compatible strict
 * schema validation engine with compiled validator caching and JSON Schema export.
 */

import { SchemaValidationError } from '../errors/ToolErrors.js';

const DANGEROUS_PATH_CHARS = /[<>"|?*\x00-\x1F]/;
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_PATH = /^\\\\[A-Za-z0-9_.-]+\\[A-Za-z0-9$_.-]+/;
const PATH_TRAVERSAL = /(^|[\\/])\.\.($|[\\/])/;
const RESERVED_DOS_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..+)?$/i;

export function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}

/**
 * Validate a Windows file-system path with strict security rules.
 *
 * @param {*} p
 * @param {Object} [options]
 * @param {boolean} [options.allowUnc=false]
 * @param {number} [options.maxLength=4096]
 * @returns {{ valid: boolean, error?: string }}
 */
export function validateWindowsPath(p, { allowUnc = false, maxLength = 4096 } = {}) {
  if (typeof p !== 'string') {
    return { valid: false, error: 'Path must be a string' };
  }
  if (p.trim().length === 0) {
    return { valid: false, error: 'Path must not be empty' };
  }
  if (p.length > maxLength) {
    return { valid: false, error: `Path exceeds maximum length of ${maxLength} characters` };
  }
  if (DANGEROUS_PATH_CHARS.test(p)) {
    return { valid: false, error: 'Path contains dangerous or control characters' };
  }
  if (PATH_TRAVERSAL.test(p)) {
    return { valid: false, error: 'Path contains disallowed traversal (..)' };
  }
  const isDrive = WINDOWS_DRIVE_PATH.test(p);
  const isUnc = WINDOWS_UNC_PATH.test(p);
  if (!isDrive && !(allowUnc && isUnc)) {
    return {
      valid: false,
      error: allowUnc
        ? 'Path must be an absolute Windows drive or UNC path'
        : 'Path must be an absolute Windows drive path (e.g. C:\\...)',
    };
  }
  // Reject NTFS Alternate Data Streams (colon after drive prefix)
  if (isDrive && p.slice(2).includes(':')) {
    return { valid: false, error: 'Path contains disallowed alternate data stream (:)' };
  }
  const segments = p.split(/[\\/]/).filter(Boolean);
  for (let i = isDrive ? 1 : 2; i < segments.length; i++) {
    const seg = segments[i];
    if (/[. ]$/.test(seg) || RESERVED_DOS_NAME.test(seg)) {
      return { valid: false, error: `Path contains reserved or invalid segment '${seg}'` };
    }
  }
  return { valid: true };
}

// ---------------------------------------------------------------------------
// Zod-compatible Schema Classes
// ---------------------------------------------------------------------------

export class ZodType {
  constructor(typeName) {
    this._type = typeName;
    this._optional = false;
    this._nullable = false;
    this._hasDefault = false;
    this._defaultValue = undefined;
    this._description = undefined;
    this._refinements = [];
  }

  _clone() {
    const copy = Object.create(Object.getPrototypeOf(this));
    Object.assign(copy, this);
    copy._refinements = [...this._refinements];
    return copy;
  }

  optional() {
    const c = this._clone();
    c._optional = true;
    return c;
  }

  nullable() {
    const c = this._clone();
    c._nullable = true;
    return c;
  }

  default(val) {
    const c = this._clone();
    c._optional = true;
    c._hasDefault = true;
    c._defaultValue = val;
    return c;
  }

  describe(text) {
    const c = this._clone();
    c._description = String(text);
    return c;
  }

  refine(predicate, message = 'Custom refinement failed') {
    const c = this._clone();
    c._refinements.push({ predicate, message });
    return c;
  }

  safeParse(value, path = '') {
    const fieldName = path || 'value';
    if (value === undefined) {
      if (this._hasDefault) {
        const def =
          typeof this._defaultValue === 'function'
            ? this._defaultValue()
            : structuredClone(this._defaultValue);
        return { success: true, valid: true, data: def, errors: [] };
      }
      if (this._optional) {
        return { success: true, valid: true, data: undefined, errors: [] };
      }
      return {
        success: false,
        valid: false,
        errors: [{ field: fieldName, code: 'REQUIRED', message: `${fieldName} is required` }],
      };
    }
    if (value === null) {
      if (this._nullable) {
        return { success: true, valid: true, data: null, errors: [] };
      }
      return {
        success: false,
        valid: false,
        errors: [
          {
            field: fieldName,
            code: this._optional ? 'INVALID_TYPE' : 'REQUIRED',
            message: `${fieldName} cannot be null`,
          },
        ],
      };
    }

    const result = this._validateInner(value, fieldName);
    if (!result.valid) {
      return { success: false, valid: false, errors: result.errors };
    }

    for (const ref of this._refinements) {
      let ok = false;
      try {
        ok = Boolean(ref.predicate(result.data));
      } catch {
        ok = false;
      }
      if (!ok) {
        return {
          success: false,
          valid: false,
          errors: [{ field: fieldName, code: 'CUSTOM_REFINEMENT', message: ref.message }],
        };
      }
    }

    return { success: true, valid: true, data: result.data, errors: [] };
  }

  parse(value, path = '') {
    const res = this.safeParse(value, path);
    if (!res.success) {
      const msg = res.errors.map((e) => `${e.field}: ${e.message}`).join('; ');
      throw new SchemaValidationError(res.errors, `Schema validation failed: ${msg}`);
    }
    return res.data;
  }

  _validateInner(value) {
    return { valid: true, data: value, errors: [] };
  }

  toJSONSchema() {
    const base = this._toInnerJSONSchema();
    if (this._description) base.description = this._description;
    if (this._hasDefault) base.default = this._defaultValue;
    return base;
  }

  _toInnerJSONSchema() {
    return {};
  }
}

class ZodString extends ZodType {
  constructor() {
    super('string');
    this._minLength = undefined;
    this._maxLength = 65536;
    this._pattern = undefined;
    this._patternSource = undefined;
    this._trim = false;
    this._rejectNullByte = true;
  }

  min(n) {
    const c = this._clone();
    c._minLength = n;
    return c;
  }

  max(n) {
    const c = this._clone();
    c._maxLength = n;
    return c;
  }

  length(n) {
    const c = this._clone();
    c._minLength = n;
    c._maxLength = n;
    return c;
  }

  nonempty() {
    return this.min(1);
  }

  trim() {
    const c = this._clone();
    c._trim = true;
    return c;
  }

  regex(re) {
    const c = this._clone();
    c._pattern = re instanceof RegExp ? re : new RegExp(re);
    c._patternSource = c._pattern.source;
    return c;
  }

  _validateInner(value, field) {
    if (typeof value !== 'string') {
      return {
        valid: false,
        errors: [{ field, code: 'INVALID_TYPE', message: `${field} must be a string` }],
      };
    }
    const str = this._trim ? value.trim() : value;
    const errors = [];
    if (this._rejectNullByte && str.includes('\0')) {
      errors.push({
        field,
        code: 'INVALID_STRING',
        message: `${field} must not contain null bytes`,
      });
    }
    if (this._minLength !== undefined && str.length < this._minLength) {
      errors.push({
        field,
        code: 'TOO_SMALL',
        message: `${field} must be at least ${this._minLength} characters`,
      });
    }
    if (this._maxLength !== undefined && str.length > this._maxLength) {
      errors.push({
        field,
        code: 'TOO_BIG',
        message: `${field} must be at most ${this._maxLength} characters`,
      });
    }
    if (this._pattern && !this._pattern.test(str)) {
      errors.push({
        field,
        code: 'INVALID_PATTERN',
        message: `${field} must match pattern ${this._patternSource}`,
      });
    }
    return errors.length ? { valid: false, errors } : { valid: true, data: str, errors: [] };
  }

  _toInnerJSONSchema() {
    const s = { type: 'string' };
    if (this._minLength !== undefined) s.minLength = this._minLength;
    if (this._maxLength !== undefined) s.maxLength = this._maxLength;
    if (this._patternSource !== undefined) s.pattern = this._patternSource;
    return s;
  }
}

class ZodNumber extends ZodType {
  constructor() {
    super('number');
    this._min = undefined;
    this._max = undefined;
    this._integer = false;
  }

  min(n) {
    const c = this._clone();
    c._min = n;
    return c;
  }

  max(n) {
    const c = this._clone();
    c._max = n;
    return c;
  }

  int() {
    const c = this._clone();
    c._integer = true;
    return c;
  }

  positive() {
    return this.min(Number.EPSILON);
  }

  nonnegative() {
    return this.min(0);
  }

  _validateInner(value, field) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return {
        valid: false,
        errors: [{ field, code: 'INVALID_TYPE', message: `${field} must be a finite number` }],
      };
    }
    const errors = [];
    if (this._integer && !Number.isInteger(value)) {
      errors.push({ field, code: 'INVALID_TYPE', message: `${field} must be an integer` });
    }
    if (this._min !== undefined && value < this._min) {
      errors.push({
        field,
        code: 'TOO_SMALL',
        message: `${field} must be at least ${this._min}`,
      });
    }
    if (this._max !== undefined && value > this._max) {
      errors.push({
        field,
        code: 'TOO_BIG',
        message: `${field} must be at most ${this._max}`,
      });
    }
    return errors.length ? { valid: false, errors } : { valid: true, data: value, errors: [] };
  }

  _toInnerJSONSchema() {
    const s = { type: this._integer ? 'integer' : 'number' };
    if (this._min !== undefined) s.minimum = this._min;
    if (this._max !== undefined) s.maximum = this._max;
    return s;
  }
}

class ZodBoolean extends ZodType {
  constructor() {
    super('boolean');
  }

  _validateInner(value, field) {
    if (typeof value !== 'boolean') {
      return {
        valid: false,
        errors: [{ field, code: 'INVALID_TYPE', message: `${field} must be a boolean` }],
      };
    }
    return { valid: true, data: value, errors: [] };
  }

  _toInnerJSONSchema() {
    return { type: 'boolean' };
  }
}

class ZodEnum extends ZodType {
  constructor(values) {
    super('enum');
    if (!Array.isArray(values) || values.length === 0) {
      throw new Error('ZodEnum requires a non-empty array of allowed values');
    }
    this._values = [...values];
  }

  _validateInner(value, field) {
    if (!this._values.includes(value)) {
      const allowed = this._values.map((v) => JSON.stringify(v)).join(', ');
      return {
        valid: false,
        errors: [
          {
            field,
            code: 'INVALID_ENUM_VALUE',
            message: `${field} must be one of [${allowed}]`,
          },
        ],
      };
    }
    return { valid: true, data: value, errors: [] };
  }

  _toInnerJSONSchema() {
    return { type: 'string', enum: [...this._values] };
  }
}

class ZodLiteral extends ZodType {
  constructor(expected) {
    super('literal');
    this._expected = expected;
  }

  _validateInner(value, field) {
    if (value !== this._expected) {
      return {
        valid: false,
        errors: [
          {
            field,
            code: 'INVALID_LITERAL',
            message: `${field} must equal ${JSON.stringify(this._expected)}`,
          },
        ],
      };
    }
    return { valid: true, data: value, errors: [] };
  }

  _toInnerJSONSchema() {
    return { const: this._expected };
  }
}

class ZodPath extends ZodType {
  constructor(options = {}) {
    super('path');
    this._allowUnc = Boolean(options.allowUnc);
    this._maxLength = options.maxLength || 4096;
  }

  _validateInner(value, field) {
    const check = validateWindowsPath(value, {
      allowUnc: this._allowUnc,
      maxLength: this._maxLength,
    });
    if (!check.valid) {
      return {
        valid: false,
        errors: [{ field, code: 'INVALID_PATH', message: check.error }],
      };
    }
    return { valid: true, data: value, errors: [] };
  }

  _toInnerJSONSchema() {
    return {
      type: 'string',
      format: 'windows-path',
      maxLength: this._maxLength,
      description: this._description || 'Absolute Windows path',
    };
  }
}

class ZodArray extends ZodType {
  constructor(itemSchema) {
    super('array');
    this._itemSchema = itemSchema || new ZodAny();
    this._minItems = undefined;
    this._maxItems = 1024;
  }

  min(n) {
    const c = this._clone();
    c._minItems = n;
    return c;
  }

  max(n) {
    const c = this._clone();
    c._maxItems = n;
    return c;
  }

  nonempty() {
    return this.min(1);
  }

  _validateInner(value, field) {
    if (!Array.isArray(value)) {
      return {
        valid: false,
        errors: [{ field, code: 'INVALID_TYPE', message: `${field} must be an array` }],
      };
    }
    const errors = [];
    if (this._minItems !== undefined && value.length < this._minItems) {
      errors.push({
        field,
        code: 'TOO_SMALL',
        message: `${field} must have at least ${this._minItems} items`,
      });
    }
    if (this._maxItems !== undefined && value.length > this._maxItems) {
      errors.push({
        field,
        code: 'TOO_BIG',
        message: `${field} must have at most ${this._maxItems} items`,
      });
    }
    const out = [];
    for (let i = 0; i < value.length; i++) {
      const itemRes = this._itemSchema.safeParse(value[i], `${field}[${i}]`);
      if (!itemRes.success) {
        errors.push(...itemRes.errors);
      } else {
        out.push(itemRes.data);
      }
    }
    return errors.length ? { valid: false, errors } : { valid: true, data: out, errors: [] };
  }

  _toInnerJSONSchema() {
    const s = {
      type: 'array',
      items: this._itemSchema.toJSONSchema(),
    };
    if (this._minItems !== undefined) s.minItems = this._minItems;
    if (this._maxItems !== undefined) s.maxItems = this._maxItems;
    return s;
  }
}

class ZodObject extends ZodType {
  constructor(shape = {}, strict = true) {
    super('object');
    this._shape = { ...shape };
    this._strict = strict;
  }

  _clone() {
    const c = super._clone();
    c._shape = { ...this._shape };
    return c;
  }

  strict() {
    const c = this._clone();
    c._strict = true;
    return c;
  }

  passthrough() {
    const c = this._clone();
    c._strict = false;
    return c;
  }

  extend(extraShape = {}) {
    const c = this._clone();
    c._shape = { ...this._shape, ...extraShape };
    return c;
  }

  partial() {
    const c = this._clone();
    c._shape = Object.fromEntries(
      Object.entries(this._shape).map(([k, v]) => [k, v.optional()]),
    );
    return c;
  }

  get shape() {
    return this._shape;
  }

  _validateInner(value, field) {
    if (!isPlainObject(value)) {
      return {
        valid: false,
        errors: [
          {
            field: field || 'params',
            code: 'INVALID_TYPE',
            message: `${field || 'Parameters'} must be a plain object`,
          },
        ],
      };
    }
    const errors = [];
    const prefix = field && field !== 'params' && field !== 'value' ? `${field}.` : '';

    // Check prototype pollution / unknown keys
    for (const key of Object.keys(value)) {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) {
        errors.push({
          field: `${prefix}${key}`,
          code: 'FORBIDDEN_KEY',
          message: `Forbidden property '${key}'`,
        });
        continue;
      }
      if (this._strict && !Object.hasOwn(this._shape, key)) {
        errors.push({
          field: `${prefix}${key}`,
          code: 'UNRECOGNIZED_KEY',
          message: `Additional property '${key}' is not allowed`,
        });
      }
    }

    const output = {};
    for (const [key, fieldSchema] of Object.entries(this._shape)) {
      const propPath = `${prefix}${key}`;
      const rawVal = Object.hasOwn(value, key) ? value[key] : undefined;
      const res = fieldSchema.safeParse(rawVal, propPath);
      if (!res.success) {
        errors.push(...res.errors);
      } else if (res.data !== undefined) {
        output[key] = res.data;
      }
    }

    if (!this._strict) {
      for (const [key, val] of Object.entries(value)) {
        if (!Object.hasOwn(this._shape, key) && !['__proto__', 'constructor', 'prototype'].includes(key)) {
          output[key] = val;
        }
      }
    }

    return errors.length ? { valid: false, errors } : { valid: true, data: output, errors: [] };
  }

  _toInnerJSONSchema() {
    const properties = {};
    const required = [];
    for (const [key, fieldSchema] of Object.entries(this._shape)) {
      properties[key] = fieldSchema.toJSONSchema();
      if (!fieldSchema._optional) {
        required.push(key);
      }
    }
    return {
      type: 'object',
      properties,
      required,
      additionalProperties: !this._strict,
    };
  }
}

class ZodRecord extends ZodType {
  constructor(valueSchema) {
    super('record');
    this._valueSchema = valueSchema || new ZodAny();
  }

  _validateInner(value, field) {
    if (!isPlainObject(value)) {
      return {
        valid: false,
        errors: [{ field, code: 'INVALID_TYPE', message: `${field} must be a plain object` }],
      };
    }
    const errors = [];
    const output = {};
    for (const [k, v] of Object.entries(value)) {
      if (['__proto__', 'constructor', 'prototype'].includes(k)) {
        errors.push({ field: `${field}.${k}`, code: 'FORBIDDEN_KEY', message: 'Forbidden key' });
        continue;
      }
      const res = this._valueSchema.safeParse(v, `${field}.${k}`);
      if (!res.success) errors.push(...res.errors);
      else output[k] = res.data;
    }
    return errors.length ? { valid: false, errors } : { valid: true, data: output, errors: [] };
  }

  _toInnerJSONSchema() {
    return {
      type: 'object',
      additionalProperties: this._valueSchema.toJSONSchema(),
    };
  }
}

class ZodUnion extends ZodType {
  constructor(options) {
    super('union');
    this._options = options;
  }

  _validateInner(value, field) {
    for (const opt of this._options) {
      const res = opt.safeParse(value, field);
      if (res.success) {
        return { valid: true, data: res.data, errors: [] };
      }
    }
    return {
      valid: false,
      errors: [
        {
          field,
          code: 'INVALID_UNION',
          message: `${field} did not match any allowed union type`,
        },
      ],
    };
  }

  _toInnerJSONSchema() {
    return { anyOf: this._options.map((o) => o.toJSONSchema()) };
  }
}

class ZodAny extends ZodType {
  constructor() {
    super('any');
  }

  _validateInner(value) {
    return { valid: true, data: value, errors: [] };
  }

  _toInnerJSONSchema() {
    return {};
  }
}

/**
 * Zod-compatible schema builder namespace `z`.
 */
export const z = Object.freeze({
  string: () => new ZodString(),
  number: () => new ZodNumber(),
  boolean: () => new ZodBoolean(),
  enum: (values) => new ZodEnum(values),
  literal: (val) => new ZodLiteral(val),
  path: (opts) => new ZodPath(opts),
  array: (itemSchema) => new ZodArray(itemSchema),
  object: (shape, opts = {}) => new ZodObject(shape, opts.strict !== false),
  record: (valSchema) => new ZodRecord(valSchema),
  union: (options) => new ZodUnion(options),
  any: () => new ZodAny(),
  unknown: () => new ZodAny(),
});

// ---------------------------------------------------------------------------
// Schema Compilation & Caching
// ---------------------------------------------------------------------------

const COMPILED_SCHEMA_CACHE = new WeakMap();

/**
 * Convert a declarative field rule (or JSON Schema property rule) into a ZodType instance.
 *
 * @param {Object} rule
 * @returns {ZodType}
 */
function compileFieldRule(rule) {
  if (rule instanceof ZodType) return rule;
  if (!rule || typeof rule !== 'object') return z.any().optional();

  let validator;
  const type = rule.type;

  if (Array.isArray(rule.anyOf) || Array.isArray(rule.oneOf)) {
    const variants = (rule.anyOf || rule.oneOf).map((r) => compileFieldRule({ ...r, required: true }));
    validator = z.union(variants);
  } else if (type === 'enum' || Array.isArray(rule.values) || Array.isArray(rule.enum)) {
    const allowed = rule.values || rule.enum;
    validator = z.enum(allowed);
  } else if (type === 'path' || rule.format === 'windows-path') {
    validator = z.path({ allowUnc: rule.allowUnc, maxLength: rule.maxLength });
  } else if (type === 'string') {
    let s = z.string();
    if (rule.minLength !== undefined) s = s.min(rule.minLength);
    if (rule.maxLength !== undefined) s = s.max(rule.maxLength);
    if (rule.pattern !== undefined) s = s.regex(rule.pattern);
    if (rule.trim) s = s.trim();
    validator = s;
  } else if (type === 'number' || type === 'integer') {
    let n = z.number();
    if (type === 'integer' || rule.integer) n = n.int();
    if (rule.min !== undefined) n = n.min(rule.min);
    if (rule.minimum !== undefined) n = n.min(rule.minimum);
    if (rule.max !== undefined) n = n.max(rule.max);
    if (rule.maximum !== undefined) n = n.max(rule.maximum);
    validator = n;
  } else if (type === 'boolean') {
    validator = z.boolean();
  } else if (type === 'array') {
    const itemRule = rule.itemSchema || rule.items;
    let a = z.array(itemRule ? compileFieldRule({ ...itemRule, required: true }) : z.any());
    if (rule.minItems !== undefined) a = a.min(rule.minItems);
    if (rule.maxItems !== undefined) a = a.max(rule.maxItems);
    validator = a;
  } else if (type === 'object') {
    if (rule.properties && typeof rule.properties === 'object') {
      validator = compileDeclarativeOrJsonSchema(rule);
    } else {
      validator = z.record(z.any());
    }
  } else {
    validator = z.any();
  }

  if (rule.description) validator = validator.describe(rule.description);
  if (rule.nullable) validator = validator.nullable();
  if (rule.default !== undefined) validator = validator.default(rule.default);
  else if (!rule.required) validator = validator.optional();

  return validator;
}

/**
 * Compile a declarative parameter schema (`{ field: { type, required, ... } }`)
 * or a JSON Schema (`{ type: 'object', properties: {...}, required: [...] }`)
 * into a cached `ZodType` validator.
 *
 * @param {Object|ZodType} schema
 * @param {Object} [options]
 * @param {boolean} [options.strict=true]
 * @returns {ZodType}
 */
export function compileDeclarativeOrJsonSchema(schema, { strict = true } = {}) {
  if (schema instanceof ZodType) return schema;
  if (!schema || typeof schema !== 'object') {
    return z.object({}, { strict });
  }

  if (COMPILED_SCHEMA_CACHE.has(schema)) {
    return COMPILED_SCHEMA_CACHE.get(schema);
  }

  let compiled;
  // Detect JSON Schema object format vs Chanakya declarative schema format
  const isJsonSchemaObject =
    schema.type === 'object' &&
    (schema.properties === undefined || isPlainObject(schema.properties)) &&
    !isPlainObject(schema.type);

  if (isJsonSchemaObject) {
    const props = schema.properties || {};
    const reqSet = new Set(Array.isArray(schema.required) ? schema.required : []);
    const shape = {};
    for (const [key, propRule] of Object.entries(props)) {
      shape[key] = compileFieldRule({
        ...propRule,
        required: reqSet.has(key) || propRule?.required === true,
      });
    }
    const isStrict = schema.additionalProperties === undefined ? strict : !schema.additionalProperties;
    compiled = z.object(shape, { strict: isStrict });
  } else {
    const shape = {};
    for (const [key, rule] of Object.entries(schema)) {
      if (rule instanceof ZodType) {
        shape[key] = rule;
      } else {
        shape[key] = compileFieldRule(rule);
      }
    }
    compiled = z.object(shape, { strict });
  }

  COMPILED_SCHEMA_CACHE.set(schema, compiled);
  return compiled;
}

export class SchemaValidator {
  /**
   * Compile and cache any supported schema format.
   *
   * @param {Object|ZodType} schema
   * @param {Object} [options]
   * @returns {ZodType}
   */
  static compile(schema, options = {}) {
    return compileDeclarativeOrJsonSchema(schema, options);
  }

  /**
   * Validate data against a schema without throwing.
   *
   * @param {Object|ZodType} schema
   * @param {*} data
   * @param {Object} [options]
   * @returns {{ valid: boolean, success: boolean, data?: *, errors?: Array<{field: string, code: string, message: string}> }}
   */
  static validate(schema, data, options = {}) {
    const compiled = SchemaValidator.compile(schema, options);
    return compiled.safeParse(data);
  }

  /**
   * Validate data against a schema and throw SchemaValidationError on failure.
   *
   * @param {Object|ZodType} schema
   * @param {*} data
   * @param {Object} [options]
   * @returns {*}
   */
  static parse(schema, data, options = {}) {
    const compiled = SchemaValidator.compile(schema, options);
    return compiled.parse(data);
  }

  /**
   * Convert any schema into standard JSON Schema for LLM tool selection / MCP export.
   *
   * @param {Object|ZodType} schema
   * @returns {Object}
   */
  static toJSONSchema(schema) {
    const compiled = SchemaValidator.compile(schema);
    return compiled.toJSONSchema();
  }
}
