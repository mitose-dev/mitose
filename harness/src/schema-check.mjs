// A small JSON Schema interpreter for suites/schema.json, with error messages that name
// the field. It supports only the keywords listed below and throws on any other, so the
// schema cannot use a keyword that would be silently ignored.

const ANNOTATIONS = new Set(['$schema', '$id', 'title', 'description', '$comment', 'x-message']);
const KEYWORDS = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'propertyNames', 'enum', 'const',
  'pattern', 'minLength', 'items', 'minItems', 'uniqueItems', 'minimum', '$ref', '$defs',
]);

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
const matchesType = (v, t) => t === 'number' ? typeof v === 'number' : t === 'integer' ? Number.isInteger(v) : typeOf(v) === t;
const show = (v) => JSON.stringify(v);

/** Formats a JSON path: ['arms', 'mitose', 'env'] -> arms.mitose.env, [..., 3] -> run.args[3]. */
export function formatPath(path) {
  let out = '';
  for (const p of path) {
    if (typeof p === 'number') out += `[${p}]`;
    else if (/^[A-Za-z_$][\w$-]*$/.test(p)) out += out ? `.${p}` : p;
    else out += `[${show(p)}]`;
  }
  return out || '(root)';
}

/** Throws if any subschema, reached or not, uses a keyword this interpreter does not support. */
export function lintSchema(root) {
  const visit = (schema, where) => {
    if (typeof schema !== 'object' || schema === null) return;
    for (const k of Object.keys(schema)) {
      if (!KEYWORDS.has(k) && !ANNOTATIONS.has(k)) throw new Error(`schema: unsupported keyword "${k}" at ${where}`);
    }
    for (const [k, sub] of Object.entries(schema.properties ?? {})) visit(sub, `${where}/properties/${k}`);
    for (const [k, sub] of Object.entries(schema.$defs ?? {})) visit(sub, `${where}/$defs/${k}`);
    if (typeof schema.additionalProperties === 'object') visit(schema.additionalProperties, `${where}/additionalProperties`);
    if (schema.items) visit(schema.items, `${where}/items`);
    if (schema.propertyNames) {
      for (const k of Object.keys(schema.propertyNames)) {
        if (k !== 'pattern' && k !== 'x-message') throw new Error(`schema: unsupported propertyNames keyword "${k}" at ${where}`);
      }
    }
  };
  visit(root, '#');
}

export function checkSchema(root, value) {
  const errors = [];
  const err = (path, message) => errors.push({ path: formatPath(path), message });

  const resolve = (ref) => {
    if (!ref.startsWith('#/')) throw new Error(`schema: only local $ref is supported, got ${ref}`);
    let node = root;
    for (const part of ref.slice(2).split('/')) node = node?.[part];
    if (!node) throw new Error(`schema: unresolved $ref ${ref}`);
    return node;
  };

  const walk = (schema, v, path) => {
    for (const k of Object.keys(schema)) {
      if (!KEYWORDS.has(k) && !ANNOTATIONS.has(k)) throw new Error(`schema: unsupported keyword "${k}" at ${formatPath(path)}`);
    }
    if (schema.$ref) return walk(resolve(schema.$ref), v, path);
    const custom = schema['x-message'];

    if (schema.type) {
      const types = [].concat(schema.type);
      if (!types.some((t) => matchesType(v, t))) return err(path, `expected ${types.join(' or ')}, got ${typeOf(v)}`);
    }
    if (schema.enum && !schema.enum.some((e) => e === v)) return err(path, `must be one of ${schema.enum.map(show).join(', ')}, got ${show(v)}`);
    if ('const' in schema && schema.const !== v) return err(path, `must be ${show(schema.const)}`);

    if (typeof v === 'string') {
      if (schema.minLength != null && v.length < schema.minLength) return err(path, schema.minLength === 1 ? 'must not be empty' : `must be at least ${schema.minLength} characters`);
      if (schema.pattern && !new RegExp(schema.pattern, 'u').test(v)) {
        const detail = path.at(-1) === 'commit' && /^[0-9a-f]+$/.test(v) ? ` (got ${v.length} characters)` : ` (got ${show(v)})`;
        return err(path, `${custom ?? `must match ${schema.pattern}`}${detail}`);
      }
    }
    if (typeof v === 'number' && schema.minimum != null && v < schema.minimum) return err(path, `must be at least ${schema.minimum}, got ${v}`);

    if (Array.isArray(v)) {
      if (schema.minItems != null && v.length < schema.minItems) return err(path, schema.minItems === 1 ? 'must not be empty' : `must have at least ${schema.minItems} items`);
      if (schema.uniqueItems) {
        const seen = new Set();
        v.forEach((x, i) => { const key = show(x); if (seen.has(key)) err([...path, i], `duplicate of an earlier item (${key})`); seen.add(key); });
      }
      if (schema.items) v.forEach((x, i) => walk(schema.items, x, [...path, i]));
    }

    if (typeOf(v) === 'object') {
      const props = schema.properties ?? {};
      for (const r of schema.required ?? []) if (!(r in v)) err([...path, r], 'is required');
      for (const [k, x] of Object.entries(v)) {
        if (schema.propertyNames) {
          const pn = schema.propertyNames;
          if (pn.pattern && !new RegExp(pn.pattern, 'u').test(k)) { err([...path, k], `invalid name ${show(k)}: ${pn['x-message'] ?? `must match ${pn.pattern}`}`); continue; }
        }
        if (k in props) walk(props[k], x, [...path, k]);
        else if (schema.additionalProperties === false) {
          const allowed = Object.keys(props).filter((p) => p !== '$schema');
          err([...path, k], `unknown key${allowed.length ? ` (allowed: ${allowed.join(', ')})` : ''}`);
        } else if (typeof schema.additionalProperties === 'object') walk(schema.additionalProperties, x, [...path, k]);
      }
    }
  };

  walk(root, value, []);
  return errors;
}
