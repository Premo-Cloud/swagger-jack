import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, writeFileSync, rmSync, symlinkSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createCli } from '../src/cli-builder';
import { BasicAuthStrategy } from '../src/auth/basic';
import { generateClient } from '../src/codegen/client';
import { generateCommands } from '../src/codegen/commands';
import { generateCommandMap } from '../src/codegen/command-map';
import type { OpenApiOperation, OpenApiSchema } from '../src/codegen/openapi-types';

/**
 * A generated command whose body has oneOf variant properties hides their flags
 * from help behind `--all-variants` (#221). It used `-V`, but the program owns
 * `-V` for `--version` and Commander gives it first claim anywhere on the line,
 * so `shapes create -V` printed the version instead.
 */

function shapesPaths(queryParams: NonNullable<OpenApiOperation['parameters']> = []): Record<string, Record<string, OpenApiOperation>> {
    return {
        '/shapes': {
            post: {
                operationId: 'createShape',
                tags: ['shapes'],
                parameters: queryParams,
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
}

const SCHEMAS: Record<string, OpenApiSchema> = {
    Circle: {
        type: 'object',
        required: ['radius'],
        properties: { name: { type: 'string' }, radius: { type: 'number', description: 'Circle radius' } },
    },
    Square: {
        type: 'object',
        properties: { name: { type: 'string' }, side: { type: 'number', description: 'Square side' } },
    },
};

describe('variant-specific flags in generated commands (#221)', () => {
    let tmpHome: string;
    let configPath: string;
    let generatedDir: string;
    let originalHome: string | undefined;
    let originalFetch: typeof globalThis.fetch;
    let requests: string[];

    function writeGenerated(paths: Record<string, Record<string, OpenApiOperation>>): void {
        writeFileSync(join(generatedDir, 'client.ts'), generateClient(paths, SCHEMAS));
        writeFileSync(join(generatedDir, 'commands.ts'), generateCommands(paths, SCHEMAS));
        writeFileSync(join(generatedDir, 'command-map.ts'), generateCommandMap(paths, SCHEMAS));
    }

    beforeEach(() => {
        tmpHome = join(tmpdir(), `variantFlags-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
        const cliConfigDir = join(tmpHome, '.testcli');
        mkdirSync(cliConfigDir, { recursive: true });
        configPath = join(cliConfigDir, 'config.json');
        writeFileSync(configPath, JSON.stringify({
            active: 'default',
            environments: { default: { url: 'http://localhost:9999', user: 'u', password: 'p' } },
        }));

        generatedDir = join(tmpHome, 'src', 'generated');
        mkdirSync(generatedDir, { recursive: true });
        // A variant command uses commander's Option at runtime, so the generated
        // module has to resolve the package from where it's written.
        symlinkSync(join(import.meta.dir, '..', 'node_modules'), join(tmpHome, 'node_modules'), 'junction');
        writeGenerated(shapesPaths());

        originalHome = process.env.HOME;
        process.env.HOME = tmpHome;

        requests = [];
        originalFetch = globalThis.fetch;
        globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
            const urlStr = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
            requests.push(`${init?.method ?? 'GET'} ${urlStr}`);

            return new Response(JSON.stringify({ id: 1 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }) as typeof fetch;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;

        if (originalHome === undefined) delete process.env.HOME;
        else process.env.HOME = originalHome;

        // The node_modules link first, so the recursive removal can't follow it into the repo.
        rmSync(join(tmpHome, 'node_modules'), { force: true });
        rmSync(tmpHome, { recursive: true, force: true });
    });

    async function runCli(argv: string[]): Promise<{ stdout: string; stderr: string; exitCode: number | undefined }> {
        const cli = createCli({
            name: 'testcli',
            description: 'A test CLI',
            version: '1.0.0',
            specPath: '/v3/api-docs',
            auth: new BasicAuthStrategy(),
            configPath,
            generatedDir,
        });

        let stdout = '';
        let stderr = '';
        let exitCode: number | undefined;
        const origArgv = process.argv;
        const origLog = console.log;
        const origErr = console.error;
        const origStdout = process.stdout.write;
        const origStderr = process.stderr.write;
        const origExit = process.exit;

        try {
            process.argv = ['node', 'testcli', ...argv];
            console.log = (...args: unknown[]) => {
                stdout += args.join(' ') + '\n';
            };
            console.error = (...args: unknown[]) => {
                stderr += args.join(' ') + '\n';
            };
            process.stdout.write = ((c: string | Uint8Array, ...rest: unknown[]) => {
                stdout += String(c);
                (rest.find(a => typeof a === 'function') as (() => void) | undefined)?.();

                return true;
            }) as never;
            process.stderr.write = ((c: string | Uint8Array) => {
                stderr += String(c);

                return true;
            }) as never;
            process.exit = ((code?: number) => {
                exitCode = code ?? 0;
                throw new Error('__exit__');
            }) as never;

            try {
                await cli.run();
            } catch (e) {
                if ((e as Error).message !== '__exit__') throw Object.assign(e as Error, { stdout, stderr });
            }
        } finally {
            process.argv = origArgv;
            console.log = origLog;
            console.error = origErr;
            process.stdout.write = origStdout;
            process.stderr.write = origStderr;
            process.exit = origExit;
        }

        return { stdout, stderr, exitCode };
    }

    test('help hides the variant flags and offers --all-variants', async () => {
        const { stdout, exitCode } = await runCli(['shapes', 'create', '--help']);

        expect(exitCode).toBe(0);
        expect(stdout).toContain('--all-variants');
        expect(stdout).toContain('Show all variant-specific flags in help');
        expect(stdout).not.toContain('--radius');
        expect(stdout).not.toContain('--side');
        expect(stdout).not.toMatch(/^\s+-V\b/m);
    });

    test.each([
        ['--all-variants --help', ['shapes', 'create', '--all-variants', '--help']],
        ['--help --all-variants', ['shapes', 'create', '--help', '--all-variants']],
    ])('%s lists the variant flags', async (_label, argv) => {
        const { stdout, exitCode } = await runCli(argv);

        expect(exitCode).toBe(0);
        expect(stdout).toContain('--radius <value>');
        expect(stdout).toContain('Circle radius (Circle)');
        expect(stdout).toContain('--side <value>');
        expect(stdout).toContain('Square side (Square)');
    });

    test('-V after the command is still the program\'s --version, not variant help', async () => {
        const { stdout, exitCode } = await runCli(['shapes', 'create', '-V']);

        expect(exitCode).toBe(0);
        expect(stdout.trim()).toBe('1.0.0');
        expect(requests).toEqual([]);
    });

    test('-V on its own still prints the version', async () => {
        const { stdout } = await runCli(['-V']);

        expect(stdout.trim()).toBe('1.0.0');
    });

    test('--all-variants without --help runs the command, and isn\'t sent in the body', async () => {
        let body: unknown;
        globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
            requests.push(`${init?.method ?? 'GET'} ${String(url)}`);
            body = JSON.parse(String(init?.body));

            return new Response(JSON.stringify({ id: 1 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }) as typeof fetch;

        const { exitCode } = await runCli(['shapes', 'create', '--radius', '2', '--all-variants']);

        expect(exitCode).toBeUndefined();
        expect(requests).toEqual(['POST http://localhost:9999/shapes']);
        expect(body).toEqual({ radius: 2 });
    });

    test('-o routine-step leaves the variant flags out without --all-variants', async () => {
        const { stdout, exitCode } = await runCli(['shapes', 'create', '--name', 'x', '-o', 'routine-step']);

        expect(exitCode).toBe(0);
        expect(requests).toEqual([]);
        expect(stdout).toContain('    --name: "x"');
        expect(stdout).not.toContain('--radius');
        expect(stdout).not.toContain('--side');
        expect(stdout).not.toContain('all-variants');
        expect(stdout).not.toContain('allVariants');
    });

    test('-o routine-step --all-variants lists the variant flags, without listing --all-variants itself', async () => {
        const { stdout, exitCode } = await runCli(['shapes', 'create', '--name', 'x', '--all-variants', '-o', 'routine-step']);

        expect(exitCode).toBe(0);
        expect(requests).toEqual([]);
        expect(stdout).toContain('    --name: "x"');
        expect(stdout).toContain('    # --radius: "" # optional — Circle radius (Circle)');
        expect(stdout).toContain('    # --side: "" # optional — Square side (Square)');
        expect(stdout).not.toContain('all-variants');
        expect(stdout).not.toContain('allVariants');
    });

    describe('a field that gets in the way of --all-variants', () => {
        // `allVariants` reads the same Commander option value (opts.allVariants)
        // as the switch would, so the command gets no switch and lists its variant flags.
        test.each([
            ['query parameter', shapesPaths([{ name: 'allVariants', in: 'query', schema: { type: 'string' } }])],
            ['common body property', (() => {
                const paths = shapesPaths();
                paths['/shapes']!.post!.requestBody!.content!['application/json']!.schema = {
                    allOf: [
                        { type: 'object', properties: { allVariants: { type: 'string' } } },
                        { oneOf: [{ $ref: '#/components/schemas/Circle' }, { $ref: '#/components/schemas/Square' }] },
                    ],
                };

                return paths;
            })()],
        ])('a %s named allVariants: help lists the variant flags, with no --all-variants', async (_label, paths) => {
            writeGenerated(paths);

            const { stdout, exitCode } = await runCli(['shapes', 'create', '--help']);

            expect(exitCode).toBe(0);
            expect(stdout).toContain('--allVariants <');
            expect(stdout).not.toContain('--all-variants');
            expect(stdout).toContain('--radius <value>');
            expect(stdout).toContain('--side <value>');
        });

        test('a variant flag listed that way stays optional, and the field still reaches the API', async () => {
            writeGenerated(shapesPaths([{ name: 'allVariants', in: 'query', schema: { type: 'string' } }]));

            const { exitCode } = await runCli(['shapes', 'create', '--side', '3', '--allVariants', 'yes']);

            // Circle's required radius doesn't make --radius required: only one variant applies.
            expect(exitCode).toBeUndefined();
            expect(requests).toEqual(['POST http://localhost:9999/shapes?allVariants=yes']);
        });
    });
});
