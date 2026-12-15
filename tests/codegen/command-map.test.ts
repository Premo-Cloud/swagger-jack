import { describe, expect, it } from 'bun:test';
import { findFlagCollisions, generateCommandMap } from '../../src/codegen/command-map';
import type {
    OpenApiOperation,
    OpenApiSchema,
} from '../../src/codegen/openapi-types';
import fixture from '../fixtures/petstore.json';
import { rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const schemas = fixture.components.schemas as Record<string, any>;

describe('generateCommandMap — unit tests', () => {
    it('generates correct command path to operationId mapping', () => {
        const paths: Record<string, Record<string, OpenApiOperation>> = {
            '/items': {
                get: {
                    operationId: 'listItems',
                    tags: ['items'],
                },
            },
            '/items/{id}': {
                get: {
                    operationId: 'getItem',
                    tags: ['items'],
                    parameters: [
                        { name: 'id', in: 'path', required: true, schema: { type: 'integer' } },
                    ],
                },
            },
        };
        const output = generateCommandMap(paths);
        expect(output).toContain('"items list"');
        expect(output).toContain('operationId: "listItems"');
        expect(output).toContain('"items get"');
        expect(output).toContain('operationId: "getItem"');
    });

    it('detects path params correctly', () => {
        const paths: Record<string, Record<string, OpenApiOperation>> = {
            '/items/{id}': {
                get: {
                    operationId: 'getItem',
                    tags: ['items'],
                    parameters: [
                        { name: 'id', in: 'path', required: true, schema: { type: 'integer' } },
                    ],
                },
            },
        };
        const output = generateCommandMap(paths);
        expect(output).toContain('pathParams: ["id"]');
    });

    it('detects query params correctly', () => {
        const paths: Record<string, Record<string, OpenApiOperation>> = {
            '/items': {
                get: {
                    operationId: 'listItems',
                    tags: ['items'],
                    parameters: [
                        { name: 'page', in: 'query', schema: { type: 'integer' } },
                        { name: 'size', in: 'query', schema: { type: 'integer' } },
                    ],
                },
            },
        };
        const output = generateCommandMap(paths);
        expect(output).toContain('queryParams: ["page", "size"]');
    });

    describe('queryFields', () => {
        const paths: Record<string, Record<string, OpenApiOperation>> = {
            '/pets': {
                get: {
                    operationId: 'listPets',
                    tags: ['pets'],
                    parameters: [
                        { name: 'includeOwners', in: 'query', required: true, schema: { type: 'boolean' } },
                        { name: 'page', in: 'query', description: 'Page number', schema: { type: 'integer' } },
                    ],
                },
            },
            '/pets/count': {
                get: { operationId: 'countPets', tags: ['pets'] },
            },
        };
        const output = generateCommandMap(paths);

        it('gives each query param its type, description and whether it is required', () => {
            expect(output).toContain(
                'queryFields: [{"name":"includeOwners","type":"boolean","required":true},'
                + '{"name":"page","type":"number","required":false,"description":"Page number"}]',
            );
        });

        it('keeps queryParams as the plain list of names the routine dispatcher reads', () => {
            expect(output).toContain('queryParams: ["includeOwners", "page"]');
        });

        it('is left off a command that takes no query params', () => {
            const countLine = output.split('\n').find(l => l.includes('"countPets"'))!;
            expect(countLine).not.toContain('queryFields');
        });
    });

    it('detects hasBody correctly', () => {
        const paths: Record<string, Record<string, OpenApiOperation>> = {
            '/items': {
                post: {
                    operationId: 'createItem',
                    tags: ['items'],
                    requestBody: {
                        content: {
                            'application/json': {
                                schema: { $ref: '#/components/schemas/CreateItemDto' },
                            },
                        },
                    },
                },
                get: {
                    operationId: 'listItems',
                    tags: ['items'],
                },
            },
        };
        const output = generateCommandMap(paths);
        expect(output).toContain('"items create": { operationId: "createItem"');
        expect(output).toContain('hasBody: true');
        expect(output).toContain('"items list": { operationId: "listItems"');
        expect(output).toContain('hasBody: false');
    });

    it('verb deduplication matches command generation', () => {
        const paths: Record<string, Record<string, OpenApiOperation>> = {
            '/items': {
                get: {
                    operationId: 'listItems',
                    tags: ['items'],
                },
            },
            '/items/search': {
                get: {
                    operationId: 'searchItems',
                    tags: ['items'],
                },
            },
        };
        const output = generateCommandMap(paths);
        expect(output).toContain('"items list-items"');
        expect(output).toContain('"items search-items"');
    });

    it('handles multi-level tag grouping', () => {
        const paths: Record<string, Record<string, OpenApiOperation>> = {
            '/admin/users': {
                get: {
                    operationId: 'listAdminUsers',
                    tags: ['Admin : Users'],
                },
            },
        };
        const output = generateCommandMap(paths);
        expect(output).toContain('"admin users list"');
    });

    it('includes CommandMapping interface', () => {
        const output = generateCommandMap({});
        expect(output).toContain('export interface CommandMapping');
        expect(output).toContain('operationId: string;');
        expect(output).toContain('pathParams: string[];');
        expect(output).toContain('queryParams: string[];');
        expect(output).toContain('hasBody: boolean;');
    });

    it('exports commandMap as Record<string, CommandMapping>', () => {
        const output = generateCommandMap({});
        expect(output).toContain(
            'export const commandMap: Record<string, CommandMapping>',
        );
    });

    it('includes auto-generated header', () => {
        const output = generateCommandMap({});
        expect(output).toContain('// Auto-generated');
    });

    it('handles empty path params and query params', () => {
        const paths: Record<string, Record<string, OpenApiOperation>> = {
            '/items': {
                get: {
                    operationId: 'listItems',
                    tags: ['items'],
                },
            },
        };
        const output = generateCommandMap(paths);
        expect(output).toContain('pathParams: []');
        expect(output).toContain('queryParams: []');
    });
});

describe('generateCommandMap — petstore fixture', () => {
    const output = generateCommandMap(fixture.paths as any, schemas);

    it('exports a commandMap object', () => {
        expect(output).toContain('export const commandMap');
    });

    it('maps command path to operationId', () => {
        expect(output).toContain('adminGetMatters');
    });

    it('includes pathParams list', () => {
        expect(output).toContain('"matterId"');
    });

    it('includes hasBody flag', () => {
        expect(output).toContain('hasBody: true');
        expect(output).toContain('hasBody: false');
    });

    it('CommandMapping interface includes description field', () => {
        expect(output).toContain('description?: string;');
    });

    it('includes operation summary as description', () => {
        expect(output).toContain('description: "List all items"');
    });

    it('omits description when operation has no summary', () => {
        const adminLine = output.split('\n').find(l => l.includes('adminGetMatters'));
        expect(adminLine).not.toContain('description:');
    });
});

describe('generateCommandMap — array and enum parameters (#213)', () => {
    const paths: Record<string, Record<string, OpenApiOperation>> = {
        '/pets': {
            get: {
                operationId: 'listPets',
                tags: ['pets'],
                parameters: [
                    { name: 'tags', in: 'query', schema: { type: 'array', items: { type: 'string' } } },
                    { name: 'status', in: 'query', required: true, schema: { type: 'string', enum: ['available', 'sold'] } },
                    { name: 'kind', in: 'query', schema: { $ref: '#/components/schemas/Kind' } },
                    { name: 'kinds', in: 'query', schema: { type: 'array', items: { $ref: '#/components/schemas/Kind' } } },
                    { name: 'ids', in: 'query', schema: { type: 'array', items: { type: 'integer' } } },
                ],
            },
            post: {
                operationId: 'createPet',
                tags: ['pets'],
                requestBody: {
                    content: {
                        'application/json': {
                            schema: {
                                type: 'object',
                                required: ['name'],
                                properties: {
                                    name: { type: 'string' },
                                    labels: { type: 'array', items: { type: 'string', enum: ['a', 'b'] } },
                                    owners: { type: 'array', items: { $ref: '#/components/schemas/Owner' } },
                                    kind: { $ref: '#/components/schemas/Kind' },
                                },
                            },
                        },
                    },
                },
            },
        },
    };
    const componentSchemas: Record<string, OpenApiSchema> = {
        Kind: { type: 'string', enum: ['cat', 'dog'] },
        Owner: { type: 'object', properties: { id: { type: 'integer' } } },
    };

    /** The generated module, evaluated: the map as an agent reading it gets it. */
    async function loadMap(): Promise<Record<string, { queryFields?: unknown[]; bodyFields?: unknown[] }>> {
        const file = join(tmpdir(), `apijack-command-map-${Date.now()}-${Math.random().toString(36).slice(2)}.ts`);
        await Bun.write(file, generateCommandMap(paths, componentSchemas));

        try {
            return (await import(file)).commandMap;
        } finally {
            rmSync(file, { force: true });
        }
    }

    it('describes query arrays by item type and lists enum values, direct, via $ref and on items', async () => {
        expect((await loadMap())['pets list'].queryFields).toEqual([
            { name: 'tags', type: 'string[]', required: false },
            { name: 'status', type: 'string', required: true, enum: ['available', 'sold'] },
            { name: 'kind', type: 'Kind', required: false, enum: ['cat', 'dog'] },
            { name: 'kinds', type: 'Kind[]', required: false, enum: ['cat', 'dog'] },
            { name: 'ids', type: 'number[]', required: false },
        ]);
    });

    it('does the same for body properties', async () => {
        expect((await loadMap())['pets create'].bodyFields).toEqual([
            { name: 'name', type: 'string', required: true },
            { name: 'labels', type: 'string[]', required: false, enum: ['a', 'b'] },
            { name: 'owners', type: 'Owner[]', required: false },
            { name: 'kind', type: 'Kind', required: false, enum: ['cat', 'dog'] },
        ]);
    });

    it('declares enum in the CommandMapping type', () => {
        expect(generateCommandMap(paths, componentSchemas))
            .toContain('queryFields?: Array<{ name: string; type: string; required: boolean; enum?: Array<string | number | boolean | null>; description?: string }>;');
    });
});

describe('findFlagCollisions (#213)', () => {
    const paths: Record<string, Record<string, OpenApiOperation>> = {
        '/reports': {
            get: {
                operationId: 'listReports',
                tags: ['reports'],
                parameters: [
                    { name: 'quiet', in: 'query', required: true, schema: { type: 'boolean' } },
                    { name: 'table', in: 'query', schema: { type: 'string' } },
                    { name: 'page', in: 'query', schema: { type: 'integer' } },
                ],
            },
            post: {
                operationId: 'createReport',
                tags: ['reports'],
                requestBody: {
                    content: {
                        'application/json': {
                            schema: { type: 'object', required: ['env'], properties: { env: { type: 'string' }, title: { type: 'string' } } },
                        },
                    },
                },
            },
        },
    };

    const switchFlag = (name: string) => ({ name, takesValue: false });

    it('names each colliding parameter and its command, with the way round a switch leaves', () => {
        expect(findFlagCollisions(paths, {}, [switchFlag('quiet'), switchFlag('table'), switchFlag('dry-run')])).toEqual([
            'reports list: required query parameter "quiet" has the same flag as the program option --quiet, which takes --quiet <value> for itself: give it as --quiet=<value>, or set it from a routine.',
            'reports list: query parameter "table" has the same flag as the program option --table, which takes --table <value> for itself: give it as --table=<value>, or set it from a routine.',
        ]);
    });

    it('says only a routine can set a parameter whose program option takes a value', () => {
        expect(findFlagCollisions(paths, {}, [{ name: 'env', takesValue: true }])).toEqual([
            'reports create: required body property "env" has the same flag as the program option --env, which takes --env <value> for itself, and --env=<value> too: it can only be set from a routine.',
        ]);
    });

    it('does not call a oneOf variant property required: its flag is always optional', () => {
        const variantPaths: Record<string, Record<string, OpenApiOperation>> = {
            '/shapes': {
                post: {
                    operationId: 'createShape',
                    tags: ['shapes'],
                    requestBody: {
                        content: {
                            'application/json': {
                                schema: { oneOf: [{ $ref: '#/components/schemas/Circle' }, { $ref: '#/components/schemas/Square' }] },
                            },
                        },
                    },
                },
            },
        };
        const variantSchemas: Record<string, OpenApiSchema> = {
            Circle: { type: 'object', required: ['quiet'], properties: { quiet: { type: 'number' } } },
            Square: { type: 'object', properties: { side: { type: 'number' } } },
        };

        expect(findFlagCollisions(variantPaths, variantSchemas, [switchFlag('quiet')])).toEqual([
            'shapes create: body property "quiet" has the same flag as the program option --quiet, which takes --quiet <value> for itself: give it as --quiet=<value>, or set it from a routine.',
        ]);
    });

    it('reports nothing when no flag collides', () => {
        expect(findFlagCollisions(paths, {}, [switchFlag('dry-run'), switchFlag('version')])).toEqual([]);
    });

    describe('--all-variants, the switch a command with variant properties gets (#221)', () => {
        const shapeSchemas: Record<string, OpenApiSchema> = {
            Circle: { type: 'object', properties: { radius: { type: 'number' } } },
            Square: { type: 'object', properties: { side: { type: 'number' } } },
        };

        function shapes(body: OpenApiSchema, parameters: NonNullable<OpenApiOperation['parameters']> = []): Record<string, Record<string, OpenApiOperation>> {
            return {
                '/shapes': {
                    post: {
                        operationId: 'createShape',
                        tags: ['shapes'],
                        parameters,
                        requestBody: { content: { 'application/json': { schema: body } } },
                    },
                },
            };
        }

        const variants: OpenApiSchema = { oneOf: [{ $ref: '#/components/schemas/Circle' }, { $ref: '#/components/schemas/Square' }] };
        const lists = 'which hides the command\'s variant-specific flags from help until it\'s given: they\'re listed in help with the others instead.';

        it.each(['allVariants', 'all-variants'])('warns about a query parameter named %s', (name) => {
            expect(findFlagCollisions(shapes(variants, [{ name, in: 'query', schema: { type: 'string' } }]), shapeSchemas, [])).toEqual([
                `shapes create: query parameter "${name}" gets in the way of --all-variants, ${lists}`,
            ]);
        });

        it('warns about a body property named allVariants', () => {
            const body: OpenApiSchema = { allOf: [{ type: 'object', properties: { allVariants: { type: 'string' } } }, variants] };

            expect(findFlagCollisions(shapes(body), shapeSchemas, [])).toEqual([
                `shapes create: body property "allVariants" gets in the way of --all-variants, ${lists}`,
            ]);
        });

        it('says nothing for a command without variant properties: it has no --all-variants', () => {
            const body: OpenApiSchema = { type: 'object', properties: { allVariants: { type: 'string' } } };

            expect(findFlagCollisions(shapes(body, [{ name: 'all-variants', in: 'query', schema: { type: 'string' } }]), {}, [])).toEqual([]);
        });
    });
});

describe('generateCommandMap — a self-referencing array schema (#220 review)', () => {
    it('finishes, and types the parameter', async () => {
        const output = generateCommandMap(
            { '/things': { get: { operationId: 'listThings', tags: ['things'], parameters: [{ name: 'p', in: 'query', schema: { $ref: '#/components/schemas/Tree' } }] } } },
            { Tree: { type: 'array', items: { $ref: '#/components/schemas/Tree' } } },
        );

        expect(output).toContain('queryFields: [{"name":"p","type":"Tree[]","required":false}]');
    });
});
