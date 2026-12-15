import type { OpenApiOperation, OpenApiSchema } from './openapi-types';
import { HTTP_METHODS } from './openapi-types';
import { normalizeTag, resolveSchemaProps, buildMethodNameMap, fieldType, fieldEnum, takesAllVariantsFlag, ALL_VARIANTS_FLAG, type EnumValue } from './util';

/** A query parameter or body property as the command map describes it. */
interface CommandField {
    name: string;
    type: string;
    required: boolean;
    enum?: EnumValue[];
    description?: string;
}

interface CommandMapEntry {
    path: string;
    methodName: string;
    pathParams: string[];
    queryParams: string[];
    queryFields: CommandField[];
    hasBody: boolean;
    bodyFields: CommandField[];
    /** Body properties of a oneOf variant: their flags are always optional, whatever the spec says. */
    variantBodyFields: Set<string>;
    summary?: string;
}

/**
 * Every generated command, by its CLI path. Uses the same grouping and verb
 * deduplication logic as generateCommands.
 */
function collectCommandMapEntries(
    paths: Record<string, Record<string, OpenApiOperation>>,
    schemas: Record<string, OpenApiSchema>,
): CommandMapEntry[] {
    // Build same grouping as generateCommands to get verb dedup
    const groups = new Map<
        string,
        Map<
            string,
            Array<{
                verb: string;
                operationId: string;
                pathParams: string[];
                queryParams: string[];
                queryFields: CommandField[];
                hasBody: boolean;
                bodyFields: CommandField[];
                variantBodyFields: Set<string>;
                summary?: string;
            }>
        >
    >();
    const methodNames = buildMethodNameMap(paths);

    for (const [_path, methods] of Object.entries(paths)) {
        const pathLevelParams: NonNullable<OpenApiOperation['parameters']> = (methods as Record<string, unknown>).parameters as NonNullable<OpenApiOperation['parameters']> || [];

        for (const method of HTTP_METHODS) {
            const op = methods[method] as OpenApiOperation | undefined;

            if (!op || !op.operationId) continue;

            const tag = op.tags?.[0] || 'default';
            const tokens = normalizeTag(tag);
            const groupKey = tokens[0];
            const resourceKey
                = tokens.length > 1 ? tokens.slice(1).join('-') : null;

            // Merge path-level params with operation params (op overrides by name+in)
            const opParams = op.parameters || [];
            const mergedParams: typeof opParams = [...pathLevelParams];

            for (const opParam of opParams) {
                const idx = mergedParams.findIndex(p => p.name === opParam.name && p.in === opParam.in);

                if (idx >= 0) mergedParams[idx] = opParam;
                else mergedParams.push(opParam);
            }

            const pathParams = mergedParams.filter(
                p => p.in === 'path',
            );
            const queryParams = mergedParams.filter(
                p => p.in === 'query',
            );
            const bodySchema
                = op.requestBody?.content?.['application/json']?.schema;
            const hasBody = !!bodySchema;
            const bodyProps = hasBody ? resolveSchemaProps(bodySchema, schemas) : [];
            const hasPathId = pathParams.length > 0;

            let verb: string;
            switch (method) {
                case 'get':
                    verb = hasPathId ? 'get' : 'list';
                    break;
                case 'post':
                    verb = 'create';
                    break;
                case 'put':
                    verb = 'update';
                    break;
                case 'delete':
                    verb = 'delete';
                    break;
                case 'patch':
                    verb = 'patch';
                    break;
                default:
                    verb = method;
            }

            const rKey = resourceKey || '__root__';

            if (!groups.has(groupKey)) groups.set(groupKey, new Map());

            const group = groups.get(groupKey)!;

            if (!group.has(rKey)) group.set(rKey, []);

            group.get(rKey)!.push({
                verb,
                operationId: op.operationId,
                pathParams: pathParams.map(p => p.name),
                queryParams: queryParams.map(p => p.name),
                queryFields: queryParams.map((p) => {
                    const values = fieldEnum(p.schema, schemas);

                    return {
                        name: p.name,
                        type: fieldType(p.schema, schemas),
                        required: !!p.required,
                        ...(values ? { enum: values } : {}),
                        ...(p.description ? { description: p.description } : {}),
                    };
                }),
                hasBody,
                bodyFields: bodyProps.map(p => ({
                    name: p.name,
                    type: p.fieldType ?? p.type,
                    required: !!p.required,
                    ...(p.fieldEnum ? { enum: p.fieldEnum } : {}),
                    ...(p.description ? { description: p.description } : {}),
                })),
                variantBodyFields: new Set(bodyProps.filter(p => p.variant).map(p => p.name)),
                summary: op.summary || op.description,
            });
        }
    }

    const entries: CommandMapEntry[] = [];

    for (const [groupName, resources] of groups) {
        for (const [resourceName, cmds] of resources) {
            // Same dedup logic as generateCommands
            const verbCounts = new Map<string, number>();

            for (const cmd of cmds) {
                verbCounts.set(cmd.verb, (verbCounts.get(cmd.verb) || 0) + 1);
            }

            for (const cmd of cmds) {
                const count = verbCounts.get(cmd.verb) || 1;
                let cmdName = cmd.verb;

                if (count > 1) {
                    cmdName = cmd.operationId
                        .replace(/([A-Z])/g, '-$1')
                        .toLowerCase()
                        .replace(/^-/, '');
                }

                const cmdPath
                    = resourceName === '__root__'
                        ? `${groupName} ${cmdName}`
                        : `${groupName} ${resourceName} ${cmdName}`;

                entries.push({
                    path: cmdPath,
                    // Sanitize identically to the client method name so the
                    // dispatcher's client[operationId] lookup resolves at runtime.
                    methodName: methodNames.get(cmd.operationId)!,
                    pathParams: cmd.pathParams,
                    queryParams: cmd.queryParams,
                    queryFields: cmd.queryFields,
                    hasBody: cmd.hasBody,
                    bodyFields: cmd.bodyFields,
                    variantBodyFields: cmd.variantBodyFields,
                    summary: cmd.summary,
                });
            }
        }
    }

    return entries;
}

/**
 * Generate a command map that maps CLI command paths to their
 * operationId, path params, query params, body presence, and description.
 */
export function generateCommandMap(
    paths: Record<string, Record<string, OpenApiOperation>>,
    schemas: Record<string, OpenApiSchema> = {},
): string {
    const entries = collectCommandMapEntries(paths, schemas).map((cmd) => {
        const descPart = cmd.summary ? `, description: ${JSON.stringify(cmd.summary)}` : '';
        // queryParams stays the plain name list the routine dispatcher reads; queryFields describes them.
        const queryPart = cmd.queryFields.length > 0
            ? `, queryFields: ${JSON.stringify(cmd.queryFields)}`
            : '';
        const bodyPart = cmd.bodyFields.length > 0
            ? `, bodyFields: ${JSON.stringify(cmd.bodyFields)}`
            : '';

        return `  "${cmd.path}": { operationId: "${cmd.methodName}", pathParams: [${cmd.pathParams.map(p => `"${p}"`).join(', ')}], queryParams: [${cmd.queryParams.map(p => `"${p}"`).join(', ')}]${queryPart}, hasBody: ${cmd.hasBody}${bodyPart}${descPart} },`;
    });

    return [
        '// Auto-generated — do not edit',
        '',
        'export interface CommandMapping {',
        '  operationId: string;',
        '  pathParams: string[];',
        '  queryParams: string[];',
        '  queryFields?: Array<{ name: string; type: string; required: boolean; enum?: Array<string | number | boolean | null>; description?: string }>;',
        '  hasBody: boolean;',
        '  bodyFields?: Array<{ name: string; type: string; required: boolean; enum?: Array<string | number | boolean | null>; description?: string }>;',
        '  description?: string;',
        '}',
        '',
        'export const commandMap: Record<string, CommandMapping> = {',
        ...entries,
        '};',
    ].join('\n');
}

/** One of the CLI's own options, as `findFlagCollisions` needs to know it. */
export interface ProgramFlag {
    /** The long name without `--`, e.g. `quiet`. */
    name: string;
    /** Whether the option takes a value (`--env <name>`), rather than being a switch. */
    takesValue: boolean;
}

/**
 * Generated flags that share a name with one of the CLI's own options. Commander
 * gives a program option first claim on its flag anywhere on the command line, so
 * `--quiet <value>` goes to the program, not the command. A switch leaves
 * `--quiet=<value>` alone, so that form still reaches the command; an option that
 * takes a value claims both. Routines aren't affected: they call the API directly.
 * One message per collision, naming the command, the parameter and the way round.
 * Also reports a field that gets in the way of the `--all-variants` switch a
 * command with oneOf variant properties gets (#221).
 */
export function findFlagCollisions(
    paths: Record<string, Record<string, OpenApiOperation>>,
    schemas: Record<string, OpenApiSchema>,
    programFlags: Iterable<ProgramFlag>,
): string[] {
    const reserved = new Map([...programFlags].map(flag => [flag.name, flag]));
    const messages: string[] = [];

    for (const cmd of collectCommandMapEntries(paths, schemas)) {
        const fields = [
            ...cmd.queryFields.map(field => ({ field, kind: 'query parameter', required: field.required })),
            ...cmd.bodyFields.map(field => ({
                field,
                kind: 'body property',
                required: field.required && !cmd.variantBodyFields.has(field.name),
            })),
        ];

        for (const { field, kind, required } of fields) {
            const flag = reserved.get(field.name);

            if (!flag) continue;

            const what = `${cmd.path}: ${required ? 'required ' : ''}${kind} "${field.name}" has the same flag as the program option --${flag.name}, which takes --${flag.name} <value> for itself`;

            messages.push(flag.takesValue
                ? `${what}, and --${flag.name}=<value> too: it can only be set from a routine.`
                : `${what}: give it as --${flag.name}=<value>, or set it from a routine.`);
        }

        // Not a program option, but a command with oneOf variant properties
        // registers it for itself (see generateCommands).
        if (cmd.variantBodyFields.size > 0) {
            for (const { field, kind } of fields) {
                if (!takesAllVariantsFlag(field.name)) continue;

                messages.push(`${cmd.path}: ${kind} "${field.name}" gets in the way of ${ALL_VARIANTS_FLAG}, which hides the command's variant-specific flags from help until it's given: they're listed in help with the others instead.`);
            }
        }
    }

    return messages;
}
