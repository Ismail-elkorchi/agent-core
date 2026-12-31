import { parseJsonObject, parseJsonValue, type JsonObject, type JsonValue } from '@agent-core/json';
import { hashJson } from '@agent-core/persistence';
import * as z from 'zod';

export interface JsonSchemaValidationIssue { readonly message: string }
export type JsonSchemaValidator = (value: JsonValue) => readonly JsonSchemaValidationIssue[] | undefined;
const contracts = new WeakMap<z.core.$ZodType, JsonObject>();
const limits = { maxDepth: 64, maxCollectionEntries: 50_000, maxStringBytes: 1_000_000, maxTotalBytes: 4_000_000 };

/** Compile the exact owned JSON Schema with an author-supplied, synchronous validator. */
export function defineJsonSchema(schema: unknown, compileValidator: (schema: JsonObject) => JsonSchemaValidator): z.ZodType<JsonValue> {
  const owned = parseJsonObject(schema, limits);
  rewriteReferences(owned, ''); // Reject unbound schema resources before compilation.
  const validate = compileValidator(owned);
  if (typeof validate !== 'function') throw new TypeError('JSON Schema compiler must return a synchronous validator.');
  const validator = z.unknown().nonoptional().superRefine((value, context) => {
    let json: JsonValue;
    try { json = parseJsonValue(value); }
    catch { context.addIssue({ code: 'custom', message: 'Value must be JSON.' }); return; }
    const issues = validate(json);
    if (issues !== undefined && !Array.isArray(issues)) throw new TypeError('JSON Schema validation must return synchronous issues or undefined.');
    const validatedIssues: readonly JsonSchemaValidationIssue[] = issues ?? [];
    for (const issue of validatedIssues) {
      if (typeof issue.message !== 'string') throw new TypeError('JSON Schema validation issues require a message.');
      context.addIssue({ code: 'custom', message: issue.message });
    }
  });
  contracts.set(validator, owned);
  // The refinement establishes JSON ownership and delegates every schema assertion
  // to the validator compiled from that same captured schema. No transformations.
  return validator as z.ZodType<JsonValue>;
}

export function registeredJsonSchema(schema: z.core.$ZodType): JsonObject | undefined { return contracts.get(schema); }

/** Preserve an owned schema's local references when embedding it at a JSON path. */
export function embedJsonSchema(schema: JsonObject, path: readonly string[]): JsonObject {
  const segments: readonly string[] = path;
  if (!Array.isArray(path) || path.length > 64 || path.some(segment => typeof segment !== 'string'))
    throw new TypeError('JSON Schema embedding requires a bounded path of property names.');
  const prefix = segments.map(segment => `/${segment.replaceAll('~', '~0').replaceAll('/', '~1')}`).join('');
  return parseJsonObject(rewriteReferences(parseJsonObject(schema, limits), prefix), limits);
}

/** One exporter for Zod contracts and exact externally compiled schema resources. */
export function exportToolJsonSchema(schema: z.ZodType, normalizeDefaults: boolean): Record<string, unknown> {
  const owned = contracts.get(schema);
  if (owned) return { ...owned };
  const external = new Map<string, JsonObject>();
  const result = { ...z.toJSONSchema(schema, { io: 'output', reused: 'ref', override(context) {
    const contract = contracts.get(context.zodSchema);
    if (!contract) return;
    const name = `external_${hashJson(contract)}`;
    external.set(name, contract);
    for (const key of Object.keys(context.jsonSchema)) Reflect.deleteProperty(context.jsonSchema, key);
    context.jsonSchema.$ref = `#/$defs/${name}`;
  } }) };
  delete result.$schema;
  const output = normalizeDefaults ? normalizeJsonSchema(result) : result;
  if (!object(output)) throw new TypeError('Tool schema export must produce an object.');
  if (external.size) {
    const defs: Record<string, unknown> = object(output.$defs) ? { ...output.$defs } : {};
    for (const [name, contract] of external) {
      if (Object.hasOwn(defs, name)) throw new TypeError('JSON Schema definition identity collision.');
      defs[name] = embedJsonSchema(contract, ['$defs', name]);
    }
    output.$defs = defs;
  }
  return output;
}

const maps = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);
const children = new Set(['additionalProperties', 'unevaluatedProperties', 'items', 'additionalItems', 'contains', 'propertyNames', 'not', 'if', 'then', 'else', 'unevaluatedItems', 'contentSchema']);
const alternatives = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems']);
/** Rebase schema references only; literal const/enum/default/example data is untouched. */
function rewriteReferences(schema: JsonObject, prefix: string): JsonObject {
  const output: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === '$schema' && value !== 'https://json-schema.org/draft/2020-12/schema')
      throw new TypeError('Portable external JSON Schema must use draft 2020-12.');
    if (['$id', '$anchor', '$dynamicAnchor', '$dynamicRef', '$recursiveRef', '$recursiveAnchor'].includes(key))
      throw new TypeError('Portable external JSON Schema supports local pointer references without separate resources or dynamic anchors.');
    if (key === '$ref') {
      if (typeof value !== 'string' || (value !== '#' && !value.startsWith('#/')))
        throw new TypeError('Portable external JSON Schema references must be local JSON pointers.');
      output[key] = `#${prefix}${value.slice(1)}`;
    } else if (maps.has(key) && object(value)) {
      output[key] = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, schemaChild(child, prefix)]));
    } else if (children.has(key)) output[key] = schemaChild(value, prefix);
    else if (alternatives.has(key) && Array.isArray(value)) {
      const values: readonly JsonValue[] = value;
      output[key] = values.map(child => schemaChild(child, prefix));
    }
    else output[key] = value;
  }
  return output;
}
function schemaChild(value: JsonValue, prefix: string): JsonValue {
  return object(value) ? rewriteReferences(value, prefix) : value;
}
function normalizeJsonSchema(value: unknown, root: unknown = value): unknown {
  if (!object(value)) return value;
  const normalized = Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (maps.has(key) && object(item))
      return [key, Object.fromEntries(Object.entries(item).map(([name, child]) => [name, normalizeJsonSchema(child, root)]))];
    if (children.has(key)) return [key, normalizeJsonSchema(item, root)];
    if (alternatives.has(key) && Array.isArray(item)) return [key, item.map(child => normalizeJsonSchema(child, root))];
    return [key, item];
  }));
  const properties = normalized.properties;
  if (object(properties) && Array.isArray(normalized.required)) {
    const required = normalized.required.filter((item): item is string => typeof item === 'string' &&
      !schemaHasDefault(properties[item], root));
    if (required.length > 0) normalized.required = required;
    else delete normalized.required;
  }
  return normalized;
}
/** Resolve only schema references; defaults and examples remain untouched literal JSON. */
function schemaHasDefault(value: unknown, root: unknown): boolean {
  const visited = new Set<string>();
  while (object(value)) {
    if (Object.hasOwn(value, 'default')) return true;
    const ref = value.$ref;
    if (typeof ref !== 'string' || !ref.startsWith('#/') || visited.has(ref)) return false;
    visited.add(ref);
    let resolved: unknown = root;
    for (const part of ref.slice(2).split('/')) {
      if (!object(resolved)) return false;
      resolved = resolved[part.replaceAll('~1', '/').replaceAll('~0', '~')];
    }
    value = resolved;
  }
  return false;
}
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}


/** Remove presentation-only metadata and deduplicate local definitions for model-facing schemas. */
export function compactToolJsonSchema(schema: JsonObject): JsonObject {
  const clone = (node: JsonValue): JsonValue => {
    if (Array.isArray(node)) return node.map(clone);
    if (node === null || typeof node !== 'object') return node;
    const output: Record<string, JsonValue> = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === 'readOnly') continue;
      if (key === 'maximum' && value === Number.MAX_SAFE_INTEGER) continue;
      output[key] = clone(value);
    }
    return output;
  };
  const rootValue = clone(schema);
  const root = rootValue as Record<string, JsonValue>;
  const definitionRecord = root.$defs;
  if (definitionRecord === undefined || definitionRecord === null || typeof definitionRecord !== 'object' || Array.isArray(definitionRecord))
    return parseJsonObject(rootValue, limits);
  delete root.$defs;
  const definitions = definitionRecord as Record<string, JsonValue>;
  const alias = new Map<string, string>();
  const canonicalByContent = new Map<string, string>();
  for (const [name, definition] of Object.entries(definitions)) {
    const key = JSON.stringify(definition);
    const canonical = canonicalByContent.get(key) ?? name;
    if (!canonicalByContent.has(key)) canonicalByContent.set(key, name);
    alias.set(name, canonical);
  }
  const pointerTarget = (value: JsonValue): string | undefined => {
    if (typeof value !== 'string' || !value.startsWith('#/$defs/')) return undefined;
    return value.slice('#/$defs/'.length).replaceAll('~1', '/').replaceAll('~0', '~');
  };
  const used = new Set<string>();
  const scan = (node: JsonValue, seen: Set<string>): void => {
    if (Array.isArray(node)) {
      for (const item of node as JsonValue[]) scan(item, seen);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (key === '$ref') {
        const target = pointerTarget(value);
        const canonical = target === undefined ? undefined : alias.get(target) ?? target;
        if (canonical === undefined || seen.has(canonical)) continue;
        seen.add(canonical);
        const definition = definitions[target ?? canonical] ?? definitions[canonical];
        if (definition !== undefined) {
          used.add(canonical);
          scan(definition, seen);
        }
      } else scan(value, seen);
    }
  };
  scan(rootValue, new Set());
  const names = new Map<string, string>();
  let index = 0;
  for (const name of Object.keys(definitions))
    if (alias.get(name) === name && used.has(name)) names.set(name, `d${String(index++)}`);
  const rewrite = (node: JsonValue): JsonValue => {
    if (Array.isArray(node)) return node.map(rewrite);
    if (node === null || typeof node !== 'object') return node;
    const output: Record<string, JsonValue> = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === '$ref') {
        const target = pointerTarget(value);
        const canonical = target === undefined ? undefined : alias.get(target) ?? target;
        const short = canonical === undefined ? undefined : names.get(canonical);
        output[key] = short === undefined ? value : `#/$defs/${short}`;
      } else output[key] = rewrite(value);
    }
    return output;
  };
  const result = rewrite(rootValue) as Record<string, JsonValue>;
  const nextDefinitions: Record<string, JsonValue> = {};
  for (const [name, short] of names) nextDefinitions[short] = rewrite(definitions[name] as JsonValue);
  if (Object.keys(nextDefinitions).length > 0) result.$defs = nextDefinitions;
  return parseJsonObject(result, limits);
}
