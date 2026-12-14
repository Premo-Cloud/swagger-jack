import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import type { Command } from 'commander';
import { createCli, type Cli } from '../src/cli-builder';
import type { CliOptions } from '../src/types';
import { BasicAuthStrategy } from '../src/auth/basic';
import { generateClient } from '../src/codegen/client';
import { generateCommands } from '../src/codegen/commands';
import { generateCommandMap } from '../src/codegen/command-map';
import type { OpenApiOperation } from '../src/codegen/openapi-types';

/**
 * Request-preview modes (`-o curl`, `-o curl-with-creds`, `-o routine-step`)
 * through `createCli().run()` with real generated commands and client (#184).
 * The attached (`-ocurl`) and `=` (`-o=curl`) forms must preview exactly like
 * the spaced form — no request may reach the network.
 */

const PATHS: Record<string, Record<string, OpenApiOperation>> = {
    '/pets': {
        get: { operationId: 'listPets', tags: ['pets'] },
        post: {
            operationId: 'createPet',
            tags: ['pets'],
            requestBody: {
                content: {
                    'application/json': {
                        schema: { type: 'object', properties: { name: { type: 'string' } } },
                    },
                },
            },
        },
    },
    '/pets/{id}': {
        delete: {
            operationId: 'deletePet',
            tags: ['pets'],
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        },
    },
    '/owners': {
        get: {
            operationId: 'listOwners',
            tags: ['owners'],
            parameters: [{ name: 'active', in: 'query', required: true, schema: { type: 'boolean' } }],
        },
    },
};

const LIST_CURL = 'curl \'http://localhost:9999/pets\'';
const DELETE_CURL = 'curl -X DELETE \'http://localhost:9999/pets/7\'';
const CREATE_CURL = 'curl -X POST \'http://localhost:9999/pets\'';
// btoa('u:p') — the configured environment's credentials.
const CREDS_HEADER = '-H \'Authorization: Basic dTpw\'';
const CREATE_STEP = '  command: pets create\n  args:\n    --name: "x"';

describe('request-preview -o forms (via cli.run) (#184)', () => {
    let tmpHome: string;
    let configPath: string;
    let generatedDir: string;
    let originalHome: string | undefined;
    let originalFetch: typeof globalThis.fetch;
    let requests: string[];
    let responseBody: unknown;

    beforeEach(() => {
        tmpHome = join(tmpdir(), `requestPreview-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
        const cliConfigDir = join(tmpHome, '.testcli');
        mkdirSync(cliConfigDir, { recursive: true });
        configPath = join(cliConfigDir, 'config.json');
        writeFileSync(configPath, JSON.stringify({
            active: 'default',
            environments: {
                default: { url: 'http://localhost:9999', user: 'u', password: 'p' },
                staging: { url: 'http://localhost:7777', user: 's', password: 'q' },
            },
        }));

        generatedDir = join(tmpHome, 'src', 'generated');
        mkdirSync(generatedDir, { recursive: true });
        writeFileSync(join(generatedDir, 'client.ts'), generateClient(PATHS));
        writeFileSync(join(generatedDir, 'commands.ts'), generateCommands(PATHS));
        writeFileSync(join(generatedDir, 'command-map.ts'), generateCommandMap(PATHS));

        originalHome = process.env.HOME;
        process.env.HOME = tmpHome;

        requests = [];
        responseBody = { id: 1 };
        originalFetch = globalThis.fetch;
        globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
            const urlStr = typeof url === 'string'
                ? url
                : url instanceof URL ? url.toString() : url.url;
            requests.push(`${init?.method ?? 'GET'} ${urlStr}`);

            return new Response(JSON.stringify(responseBody), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            });
        }) as typeof fetch;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;

        if (originalHome === undefined) delete process.env.HOME;
        else process.env.HOME = originalHome;

        rmSync(tmpHome, { recursive: true, force: true });
    });

    async function runCli(
        argv: string[],
        configure?: (cli: Cli) => void,
        overrides: Partial<CliOptions> = {},
    ): Promise<{ stdout: string; stderr: string; exitCode: number | undefined }> {
        const cli = createCli({
            name: 'testcli',
            description: 'A test CLI',
            version: '1.0.0',
            specPath: '/v3/api-docs',
            auth: new BasicAuthStrategy(),
            outputModes: ['json', 'table', 'quiet'],
            configPath,
            generatedDir,
            ...overrides,
        });
        configure?.(cli);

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
                // writeOut() waits for this callback.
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
                // Anything else (a CommanderError under exitOverride) carries the output with it.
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

    test.each([
        ['pets list -o curl', ['pets', 'list', '-o', 'curl'], [LIST_CURL]],
        ['pets list -ocurl', ['pets', 'list', '-ocurl'], [LIST_CURL]],
        ['-ocurl pets list', ['-ocurl', 'pets', 'list'], [LIST_CURL]],
        ['pets list -o=curl', ['pets', 'list', '-o=curl'], [LIST_CURL]],
        ['-o=curl pets list', ['-o=curl', 'pets', 'list'], [LIST_CURL]],
        ['pets delete 7 -o curl', ['pets', 'delete', '7', '-o', 'curl'], [DELETE_CURL]],
        ['pets delete 7 -ocurl', ['pets', 'delete', '7', '-ocurl'], [DELETE_CURL]],
        ['pets create --name x -ocurl', ['pets', 'create', '--name', 'x', '-ocurl'], [CREATE_CURL, '-d \'{"name":"x"}\'']],
        ['pets delete 7 -o curl-with-creds', ['pets', 'delete', '7', '-o', 'curl-with-creds'], [DELETE_CURL, CREDS_HEADER]],
        ['pets delete 7 -ocurl-with-creds', ['pets', 'delete', '7', '-ocurl-with-creds'], [DELETE_CURL, CREDS_HEADER]],
        ['-ocurl-with-creds pets delete 7', ['-ocurl-with-creds', 'pets', 'delete', '7'], [DELETE_CURL, CREDS_HEADER]],
        ['pets delete 7 -o=curl-with-creds', ['pets', 'delete', '7', '-o=curl-with-creds'], [DELETE_CURL, CREDS_HEADER]],
        ['-o=curl-with-creds pets delete 7', ['-o=curl-with-creds', 'pets', 'delete', '7'], [DELETE_CURL, CREDS_HEADER]],
        ['the last -o wins: -o json -o curl', ['pets', 'list', '-o', 'json', '-o', 'curl'], [LIST_CURL]],
    ])('%s prints the curl preview without sending the request', async (_label, argv, expected) => {
        const { stdout, exitCode } = await runCli(argv);

        expect(requests).toEqual([]);
        expect(exitCode).toBeUndefined();

        for (const fragment of expected) expect(stdout).toContain(fragment);
    });

    test('-ocurl leaves the Authorization header out of the preview', async () => {
        const { stdout } = await runCli(['pets', 'delete', '7', '-ocurl']);

        expect(requests).toEqual([]);
        expect(stdout).not.toContain('Authorization');
    });

    test.each([
        ['pets create --name x -o routine-step', ['pets', 'create', '--name', 'x', '-o', 'routine-step']],
        ['pets create --name x -oroutine-step', ['pets', 'create', '--name', 'x', '-oroutine-step']],
        ['-oroutine-step pets create --name x', ['-oroutine-step', 'pets', 'create', '--name', 'x']],
        ['pets create --name x -o=routine-step', ['pets', 'create', '--name', 'x', '-o=routine-step']],
        ['-o=routine-step pets create --name x', ['-o=routine-step', 'pets', 'create', '--name', 'x']],
    ])('%s prints the routine step without sending the request', async (_label, argv) => {
        const { stdout, exitCode } = await runCli(argv);

        expect(requests).toEqual([]);
        expect(exitCode).toBe(0);
        expect(stdout).toContain(CREATE_STEP);
    });

    test.each([
        ['pets list', ['pets', 'list']],
        ['the last -o wins: -o curl -o json', ['pets', 'list', '-o', 'curl', '-o', 'json']],
    ])('%s sends the request', async (_label, argv) => {
        const { stdout } = await runCli(argv);

        expect(requests).toEqual(['GET http://localhost:9999/pets']);
        expect(stdout).not.toContain('curl');
    });

    test.each([
        ['-vocurl', ['pets', 'list', '-vocurl'], 'curl'],
        ['-vo curl', ['pets', 'list', '-vo', 'curl'], 'curl'],
        ['-voroutine-step', ['pets', 'create', '--name', 'x', '-voroutine-step'], 'routine-step'],
    ])('%s (combined with a consumer-registered program flag) errors instead of sending the request', async (_label, argv, mode) => {
        // Commander reads `-o` out of the combined group, but the pre-parse
        // lookup can't know `-v` is a boolean, so the preview isn't installed.
        const { stderr, exitCode } = await runCli(argv, (cli) => {
            cli.command('verbose', (program) => {
                program.option('-v, --verbose', 'Verbose output');
            });
        });

        expect(requests).toEqual([]);
        expect(exitCode).toBe(1);
        expect(stderr).toContain(`"-o ${mode}"`);
    });

    test.each([
        ['--config staging pets list -ocurl', ['--config', 'staging', 'pets', 'list', '-ocurl'], 'curl \'http://localhost:7777/pets\''],
        ['--config staging --dry-run pets list', ['--config', 'staging', '--dry-run', 'pets', 'list'], 'http://localhost:7777/pets'],
        ['--config staging pets list -o curl-with-creds', ['--config', 'staging', 'pets', 'list', '-o', 'curl-with-creds'], `-H 'Authorization: Basic ${btoa('s:q')}'`],
    ])('%s previews against the selected environment (#180)', async (_label, argv, expected) => {
        const { stdout, exitCode } = await runCli(argv);

        expect(stdout).toContain(expected);
        expect(stdout).not.toContain('localhost:9999');
        expect(requests).toEqual([]);
        expect(exitCode).toBeUndefined();
    });

    // A query param the spec marks required is a Commander requiredOption (#206),
    // so a command without it never reaches the client, previews included.
    test.each([
        ['owners list', ['owners', 'list']],
        ['owners list --dry-run', ['owners', 'list', '--dry-run']],
        ['owners list -o curl', ['owners', 'list', '-o', 'curl']],
        ['owners list -o routine-step', ['owners', 'list', '-o', 'routine-step']],
    ])('%s without its required query param is rejected before any request', async (_label, argv) => {
        const { stdout, stderr, exitCode } = await runCli(argv);

        expect(requests).toEqual([]);
        expect(exitCode).toBe(1);
        expect(stdout).toBe('');
        expect(stderr).toContain("required option '--active <active>' not specified");
    });

    test('owners list --active true sends the request with the param', async () => {
        await runCli(['owners', 'list', '--active', 'true']);

        expect(requests).toEqual(['GET http://localhost:9999/owners?active=true']);
    });

    test('-o=json leaves program.opts().o as json, like -o json', async () => {
        let program: Command | undefined;

        await runCli(['pets', 'list', '-o=json'], (cli) => {
            cli.command('capture', (p) => {
                program = p;
            });
        });

        expect(program).toBeDefined();
        expect(program!.opts().o).toBe('json');
    });

    describe('-o output modes (#217)', () => {
        const PETS = [{ id: 1, name: 'Rex' }, { id: 2, name: 'Tom' }];
        const FORMATS = 'json, table, quiet, routine-step, curl, curl-with-creds';
        // The shared `apijack` binary passes no `outputModes`.
        const SHARED_BINARY = { outputModes: undefined };

        beforeEach(() => {
            responseBody = PETS;
        });

        test.each([
            ['a custom bin', {}],
            ['the shared binary', SHARED_BINARY],
        ])('-o table prints a table on %s', async (_label, overrides) => {
            const { stdout, exitCode } = await runCli(['pets', 'list', '-o', 'table'], undefined, overrides);

            expect(requests).toEqual(['GET http://localhost:9999/pets']);
            expect(exitCode).toBeUndefined();
            expect(stdout).toContain('┌');
            expect(stdout).toContain('Rex');
            expect(stdout).not.toContain('"name"');
        });

        test.each([
            ['a custom bin', {}],
            ['the shared binary', SHARED_BINARY],
        ])('-o quiet sends the request and prints nothing on %s', async (_label, overrides) => {
            const { stdout, exitCode } = await runCli(['pets', 'list', '-o', 'quiet'], undefined, overrides);

            expect(requests).toEqual(['GET http://localhost:9999/pets']);
            expect(exitCode).toBeUndefined();
            expect(stdout).toBe('');
        });

        test.each([
            ['-o json', ['pets', 'list', '-o', 'json']],
            ['no -o', ['pets', 'list']],
            ['-o json over --table', ['--table', 'pets', 'list', '-o', 'json']],
        ])('%s prints JSON', async (_label, argv) => {
            const { stdout } = await runCli(argv);

            expect(JSON.parse(stdout)).toEqual(PETS);
        });

        test('--table still prints a table where it is registered', async () => {
            const { stdout } = await runCli(['--table', 'pets', 'list']);

            expect(stdout).toContain('┌');
        });

        test.each([
            ['pets list -o yaml', ['pets', 'list', '-o', 'yaml'], 'yaml'],
            ['pets list -oyaml', ['pets', 'list', '-oyaml'], 'yaml'],
            // Named as read, without the `=` (#231).
            ['pets list -o=jsno', ['pets', 'list', '-o=jsno'], 'jsno'],
            ['-o=jsno pets list', ['-o=jsno', 'pets', 'list'], 'jsno'],
            ['-o yaml pets list', ['-o', 'yaml', 'pets', 'list'], 'yaml'],
            ['pets delete 7 -o out.json', ['pets', 'delete', '7', '-o', 'out.json'], 'out.json'],
        ])('%s fails without sending the request', async (_label, argv, value) => {
            for (const overrides of [{}, SHARED_BINARY]) {
                requests = [];
                const { stdout, stderr, exitCode } = await runCli(argv, undefined, overrides);

                expect(requests).toEqual([]);
                expect(exitCode).toBe(1);
                expect(stdout).toBe('');
                expect(stderr).toContain(`argument '${value}' is invalid`);
                expect(stderr).toContain(`Expected one of: ${FORMATS}.`);
            }
        });

        test('under exitOverride an unknown -o is reported once and thrown, not sent (#231)', async () => {
            // Registrars get the root program, so a project command can turn on exitOverride.
            const err = await runCli(['pets', 'list', '-o=bad'], (cli) => {
                cli.command('own-exit', (p) => {
                    p.exitOverride();
                });
            }).then(() => undefined, (e: Error & { code?: string; stderr?: string }) => e);

            expect(requests).toEqual([]);
            expect(err?.code).toBe('commander.error');
            expect(err?.stderr?.match(/is invalid/g)).toEqual(['is invalid']);
            expect(err?.stderr).toContain(`argument 'bad' is invalid. Expected one of: ${FORMATS}.`);
        });

        test('a mode left out of outputModes is rejected, and -o json still works', async () => {
            const rejected = await runCli(['pets', 'list', '-o', 'table'], undefined, { outputModes: ['json'] });

            expect(requests).toEqual([]);
            expect(rejected.exitCode).toBe(1);
            expect(rejected.stderr).toContain('Expected one of: json, routine-step, curl, curl-with-creds.');

            const json = await runCli(['pets', 'list', '-o', 'json'], undefined, { outputModes: ['json'] });

            expect(json.exitCode).toBeUndefined();
            expect(JSON.parse(json.stdout)).toEqual(PETS);
        });

        test.each([
            ['a custom bin', {}],
            ['the shared binary', SHARED_BINARY],
        ])('the -o help lists exactly the accepted formats on %s', async (_label, overrides) => {
            const { stdout } = await runCli(['--help'], undefined, overrides);

            expect(stdout).toContain(`Output format (${FORMATS})`);
        });
    });
});
