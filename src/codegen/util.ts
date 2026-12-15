import type { OpenApiSchema, BodyProp, OpenApiOperation } from './openapi-types';
import { HTTP_METHODS } from './openapi-types';

/**
 * Resolve an OpenAPI schema to a TypeScript type string.
 * Handles $ref, arrays, primitives, enums, objects, allOf, oneOf, anyOf,
 * inline object literals (up to depth 3), nullable, and OAS 3.1 features
 * (const, type arrays, prefixItems, not, patternProperties).
 */
export function resolveType(
    schema: OpenApiSchema,
    schemas: Record<string, OpenApiSchema> = {},
    depth: number = 0,
    visited: Set<string> = new Set(),
): string {
    let base: string;

    // OAS 3.1: const — literal value
    if (schema.const !== undefined) {
        if (typeof schema.const === 'string') return `"${schema.const}"`;

        if (schema.const === null) return 'null';

        return String(schema.const);
    }

    // OAS 3.1: enum with non-string types (integer enums, mixed enums, type-array enums)
    if (schema.enum && schema.type !== 'string') {
        base = schema.enum.map((v) => {
            if (v === null) return 'null';

            if (typeof v === 'string') return `"${v}"`;

            return String(v);
        }).join(' | ');

        if (schema.nullable) base += ' | null';

        return base;
    }

    // OAS 3.1: type as array (e.g. ["string", "null"])
    if (Array.isArray(schema.type)) {
        const nonNull = schema.type.filter((t: string) => t !== 'null');
        const isNullable = schema.type.includes('null');
        let resolved: string;

        if (nonNull.length === 0) {
            resolved = 'null';
        } else if (nonNull.length === 1) {
            resolved = resolveType({ ...schema, type: nonNull[0], nullable: undefined }, schemas, depth, visited);
        } else {
            resolved = nonNull.map((t: string) =>
                resolveType({ ...schema, type: t, nullable: undefined, enum: undefined }, schemas, depth, visited),
            ).join(' | ');
        }

        if (isNullable && !resolved.includes('null')) {
            resolved += ' | null';
        }

        return resolved;
    }

    // OAS 3.1: prefixItems — tuple types
    if (schema.prefixItems) {
        const tupleTypes = schema.prefixItems.map(s => resolveType(s, schemas, depth, visited));

        if (schema.items && typeof schema.items === 'object') {
            const restType = resolveType(schema.items as OpenApiSchema, schemas, depth, visited);
            base = `[${tupleTypes.join(', ')}, ...${restType}[]]`;
        } else {
            base = `[${tupleTypes.join(', ')}]`;
        }

        if (schema.nullable) base += ' | null';

        return base;
    }

    // OAS 3.1: not — negation (no other type info)
    if (schema.not && !schema.type && !schema.properties && !schema.$ref && !schema.allOf && !schema.oneOf && !schema.anyOf && !schema.enum && schema.const === undefined) {
        base = 'unknown';

        if (schema.nullable) base += ' | null';

        return base;
    }

    if (schema.$ref) {
        base = refToName(schema.$ref);
    } else if (schema.allOf) {
        const parts = schema.allOf.map((s) => {
            if (s.$ref) return refToName(s.$ref);

            if (s.properties) return resolveType(s, schemas, depth, visited);

            return 'unknown';
        });
        base = parts.join(' & ');
    } else if (schema.oneOf || schema.anyOf) {
        const variants = (schema.oneOf || schema.anyOf)!;
        const parts = variants.map(s => resolveType(s, schemas, depth, visited));
        base = parts.join(' | ');
    } else if (schema.type === 'array' && schema.items) {
        const itemType = typeof schema.items === 'boolean' ? 'unknown' : resolveType(schema.items, schemas, depth, visited);

        // Wrap union/intersection types in parens for array
        if (itemType.includes(' | ') || itemType.includes(' & ')) {
            base = `(${itemType})[]`;
        } else {
            base = `${itemType}[]`;
        }
    } else if (schema.type === 'integer' || schema.type === 'number') {
        base = 'number';
    } else if (schema.type === 'boolean') {
        base = 'boolean';
    } else if (schema.type === 'string') {
        if (schema.enum) {
            base = schema.enum.map((v) => {
                if (v === null) return 'null';

                if (typeof v === 'string') return `"${v}"`;

                return String(v);
            }).join(' | ');
        } else {
            base = 'string';
        }
    } else if ((schema.type === 'object' || schema.properties) && schema.properties) {
        if (depth < 3) {
            // Emit inline object literal type
            const innerLines: string[] = ['{'];
            const requiredSet = new Set(schema.required || []);

            for (const [propName, propSchema] of Object.entries(schema.properties)) {
                const propDoc = buildJsDoc(propSchema, '  ');
                innerLines.push(...propDoc);
                const tsType = resolveType(propSchema, schemas, depth + 1, visited);
                const optional = requiredSet.has(propName) ? '' : '?';
                innerLines.push(`  ${emitKey(propName)}${optional}: ${tsType};`);
            }

            // patternProperties inside inline objects
            if (schema.patternProperties) {
                const patternTypes: string[] = [];

                for (const [pattern, patternSchema] of Object.entries(schema.patternProperties)) {
                    const patType = resolveType(patternSchema, schemas, depth + 1, visited);
                    innerLines.push(`  /** Properties matching pattern: ${pattern} */`);
                    patternTypes.push(patType);
                }

                if (patternTypes.length > 0 && !schema.additionalProperties) {
                    const unionType = [...new Set(patternTypes)].join(' | ');
                    innerLines.push(`  [key: string]: ${unionType} | undefined;`);
                }
            }

            // additionalProperties inside inline objects
            if (schema.additionalProperties && schema.additionalProperties !== true) {
                const addType = resolveType(schema.additionalProperties, schemas, depth + 1, visited);
                innerLines.push(`  [key: string]: ${addType} | undefined;`);
            } else if (schema.additionalProperties === true) {
                innerLines.push('  [key: string]: unknown;');
            }

            innerLines.push('}');
            base = innerLines.join('\n');
        } else {
            base = 'Record<string, unknown>';
        }
    } else if (schema.type === 'object') {
        base = 'Record<string, unknown>';
    } else {
        base = 'unknown';
    }

    if (schema.nullable) {
        base += ' | null';
    }

    return base;
}

/**
 * Sanitize a schema name into a valid TypeScript identifier.
 * Dots become double underscores to avoid collisions with names
 * that already contain underscores (e.g. "billing.alert_triggered"
 * vs "billing.alert.triggered"). Other non-identifier characters
 * become single underscores.
 */
export function sanitizeTypeName(name: string): string {
    return name.replace(/\./g, '__').replace(/[^a-zA-Z0-9_$]/g, '_');
}

/**
 * Extract the type name from a JSON $ref string.
 * e.g. "#/components/schemas/Foo" -> "Foo"
 */
export function refToName(ref: string): string {
    return sanitizeTypeName(ref.split('/').pop()!);
}

/**
 * Map an OpenAPI schema to a simple TypeScript type for use in method signatures.
 * Less detailed than resolveType — only handles top-level primitives and $ref.
 */
export function schemaToTsType(schema: OpenApiSchema): string {
    if (schema.type === 'integer' || schema.type === 'number') return 'number';

    if (schema.type === 'boolean') return 'boolean';

    if (schema.type === 'string') return 'string';

    if (schema.$ref) return refToName(schema.$ref);

    return 'unknown';
}

export type EnumValue = string | number | boolean | null;

/**
 * The schema a field really has, for the command map: `$ref` chains followed (the
 * first name kept, as the type's name), and the wrappers specs put around an
 * optional field taken off: `type: [X, 'null']`, `anyOf`/`oneOf` with one
 * non-null member (FastAPI's optional fields), and a one-member `allOf`.
 *
 * `seen` holds the schemas already met on this path, and is shared with the
 * `items` recursion in fieldType / fieldEnum: meeting one again is a cycle
 * (`Tree: { type: array, items: { $ref: Tree } }`), which ends the walk.
 */
function unwrapField(
    schema: OpenApiSchema,
    schemas: Record<string, OpenApiSchema>,
    seen: Set<OpenApiSchema>,
): { schema: OpenApiSchema; refName?: string; cycle: boolean } {
    let current = schema;
    let refName: string | undefined;

    for (;;) {
        if (seen.has(current)) return { schema: current, refName, cycle: true };

        seen.add(current);

        if (current.$ref) {
            const target = schemas[current.$ref.split('/').pop()!];

            if (!target) break;

            refName ??= refToName(current.$ref);
            current = target;
            continue;
        }

        const types = current.type as unknown;

        if (Array.isArray(types)) {
            const nonNull = types.filter(t => t !== 'null');

            if (nonNull.length !== 1) break;

            // A copy, so mark the original as seen too (done above).
            current = { ...current, type: nonNull[0] };
            continue;
        }

        const variants = current.anyOf ?? current.oneOf;

        if (variants) {
            const nonNull = variants.filter(v => (v as OpenApiSchema).type !== 'null');

            if (nonNull.length !== 1) break;

            current = nonNull[0] as OpenApiSchema;
            continue;
        }

        if (current.allOf?.length === 1) {
            current = current.allOf[0] as OpenApiSchema;
            continue;
        }

        break;
    }

    return { schema: current, refName, cycle: false };
}

/**
 * A parameter's type for the command map, which agents read to fill in a command:
 * like `schemaToTsType`, but an array is `<item type>[]` (`string[]`, `Pet[]`,
 * `string[][]`) rather than `unknown`, even when it is a named array schema, and a
 * nullable or wrapped field is typed by what it wraps. Other named types keep
 * their name, as does a named array with no item schema (a tuple) or one that
 * contains itself.
 */
export function fieldType(
    schema: OpenApiSchema | undefined,
    schemas: Record<string, OpenApiSchema>,
    seen: Set<OpenApiSchema> = new Set(),
): string {
    if (!schema) return 'unknown';

    const { schema: field, refName, cycle } = unwrapField(schema, schemas, seen);

    if (cycle) return refName ?? 'unknown';

    if (field.type === 'array') {
        const items = field.items && typeof field.items !== 'boolean' ? field.items : undefined;

        // No item schema (a tuple's `items: false`, say): the name says more than `unknown[]`.
        if (!items) return refName ?? 'unknown[]';

        return `${fieldType(items, schemas, seen)}[]`;
    }

    return refName ?? schemaToTsType(field);
}

/** The values a parameter accepts, for the command map: its enum, or its array items' (through `$ref`s and nullable wrappers). */
export function fieldEnum(
    schema: OpenApiSchema | undefined,
    schemas: Record<string, OpenApiSchema>,
    seen: Set<OpenApiSchema> = new Set(),
): EnumValue[] | undefined {
    if (!schema) return undefined;

    const { schema: field, cycle } = unwrapField(schema, schemas, seen);

    if (cycle) return undefined;

    if (field.enum) return field.enum as EnumValue[];

    if (field.type === 'array' && field.items && typeof field.items !== 'boolean') {
        return fieldEnum(field.items, schemas, seen);
    }

    return undefined;
}

/**
 * Classify how a body property's always-string CLI flag value must be coerced
 * before it goes into the request body. `schemaToTsType` collapses arrays and
 * inline objects to `unknown`, so this resolves the raw (and `$ref`-able)
 * schema instead: a `$ref` to a string enum stays a string (no parse) while a
 * `$ref` to an object becomes JSON.
 */
export function bodyPropCoercion(
    prop: OpenApiSchema,
    schemas: Record<string, OpenApiSchema>,
    enumValues: (string | number | boolean | null)[] | undefined,
): 'number' | 'boolean' | 'json' | 'string' {
    // Scalar enums arrive as plain strings — never JSON. Classify by member
    // type so a numeric/boolean enum still coerces (a string enum passes
    // through). null members are ignored (nullable enums).
    if (enumValues) {
        const nonNull = enumValues.filter(v => v !== null);

        if (nonNull.length > 0 && nonNull.every(v => typeof v === 'number')) return 'number';

        if (nonNull.length > 0 && nonNull.every(v => typeof v === 'boolean')) return 'boolean';

        return 'string';
    }

    // Resolve $refs (transitively, cycle-guarded) so classification sees the
    // underlying type — a $ref-to-object becomes JSON, a $ref-to-string stays
    // a string.
    let resolved = prop;
    const seen = new Set<string>();

    while (resolved.$ref) {
        const refName = resolved.$ref.split('/').pop()!;

        if (seen.has(refName)) break;

        seen.add(refName);

        const refSchema = schemas[refName];

        if (!refSchema) break;

        resolved = refSchema;
    }

    // Normalize OAS 3.1 nullable forms to their sole non-null member so a
    // nullable scalar keeps its scalar coercion (a nullable string stays a
    // string passthrough instead of falling through to JSON):
    //   - array type    { type: ["string", "null"] }
    //   - anyOf/oneOf    { anyOf: [{ type: "string" }, { type: "null" }] }
    //     (ubiquitous in Pydantic/FastAPI-generated specs)
    let effectiveType: string | undefined = Array.isArray(resolved.type)
        ? undefined
        : resolved.type;

    if (Array.isArray(resolved.type)) {
        const nonNull = resolved.type.filter(t => t !== 'null');

        if (nonNull.length === 1) effectiveType = nonNull[0];
    } else if (!effectiveType && (resolved.anyOf || resolved.oneOf)) {
        const nonNull = (resolved.anyOf || resolved.oneOf)!.filter(
            v => v.type !== 'null',
        );

        if (nonNull.length === 1) return bodyPropCoercion(nonNull[0], schemas, undefined);
    }

    switch (effectiveType) {
        case 'integer':
        case 'number':
            return 'number';
        case 'boolean':
            return 'boolean';
        case 'string':
            return 'string';
        default:
            // array, object, $ref-to-object, or otherwise unknown → JSON
            return 'json';
    }
}

/**
 * Normalize an OpenAPI tag into an array of lowercase tokens.
 * Splits on whitespace, slashes, and colons. Strips leading/trailing hyphens.
 */
export function normalizeTag(tag: string): string[] {
    return tag
        .toLowerCase()
        .split(/[\s/:]+/)
        .map(t => t.replace(/^-+|-+$/g, ''))
        .filter(Boolean);
}

/**
 * Build JSDoc comment lines from OpenAPI schema metadata.
 * Returns an array of comment lines (including delimiters) or empty array if no metadata.
 */
export function buildJsDoc(
    schema: Partial<OpenApiSchema>,
    indent: string = '',
): string[] {
    const tags: string[] = [];

    // Collect tags in specified order
    if (schema.format !== undefined) tags.push(`@format ${schema.format}`);

    if (schema.minimum !== undefined) tags.push(`@minimum ${schema.minimum}`);

    if (schema.maximum !== undefined) tags.push(`@maximum ${schema.maximum}`);

    if (schema.exclusiveMinimum !== undefined && schema.exclusiveMinimum !== false) {
        tags.push(`@exclusiveMinimum ${schema.exclusiveMinimum}`);
    }

    if (schema.exclusiveMaximum !== undefined && schema.exclusiveMaximum !== false) {
        tags.push(`@exclusiveMaximum ${schema.exclusiveMaximum}`);
    }

    if (schema.minLength !== undefined) tags.push(`@minLength ${schema.minLength}`);

    if (schema.maxLength !== undefined) tags.push(`@maxLength ${schema.maxLength}`);

    if (schema.pattern !== undefined) tags.push(`@pattern ${schema.pattern}`);

    if (schema.minItems !== undefined) tags.push(`@minItems ${schema.minItems}`);

    if (schema.maxItems !== undefined) tags.push(`@maxItems ${schema.maxItems}`);

    if (schema.uniqueItems === true) tags.push('@uniqueItems');

    if (schema.multipleOf !== undefined) tags.push(`@multipleOf ${schema.multipleOf}`);

    if (schema.minProperties !== undefined) tags.push(`@minProperties ${schema.minProperties}`);

    if (schema.maxProperties !== undefined) tags.push(`@maxProperties ${schema.maxProperties}`);

    if (schema.default !== undefined) {
        if (typeof schema.default === 'object' && schema.default !== null) {
            tags.push(`@default ${JSON.stringify(schema.default)}`);
        } else {
            tags.push(`@default ${schema.default}`);
        }
    }

    if (schema.example !== undefined) {
        if (typeof schema.example === 'string') {
            tags.push(`@example "${schema.example}"`);
        } else if (typeof schema.example === 'object' && schema.example !== null) {
            tags.push(`@example ${JSON.stringify(schema.example)}`);
        } else {
            tags.push(`@example ${schema.example}`);
        }
    }

    if (schema.readOnly === true) tags.push('@readonly');

    if (schema.writeOnly === true) tags.push('@writeonly');

    // OAS 3.1: not — negation annotation
    if (schema.not) {
        const notSchema = schema.not as OpenApiSchema;
        const notDesc = notSchema.type ? `type: ${notSchema.type}` : JSON.stringify(schema.not);
        tags.push(`@not ${notDesc}`);
    }

    // Handle description, escaping */ sequences (but not the final closing */)
    let desc = schema.description;

    if (desc) {
        desc = desc.replace(/\*\//g, '*\\/');
    }

    const isDeprecated = schema.deprecated === true;

    // Determine if there is anything to emit
    if (!desc && !isDeprecated && tags.length === 0) {
        return [];
    }

    // Build content lines (description lines + tag lines)
    const contentLines: string[] = [];

    if (isDeprecated) {
    // @deprecated goes first, incorporating description
        if (desc) {
            contentLines.push(`@deprecated ${desc}`);
        } else {
            contentLines.push('@deprecated');
        }
    } else if (desc) {
    // Split multi-line descriptions into separate lines
        const descLines = desc.split('\n');
        contentLines.push(...descLines);
    }

    // Add tag lines
    contentLines.push(...tags);

    if (contentLines.length === 0) {
        return [];
    }

    // Single content line -> single-line JSDoc
    if (contentLines.length === 1) {
        return [`${indent}/** ${contentLines[0]} */`];
    }

    // Multi-line JSDoc
    const result: string[] = [];
    result.push(`${indent}/** ${contentLines[0]}`);

    for (let i = 1; i < contentLines.length; i++) {
        if (i === contentLines.length - 1) {
            result.push(`${indent} * ${contentLines[i]} */`);
        } else {
            result.push(`${indent} * ${contentLines[i]}`);
        }
    }

    return result;
}

/**
 * Resolve response type from OpenAPI operation responses.
 * Scans 200/201/202/204 responses for JSON schema and returns the TypeScript type.
 */
export function resolveResponseType(
    responses: Record<string, { description?: string; content?: Record<string, { schema: OpenApiSchema }> }>,
    schemas: Record<string, OpenApiSchema>,
): string {
    for (const status of ['200', '201', '202', '204']) {
        const response = responses[status];

        if (!response) continue;

        const jsonSchema = response.content?.['application/json']?.schema;

        if (!jsonSchema) continue;

        return resolveType(jsonSchema, schemas);
    }

    return 'void';
}

/**
 * Resolve an OpenAPI request body schema into a flat list of BodyProp entries
 * suitable for generating CLI flags. Handles $ref, allOf, oneOf/anyOf, and arrays.
 * Skips readOnly properties and tracks required fields.
 */
export function resolveSchemaProps(
    schema: OpenApiSchema | undefined,
    schemas: Record<string, OpenApiSchema>,
    parentRequired?: Set<string>,
): BodyProp[] {
    if (!schema) return [];

    // Resolve $ref
    if (schema.$ref) {
        const name = schema.$ref.split('/').pop()!;
        const refSchema = schemas[name];

        return resolveSchemaProps(refSchema, schemas, parentRequired);
    }

    // Resolve allOf — merge properties from all parts
    if (schema.allOf) {
        const merged: BodyProp[] = [];
        const seen = new Set<string>();
        const mergedRequired = new Set<string>(parentRequired || []);

        for (const part of schema.allOf) {
            if (part.required) part.required.forEach(r => mergedRequired.add(r));

            if (part.$ref) {
                const refName = part.$ref.split('/').pop()!;
                const refSchema = schemas[refName];

                if (refSchema?.required) refSchema.required.forEach(r => mergedRequired.add(r));
            }
        }

        for (const part of schema.allOf) {
            for (const prop of resolveSchemaProps(part, schemas, mergedRequired)) {
                if (!seen.has(prop.name) && !seen.has(prop.cliFlag)) {
                    seen.add(prop.name);
                    seen.add(prop.cliFlag);
                    merged.push(prop);
                }
            }
        }

        return merged;
    }

    // Resolve oneOf/anyOf — collect all variant properties tagged with variant name
    if (schema.oneOf || schema.anyOf) {
        const variants = (schema.oneOf || schema.anyOf)!;

        if (variants.length === 1) {
            return resolveSchemaProps(variants[0], schemas, parentRequired);
        }

        const all: BodyProp[] = [];
        const seen = new Set<string>();

        for (const v of variants) {
            const variantName = v.$ref ? v.$ref.split('/').pop()! : undefined;
            const props = resolveSchemaProps(v, schemas, parentRequired);

            for (const prop of props) {
                if (!seen.has(prop.cliFlag)) {
                    seen.add(prop.cliFlag);
                    all.push({ ...prop, variant: variantName });
                }
            }
        }

        return all;
    }

    // Unwrap arrays — expose the item properties
    if (schema.type === 'array' && schema.items && typeof schema.items !== 'boolean') {
        return resolveSchemaProps(schema.items, schemas, parentRequired);
    }

    if (!schema.properties) return [];

    const requiredSet = new Set([
        ...(parentRequired || []),
        ...(schema.required || []),
    ]);

    const results: BodyProp[] = [];
    const seenFlags = new Set<string>();

    for (const [name, prop] of Object.entries(schema.properties)) {
    // Skip readOnly properties — server-generated, shouldn't be CLI flags
        if (prop.readOnly) continue;

        const flag = name;

        if (seenFlags.has(flag)) continue; // Skip duplicate CLI flags

        seenFlags.add(flag);

        // Resolve enum values — direct or via $ref
        let enumValues: (string | number | boolean | null)[] | undefined;

        if (prop.enum) {
            enumValues = prop.enum;
        } else if (prop.$ref) {
            const refName = prop.$ref.split('/').pop()!;
            const refSchema = schemas[refName];

            if (refSchema?.enum) enumValues = refSchema.enum;
        }

        let description = prop.description;

        if (!description && prop.$ref) {
            const refName = prop.$ref.split('/').pop()!;
            const refSchema = schemas[refName];

            if (refSchema?.description) description = refSchema.description;
        }

        const listedEnum = fieldEnum(prop, schemas);

        results.push({
            name,
            type: schemaToTsType(prop),
            fieldType: fieldType(prop, schemas),
            ...(listedEnum ? { fieldEnum: listedEnum } : {}),
            coerce: bodyPropCoercion(prop, schemas, enumValues),
            cliFlag: flag,
            camelName: name,
            enumValues,
            description,
            required: requiredSet.has(name),
            format: prop.format,
            default: prop.default,
            deprecated: prop.deprecated,
            readOnly: prop.readOnly,
        });
    }

    return results;
}

/**
 * Reserved words that cannot be used as bare JavaScript identifiers.
 * Includes keywords, future reserved words, and literals.
 */
const RESERVED_WORDS = new Set([
    'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
    'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false',
    'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'new',
    'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try',
    'typeof', 'var', 'void', 'while', 'with', 'yield', 'let', 'static',
    'implements', 'interface', 'package', 'private', 'protected', 'public',
    'await',
]);

/**
 * Sanitize an arbitrary name (operationId, tag, etc.) into a valid JS
 * identifier: non-identifier characters become underscores, and a leading
 * digit or a reserved word is prefixed with `_`. Deterministic so the same
 * input always yields the same identifier across emission sites.
 */
export function sanitizeIdentifier(name: string): string {
    let id = name.replace(/[^A-Za-z0-9_$]/g, '_');

    if (/^[0-9]/.test(id) || RESERVED_WORDS.has(id)) {
        id = `_${id}`;
    }

    return id;
}

/**
 * Build a deterministic map from each raw operationId in `paths` to a unique,
 * sanitized method name.
 *
 * {@link sanitizeIdentifier} is not injective — distinct operationIds that
 * differ only by a non-identifier character vs. an underscore collapse to the
 * same name (e.g. both `Foo.bar` and `Foo_bar` → `Foo_bar`). Left unhandled,
 * `generateClient` would emit two identical methods (the second shadowing the
 * first) and both command-map entries would dispatch to the survivor — a
 * wrong-op dispatch at runtime. On collision this appends a numeric suffix
 * (`_2`, `_3`, …) so every operationId gets a distinct name.
 *
 * Iterates in the same `Object.entries(paths)` × {@link HTTP_METHODS} order
 * that `generateClient`, `generateCommands`, and `generateCommandMap` all use,
 * so a single shared map keeps the three emission sites in sync by
 * construction. Look names up by raw operationId.
 */
export function buildMethodNameMap(
    paths: Record<string, Record<string, OpenApiOperation>>,
): Map<string, string> {
    const map = new Map<string, string>();
    const used = new Set<string>();

    for (const [, methods] of Object.entries(paths)) {
        for (const method of HTTP_METHODS) {
            const op = methods[method] as OpenApiOperation | undefined;

            if (!op || !op.operationId || map.has(op.operationId)) continue;

            const base = sanitizeIdentifier(op.operationId);
            let name = base;
            let suffix = 2;

            while (used.has(name)) {
                name = `${base}_${suffix}`;
                suffix++;
            }

            used.add(name);
            map.set(op.operationId, name);
        }
    }

    return map;
}

/**
 * Emit an object property key: return it as-is when it is a valid JS
 * identifier, otherwise quote it via JSON.stringify (e.g. "16x16").
 */
export function emitKey(name: string): string {
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
}

/**
 * Replace non-alphanumeric characters with underscores for safe variable names.
 * Also guards against a leading digit or reserved word producing an invalid
 * identifier (e.g. an untagged operation grouped under `default`).
 *
 * Intentionally stricter than {@link sanitizeIdentifier}: this collapses `$`
 * to `_` as well, since it names group/resource locals derived from CLI tags
 * rather than spec operationIds.
 */
export function sanitizeVar(name: string): string {
    const base = name.replace(/[^a-zA-Z0-9]/g, '_');

    if (/^[0-9]/.test(base) || RESERVED_WORDS.has(base)) {
        return `_${base}`;
    }

    return base;
}

/**
 * Capitalize the first character of a string.
 */
export function capitalize(s: string): string {
    return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * The switch a generated command with oneOf variant body properties gets: their
 * flags are hidden from help unless it's given (`<cmd> --all-variants --help`).
 * Not `-V`: the program owns that for `--version`, and Commander gives it first
 * claim anywhere on the command line (#221).
 */
export const ALL_VARIANTS_FLAG = '--all-variants';

/**
 * Whether a query parameter or body property named `name` gets in the way of
 * `--all-variants`: its flag is the same (Commander refuses to register both),
 * or it reads the same Commander option value (`opts.allVariants`). A command
 * with such a field gets no `--all-variants` and lists its variant flags in
 * help like any other.
 */
export function takesAllVariantsFlag(name: string): boolean {
    return name === 'all-variants' || name === 'allVariants';
}
