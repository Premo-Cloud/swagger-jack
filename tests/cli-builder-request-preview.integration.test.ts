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

    describe('a project command that declares its own -o (#233)', () => {
        interface Seen { out?: string; hadSession?: boolean }

        // `export -o, --out <path>`: it records what it got and calls the API through
        // ctx.client, so `requests` shows whether that call was sent or captured.
        function exportCommand(seen: Seen, opts: { requiresAuth?: boolean } = {}) {
            return (cli: Cli) => {
                cli.command('export', (program, ctx) => {
                    program
                        .command('export')
                        .option('-o, --out <path>', 'File to write', 'pets.csv')
                        .action(async (o: { out: string }) => {
                            seen.out = o.out;
                            seen.hadSession = ctx.session !== null;
                            await (ctx.client as { listPets: () => Promise<unknown> }).listPets();
                        });
                }, opts);
            };
        }

        function writeAliases(aliases: Record<string, string>): void {
            writeFileSync(join(tmpHome, '.testcli', 'aliases.json'), JSON.stringify(aliases));
        }

        const SENT = ['GET http://localhost:9999/pets'];

        test.each([
            ['a file name', 'mine.csv'],
            ['json', 'json'],
            ['table', 'table'],
            ['curl', 'curl'],
            ['curl-with-creds', 'curl-with-creds'],
            ['routine-step', 'routine-step'],
        ])('-o %s reaches the command, and its API call is sent', async (_label, value) => {
            for (const argv of [['export', '-o', value], ['export', `-o${value}`]]) {
                const seen: Seen = {};
                requests = [];
                const { stdout, stderr, exitCode } = await runCli(argv, exportCommand(seen));

                expect({ argv, out: seen.out, exitCode, stderr }).toEqual({ argv, out: value, exitCode: undefined, stderr: '' });
                expect(requests).toEqual(SENT);
                // No preview, no routine step.
                expect(stdout).toBe('');
            }
        });

        test('without -o the command gets its default', async () => {
            const seen: Seen = {};
            await runCli(['export'], exportCommand(seen));

            expect(seen.out).toBe('pets.csv');
        });

        test('a requiresAuth command with -o curl still gets its session', async () => {
            const seen: Seen = {};
            const { exitCode } = await runCli(['export', '-o', 'curl'], exportCommand(seen, { requiresAuth: true }));

            expect(exitCode).toBeUndefined();
            expect(seen).toEqual({ out: 'curl', hadSession: true });
            expect(requests).toEqual(SENT);
        });

        test('--dry-run still previews the command\'s requests', async () => {
            const seen: Seen = {};
            const { exitCode } = await runCli(['export', '-o', 'x.csv', '--dry-run'], exportCommand(seen));

            expect(exitCode).toBeUndefined();
            expect(seen.out).toBe('x.csv');
            expect(requests).toEqual([]);
        });

        test('-o before the command is rejected: the program has no -o for this run', async () => {
            const seen: Seen = {};
            const { stderr, exitCode } = await runCli(['-o', 'json', 'export'], exportCommand(seen));

            expect(exitCode).toBe(1);
            expect(stderr).toContain("unknown option '-o'");
            expect(seen.out).toBeUndefined();
            expect(requests).toEqual([]);
        });

        describe('nested commands', () => {
            // `data export` declares -o; `reports` declares it for `reports weekly`.
            // `data` and `reports` have options of their own, given before the subcommand.
            function configure(got: Record<string, string | undefined>) {
                return (cli: Cli) => {
                    cli.command('data', (program, ctx) => {
                        const callApi = () => (ctx.client as { listPets: () => Promise<unknown> }).listPets();
                        const data = program.command('data')
                            .option('-s, --since <days>')
                            .option('-v, --verbose');
                        data.command('export')
                            .option('-o, --out <path>')
                            .action(async (o: { out?: string }) => {
                                got.out = o.out;
                                await callApi();
                            });

                        const reports = program.command('reports').option('-o, --out <path>');
                        reports.command('weekly').action(async (_o, cmd: Command) => {
                            got.out = cmd.optsWithGlobals<{ out?: string }>().out;
                            await callApi();
                        });
                    });
                };
            }

            test.each([
                ['data export -o curl', ['data', 'export', '-o', 'curl']],
                ['data --verbose export -o curl', ['data', '--verbose', 'export', '-o', 'curl']],
                ['data --since 7 export -o curl', ['data', '--since', '7', 'export', '-o', 'curl']],
                ['data --since=7 export -o curl', ['data', '--since=7', 'export', '-o', 'curl']],
                ['data -vs 7 export -o curl', ['data', '-vs', '7', 'export', '-o', 'curl']],
                ['reports weekly -o curl (the parent declares -o)', ['reports', 'weekly', '-o', 'curl']],
            ])('%s reaches the command, and its API call is sent', async (_label, argv) => {
                const got: Record<string, string | undefined> = {};
                const { exitCode } = await runCli(argv, configure(got));

                expect(exitCode).toBeUndefined();
                expect(got.out).toBe('curl');
                expect(requests).toEqual(SENT);
            });

            test('a multi-token alias to a nested owner owns -o', async () => {
                writeAliases({ 'd x': 'data export' });
                const got: Record<string, string | undefined> = {};
                const { exitCode } = await runCli(['d', 'x', '-o', 'mine.csv'], configure(got));

                expect(exitCode).toBeUndefined();
                expect(got.out).toBe('mine.csv');
            });
        });

        test('a command reached through an alias owns -o', async () => {
            writeAliases({ ex: 'export' });
            const seen: Seen = {};
            const { exitCode } = await runCli(['ex', '-o', 'mine.csv'], exportCommand(seen));

            expect(exitCode).toBeUndefined();
            expect(seen.out).toBe('mine.csv');
        });

        test('an alias that shadows a real command routes the check the way argv is routed', async () => {
            // Ignored aliases (each shadows a real command), as at parse time.
            writeAliases({ 'pets list': 'export', 'export': 'pets list' });
            responseBody = [{ id: 1, name: 'Rex' }];
            const seen: Seen = {};

            const table = await runCli(['pets', 'list', '-o', 'table'], exportCommand(seen));

            expect(table.exitCode).toBeUndefined();
            expect(table.stdout).toContain('Rex');
            expect(table.stdout).toContain('│');

            const own = await runCli(['export', '-o', 'mine.csv'], exportCommand(seen));

            expect(own.exitCode).toBeUndefined();
            expect(seen.out).toBe('mine.csv');
        });

        test('a project command without its own -o keeps the program\'s -o', async () => {
            const configure = (cli: Cli) => {
                exportCommand({})(cli);
                cli.command('sync', (program, ctx) => {
                    program.command('sync').action(async () => {
                        await (ctx.client as { listPets: () => Promise<unknown> }).listPets();
                    });
                });
            };
            const { exitCode } = await runCli(['sync', '-o', 'curl'], configure);

            expect(exitCode).toBeUndefined();
            // Previewed, as before #233.
            expect(requests).toEqual([]);
        });

        test('requests a registrar makes while registering stay previewed', async () => {
            const configure = (cli: Cli) => {
                exportCommand({})(cli);
                cli.command('dynamic', async (program, ctx) => {
                    await (ctx.client as { listPets: () => Promise<unknown> }).listPets();
                    program.command('dynamic').action(() => {});
                });
            };

            for (const argv of [['pets', 'list', '--dry-run'], ['pets', 'list', '-o', 'curl']]) {
                requests = [];
                const { exitCode } = await runCli(argv, configure);

                expect({ argv, exitCode, requests }).toEqual({ argv, exitCode: undefined, requests: [] });
            }
        });

        test.each([
            ['-o curl', ['pets', 'list', '-o', 'curl'], [LIST_CURL], false],
            ['-o curl-with-creds', ['pets', 'delete', '7', '-o', 'curl-with-creds'], [DELETE_CURL, CREDS_HEADER], false],
            ['-o routine-step', ['pets', 'list', '-o', 'routine-step'], ['command: pets list'], false],
            ['-o routine-step in front', ['-o', 'routine-step', 'pets', 'list'], ['command: pets list'], false],
            ['--dry-run', ['pets', 'list', '--dry-run'], ['GET'], false],
            ['-o table', ['pets', 'list', '-o', 'table'], ['Rex', '│'], true],
            ['-o json', ['pets', 'list', '-o', 'json'], ['"name": "Rex"'], true],
        ])('generated commands keep %s next to a command that owns -o', async (_label, argv, expected, sends) => {
            responseBody = [{ id: 1, name: 'Rex' }];
            const { stdout, exitCode } = await runCli(argv, exportCommand({}));

            expect(exitCode === undefined || exitCode === 0).toBe(true);
            expect(requests.length > 0).toBe(sends);

            for (const fragment of expected) expect(stdout).toContain(fragment);
        });

        test('generated commands keep -o quiet and reject other -o values next to a command that owns -o', async () => {
            const quiet = await runCli(['pets', 'list', '-o', 'quiet'], exportCommand({}));

            expect(quiet.stdout).toBe('');
            expect(requests).toEqual(SENT);

            requests = [];
            const bad = await runCli(['pets', 'list', '-o', 'mine.csv'], exportCommand({}));

            expect(bad.exitCode).toBe(1);
            expect(bad.stderr).toContain("argument 'mine.csv' is invalid");
            expect(requests).toEqual([]);
        });
    });

    describe('request previews on project commands (#235)', () => {
        interface Seen { dryRun?: boolean; got?: unknown }

        // `sync` calls the API through ctx.client and records what came back.
        function syncCommand(seen: Seen, opts: { supportsDryRun?: boolean; nested?: boolean } = {}) {
            return (cli: Cli) => {
                cli.command('sync', (program, ctx) => {
                    const parent = opts.nested ? program.command('jobs') : program;
                    parent.command('sync').action(async () => {
                        seen.dryRun = ctx.dryRun;
                        seen.got = await (ctx.client as { deletePet: (id: number) => Promise<unknown> }).deletePet(7);
                    });
                }, { supportsDryRun: opts.supportsDryRun });
            };
        }

        const WARNING = (path: string, mode: string) =>
            `warning: "${path}" doesn't declare ${mode} support (supportsDryRun), so it runs: only its requests through ctx.client are previewed.\n`;

        test.each([
            ['--dry-run', ['sync', '--dry-run']],
            ['-o curl', ['sync', '-o', 'curl']],
            ['-o curl-with-creds', ['sync', '-o', 'curl-with-creds']],
        ])('without supportsDryRun, %s runs the command with a warning, and stdout unchanged', async (mode, argv) => {
            const seen: Seen = {};
            const { stdout, stderr, exitCode } = await runCli(argv, syncCommand(seen));

            expect(exitCode).toBeUndefined();
            expect(stderr).toBe(WARNING('sync', mode));
            expect(stdout).toBe('');
            // As before #235: held back, and the command gets the captured request.
            expect(requests).toEqual([]);
            expect(seen.got).toMatchObject({ method: 'DELETE', url: 'http://localhost:9999/pets/7' });
            expect(seen.dryRun).toBe(true);
        });

        test.each([
            ['--dry-run', ['sync', '--dry-run'], ['DELETE http://localhost:9999/pets/7']],
            ['-o curl', ['sync', '-o', 'curl'], [DELETE_CURL]],
            ['-o curl-with-creds', ['sync', '-o', 'curl-with-creds'], [DELETE_CURL, CREDS_HEADER]],
        ])('with supportsDryRun, %s prints the command\'s requests and sends nothing', async (_mode, argv, expected) => {
            const seen: Seen = {};
            const { stdout, stderr, exitCode } = await runCli(argv, syncCommand(seen, { supportsDryRun: true }));

            expect(exitCode).toBeUndefined();
            expect(stderr).toBe('');
            expect(requests).toEqual([]);
            expect(seen.dryRun).toBe(true);

            for (const fragment of expected) expect(stdout).toContain(fragment);
        });

        test('with supportsDryRun, an ordinary run sends its requests and ctx.dryRun is false', async () => {
            const seen: Seen = {};
            const { stdout, stderr, exitCode } = await runCli(['sync'], syncCommand(seen, { supportsDryRun: true }));

            expect(exitCode).toBeUndefined();
            expect({ stdout, stderr }).toEqual({ stdout: '', stderr: '' });
            expect(requests).toEqual(['DELETE http://localhost:9999/pets/7']);
            expect(seen.dryRun).toBe(false);
        });

        test('supportsDryRun covers a nested command, and the warning names its path', async () => {
            const opted: Seen = {};
            const optedRun = await runCli(['jobs', 'sync', '--dry-run'], syncCommand(opted, { supportsDryRun: true, nested: true }));

            expect(optedRun.stderr).toBe('');
            expect(optedRun.stdout).toContain('DELETE http://localhost:9999/pets/7');

            const plain = await runCli(['jobs', 'sync', '--dry-run'], syncCommand({}, { nested: true }));

            expect(plain.stderr).toBe(WARNING('jobs sync', '--dry-run'));
        });

        test('a command can still write its own ctx.dryRun', async () => {
            let own: unknown;
            const { exitCode, stderr } = await runCli(['own', '--dry-run'], (cli) => {
                cli.command('own', (program, ctx) => {
                    program.command('own').action((_o, cmd: Command) => {
                        Object.assign(ctx, { dryRun: cmd.optsWithGlobals<{ dryRun?: boolean }>().dryRun === true ? 'mine' : 'no' });
                        own = ctx.dryRun;
                    });
                });
            });

            expect(exitCode).toBeUndefined();
            expect(own).toBe('mine');
            expect(stderr).toContain('warning: "own"');
        });

        test('--dry-run -o routine-step prints the template, with no warning', async () => {
            const { stdout, stderr, exitCode } = await runCli(['sync', '--dry-run', '-o', 'routine-step'], syncCommand({}));

            expect(exitCode).toBe(0);
            expect(stdout).toContain('command: sync');
            expect(stderr).toBe('');
        });

        describe('a command that runs another', () => {
            // `outer` runs `inner` (or a generated command) through the program,
            // then makes a request of its own.
            function configure(innerArgv: string[], opts: { outer?: boolean; inner?: boolean }) {
                return (cli: Cli) => {
                    cli.command('outer', (program, ctx) => {
                        program.command('outer').action(async () => {
                            await program.parseAsync(innerArgv, { from: 'user' });
                            await (ctx.client as { listPets: () => Promise<unknown> }).listPets();
                            console.log('outer done');
                        });
                    }, { supportsDryRun: opts.outer });
                    cli.command('inner', (program, ctx) => {
                        program.command('inner').action(async () => {
                            await (ctx.client as { deletePet: (id: number) => Promise<unknown> }).deletePet(7);
                        });
                    }, { supportsDryRun: opts.inner });
                };
            }

            test('an opted-in command running a generated one prints that preview once', async () => {
                const { stdout } = await runCli(['outer', '--dry-run'], configure(['pets', 'delete', '7'], { outer: true }));

                expect(stdout.match(/DELETE http:\/\/localhost:9999\/pets\/7/g)).toHaveLength(1);
                // Its own request, after the inner run, is still printed.
                expect(stdout).toContain('GET http://localhost:9999/pets');
            });

            test('a command that hasn\'t opted in prints only what the opted-in one it runs prints', async () => {
                const { stdout } = await runCli(['outer', '--dry-run'], configure(['inner'], { inner: true }));

                expect(stdout).toContain('DELETE http://localhost:9999/pets/7');
                expect(stdout).not.toContain('GET http://localhost:9999/pets\n');
                expect(stdout.endsWith('outer done\n')).toBe(true);
            });
        });

        test('generated commands are unchanged: no warning, one preview', async () => {
            const { stdout, stderr } = await runCli(['pets', 'delete', '7', '--dry-run'], syncCommand({}));

            expect(stderr).toBe('');
            expect(stdout.match(/DELETE http:\/\/localhost:9999\/pets\/7/g)).toHaveLength(1);
            expect(requests).toEqual([]);
        });
    });
});
