import { describe, test, expect, afterEach } from 'bun:test';
import { errorHintLoadAdvice, loadProjectAuth, loadProjectCommands, loadProjectDispatchers, loadProjectErrorHint, loadProjectPlugins, loadProjectResolvers } from '../src/project-loader';
import { mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const testRoot = join(tmpdir(), 'apijack-loader-test-' + Date.now());

describe('loadProjectAuth()', () => {
    afterEach(() => {
        rmSync(testRoot, { recursive: true, force: true });
    });

    test('returns null strategy and onChallenge when no auth.ts exists', async () => {
        mkdirSync(testRoot, { recursive: true });
        const result = await loadProjectAuth(testRoot);
        expect(result.strategy).toBeNull();
        expect(result.onChallenge).toBeNull();
    });

    test('loads auth strategy from auth.ts', async () => {
        mkdirSync(testRoot, { recursive: true });
        writeFileSync(join(testRoot, 'auth.ts'), `
            export default {
                async authenticate(config) {
                    return { headers: { Authorization: 'Custom test' } };
                },
                async restore(cached) {
                    return cached;
                },
            };
        `);

        const result = await loadProjectAuth(testRoot);
        expect(result.strategy).not.toBeNull();
        expect(typeof result.strategy!.authenticate).toBe('function');
        expect(result.onChallenge).toBeNull();
    });

    test('loads onChallenge from auth.ts', async () => {
        const root = join(tmpdir(), 'apijack-loader-onchallenge-' + Date.now());
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, 'auth.ts'), `
            export async function onChallenge(status, body) {
                return { retry: 'true' };
            }
        `);

        try {
            const result = await loadProjectAuth(root);
            expect(result.strategy).toBeNull();
            expect(typeof result.onChallenge).toBe('function');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('loadProjectCommands()', () => {
    afterEach(() => {
        rmSync(testRoot, { recursive: true, force: true });
    });

    test('returns empty array when no commands/ dir exists', async () => {
        mkdirSync(testRoot, { recursive: true });
        const result = await loadProjectCommands(testRoot);
        expect(result).toEqual([]);
    });

    test('loads command registrars from commands/*.ts', async () => {
        const cmdDir = join(testRoot, 'commands');
        mkdirSync(cmdDir, { recursive: true });
        writeFileSync(join(cmdDir, 'deploy.ts'), `
            export const name = 'deploy';
            export default function register(program, ctx) {
                program.command('deploy').action(() => {});
            }
        `);

        const result = await loadProjectCommands(testRoot);
        expect(result).toHaveLength(1);
        expect(result[0]!.name).toBe('deploy');
        expect(typeof result[0]!.registrar).toBe('function');
    });

    test('loads multiple commands', async () => {
        const cmdDir = join(testRoot, 'commands');
        mkdirSync(cmdDir, { recursive: true });
        writeFileSync(join(cmdDir, 'a.ts'), `
            export const name = 'a';
            export default function register(program, ctx) {}
        `);
        writeFileSync(join(cmdDir, 'b.ts'), `
            export const name = 'b';
            export default function register(program, ctx) {}
        `);

        const result = await loadProjectCommands(testRoot);
        expect(result).toHaveLength(2);
    });
});

describe('loadProjectDispatchers()', () => {
    afterEach(() => {
        rmSync(testRoot, { recursive: true, force: true });
    });

    test('returns empty array when no dispatchers/ dir exists', async () => {
        mkdirSync(testRoot, { recursive: true });
        const result = await loadProjectDispatchers(testRoot);
        expect(result).toEqual([]);
    });

    test('loads dispatcher handlers from dispatchers/*.ts', async () => {
        const dispDir = join(testRoot, 'dispatchers');
        mkdirSync(dispDir, { recursive: true });
        writeFileSync(join(dispDir, 'notify.ts'), `
            export const name = 'notify';
            export default async function handle(args, positionalArgs, ctx) {
                return { sent: true };
            }
        `);

        const result = await loadProjectDispatchers(testRoot);
        expect(result).toHaveLength(1);
        expect(result[0]!.name).toBe('notify');
        expect(typeof result[0]!.handler).toBe('function');
        expect(result[0]!.requiresAuth).toBeUndefined();
    });

    test('reads requiresAuth export from dispatcher module', async () => {
        const dispDir = join(testRoot, 'dispatchers');
        mkdirSync(dispDir, { recursive: true });
        writeFileSync(join(dispDir, 'notify-auth.ts'), `
            export const name = 'notify-auth';
            export const requiresAuth = true;
            export default async function handle(args, positionalArgs, ctx) {
                return { sent: true };
            }
        `);

        const result = await loadProjectDispatchers(testRoot);
        expect(result).toHaveLength(1);
        expect(result[0]!.requiresAuth).toBe(true);
    });
});

describe('loadProjectCommands() — requiresAuth', () => {
    afterEach(() => {
        rmSync(testRoot, { recursive: true, force: true });
    });

    test('reads requiresAuth export from command module', async () => {
        const cmdDir = join(testRoot, 'commands');
        mkdirSync(cmdDir, { recursive: true });
        writeFileSync(join(cmdDir, 'deploy-auth.ts'), `
            export const name = 'deploy-auth';
            export const requiresAuth = true;
            export default function register(program, ctx) {
                program.command('deploy-auth').action(() => {});
            }
        `);

        const result = await loadProjectCommands(testRoot);
        expect(result).toHaveLength(1);
        expect(result[0]!.requiresAuth).toBe(true);
    });

    test('leaves requiresAuth undefined when the export is missing', async () => {
        const cmdDir = join(testRoot, 'commands');
        mkdirSync(cmdDir, { recursive: true });
        writeFileSync(join(cmdDir, 'deploy-no-auth.ts'), `
            export const name = 'deploy-no-auth';
            export default function register(program, ctx) {}
        `);

        const result = await loadProjectCommands(testRoot);
        expect(result[0]!.requiresAuth).toBeUndefined();
    });

    test('ignores non-boolean requiresAuth values', async () => {
        const cmdDir = join(testRoot, 'commands');
        mkdirSync(cmdDir, { recursive: true });
        writeFileSync(join(cmdDir, 'deploy-bad-auth.ts'), `
            export const name = 'deploy-bad-auth';
            export const requiresAuth = 'yes';
            export default function register(program, ctx) {}
        `);

        const result = await loadProjectCommands(testRoot);
        expect(result[0]!.requiresAuth).toBeUndefined();
    });
});

describe('loadProjectCommands() — supportsDryRun (#235)', () => {
    afterEach(() => {
        rmSync(testRoot, { recursive: true, force: true });
    });

    test.each([
        ['true', 'export const supportsDryRun = true;', true],
        ['false', 'export const supportsDryRun = false;', false],
        ['missing', '', undefined],
    ])('supportsDryRun %s', async (label, line, expected) => {
        const cmdDir = join(testRoot, 'commands');
        mkdirSync(cmdDir, { recursive: true });
        const name = `dry-${label.replace(/\W+/g, '-')}`;
        writeFileSync(join(cmdDir, `${name}.ts`), `
            export const name = '${name}';
            ${line}
            export default function register(program, ctx) {}
        `);

        const result = await loadProjectCommands(testRoot);
        expect(result).toHaveLength(1);
        expect(result[0]!.supportsDryRun).toBe(expected);
    });
});

describe('loadProjectCommands() — an invalid supportsDryRun (#235)', () => {
    afterEach(() => {
        rmSync(testRoot, { recursive: true, force: true });
    });

    test('a non-boolean supportsDryRun is ignored with a warning naming the file', async () => {
        const cmdDir = join(testRoot, 'commands');
        mkdirSync(cmdDir, { recursive: true });
        writeFileSync(join(cmdDir, 'dry-not-boolean.ts'), `
            export const supportsDryRun = 'yes';
            export default function register(program, ctx) {}
        `);

        const errors: string[] = [];
        const origError = console.error;
        console.error = (...args: unknown[]) => errors.push(args.join(' '));

        try {
            const result = await loadProjectCommands(testRoot);
            expect(result[0]!.supportsDryRun).toBeUndefined();
        } finally {
            console.error = origError;
        }

        expect(errors).toEqual(['Warning: .apijack/commands/dry-not-boolean.ts: supportsDryRun must be true or false; ignoring "yes"']);
    });
});

describe('loadProjectResolvers()', () => {
    afterEach(() => {
        rmSync(testRoot, { recursive: true, force: true });
    });

    test('returns empty map when no resolvers/ dir exists', async () => {
        mkdirSync(testRoot, { recursive: true });
        const result = await loadProjectResolvers(testRoot);
        expect(result.size).toBe(0);
    });

    test('loads resolver functions from resolvers/*.ts (name from export)', async () => {
        const resDir = join(testRoot, 'resolvers');
        mkdirSync(resDir, { recursive: true });
        writeFileSync(join(resDir, 'lookup.ts'), `
            export const name = '_my_lookup';
            export default (argsStr) => 'resolved:' + argsStr;
        `);

        const result = await loadProjectResolvers(testRoot);
        expect(result.size).toBe(1);
        expect(result.has('_my_lookup')).toBe(true);
        expect(result.get('_my_lookup')!('hello')).toBe('resolved:hello');
    });

    test('falls back to filename when export name is missing', async () => {
        const resDir = join(testRoot, 'resolvers');
        mkdirSync(resDir, { recursive: true });
        writeFileSync(join(resDir, '_from_file.ts'), `
            export default () => 42;
        `);

        const result = await loadProjectResolvers(testRoot);
        expect(result.size).toBe(1);
        expect(result.has('_from_file')).toBe(true);
        expect(result.get('_from_file')!()).toBe(42);
    });

    test('skips resolvers whose name does not start with "_"', async () => {
        const resDir = join(testRoot, 'resolvers');
        mkdirSync(resDir, { recursive: true });
        writeFileSync(join(resDir, 'bad.ts'), `
            export const name = 'no_underscore';
            export default () => 'x';
        `);

        const result = await loadProjectResolvers(testRoot);
        expect(result.size).toBe(0);
    });

    test('skips resolvers whose filename does not start with "_" when no export name', async () => {
        const resDir = join(testRoot, 'resolvers');
        mkdirSync(resDir, { recursive: true });
        writeFileSync(join(resDir, 'plainname.ts'), `
            export default () => 'x';
        `);

        const result = await loadProjectResolvers(testRoot);
        expect(result.size).toBe(0);
    });

    test('skips resolvers whose name collides with a built-in', async () => {
        const resDir = join(testRoot, 'resolvers');
        mkdirSync(resDir, { recursive: true });
        writeFileSync(join(resDir, 'uuid.ts'), `
            export const name = '_uuid';
            export default () => 'overridden';
        `);

        const result = await loadProjectResolvers(testRoot);
        expect(result.size).toBe(0);
    });
});

describe('loadProjectPlugins()', () => {
    const makeRoot = (suffix: string) =>
        join(tmpdir(), `apijack-loader-plugins-${suffix}-${Date.now()}-${Math.random().toString(36).slice(2)}`);

    test('returns empty array when no plugins.ts exists', async () => {
        const root = makeRoot('none');
        mkdirSync(root, { recursive: true });
        try {
            const result = await loadProjectPlugins(root);
            expect(result).toEqual([]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('loads plugin instances from plugins.ts default export', async () => {
        const root = makeRoot('default');
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, 'plugins.ts'), `
            export default [
                { name: 'alpha', version: '1.0.0' },
                { name: 'beta' },
            ];
        `);

        try {
            const result = await loadProjectPlugins(root);
            expect(result).toHaveLength(2);
            expect(result[0]!.name).toBe('alpha');
            expect(result[0]!.version).toBe('1.0.0');
            expect(result[1]!.name).toBe('beta');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('returns empty array when default export is not an array', async () => {
        const root = makeRoot('not-array');
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, 'plugins.ts'), `
            export default { name: 'not-an-array' };
        `);

        try {
            const result = await loadProjectPlugins(root);
            expect(result).toEqual([]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('returns empty array when plugins.ts has no default export', async () => {
        const root = makeRoot('no-default');
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, 'plugins.ts'), `
            export const plugins = [{ name: 'named-export-only' }];
        `);

        try {
            const result = await loadProjectPlugins(root);
            expect(result).toEqual([]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('filters out null, primitives, and array entries', async () => {
        const root = makeRoot('filter');
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, 'plugins.ts'), `
            export default [
                { name: 'good' },
                null,
                undefined,
                'string-entry',
                42,
                [{ name: 'nested-array' }],
                { name: 'also-good' },
            ];
        `);

        try {
            const result = await loadProjectPlugins(root);
            expect(result).toHaveLength(2);
            expect(result.map(p => p.name)).toEqual(['good', 'also-good']);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('returns empty array when plugins.ts throws on import', async () => {
        const root = makeRoot('throws');
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, 'plugins.ts'), `
            throw new Error('boom');
        `);

        try {
            const result = await loadProjectPlugins(root);
            expect(result).toEqual([]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('loadProjectErrorHint()', () => {
    // A fresh directory per case: import() caches a module by its path.
    async function withHintFile(source: string | null, check: (dir: string) => Promise<void>): Promise<void> {
        const dir = join(tmpdir(), `apijack-loader-error-hint-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
        mkdirSync(dir, { recursive: true });

        if (source !== null) writeFileSync(join(dir, 'error-hint.ts'), source);

        try {
            await check(dir);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }

    test('returns undefined when no error-hint.ts exists', async () => {
        await withHintFile(null, async (dir) => {
            expect(await loadProjectErrorHint(dir)).toBeUndefined();
        });
    });

    test('loads the default export as the hint function', async () => {
        await withHintFile('export default (error) => (error?.status === 503 ? \'try again\' : undefined);\n', async (dir) => {
            const hint = await loadProjectErrorHint(dir);

            expect(hint?.({ status: 503, body: '' })).toBe('try again');
            expect(hint?.({ status: 500, body: '' })).toBeUndefined();
        });
    });

    /** Run `fn`, returning what it wrote through console.error. */
    async function captureErrors(fn: () => Promise<unknown>): Promise<string> {
        const lines: string[] = [];
        const orig = console.error;
        console.error = (...args: unknown[]) => lines.push(args.join(' '));

        try {
            await fn();
        } finally {
            console.error = orig;
        }

        return lines.join('\n');
    }

    test('ignores a default export that is not a function, and says so', async () => {
        await withHintFile('export default \'not a function\';\n', async (dir) => {
            let hint: unknown = 'unset';
            const warned = await captureErrors(async () => {
                hint = await loadProjectErrorHint(dir);
            });

            expect(hint).toBeUndefined();
            expect(warned).toContain('error-hint.ts has no function as its default export');
        });
    });

    test('a hint exported only by name gets a warning that names the fix', async () => {
        await withHintFile('export const errorHint = () => \'x\';\n', async (dir) => {
            let hint: unknown = 'unset';
            const warned = await captureErrors(async () => {
                hint = await loadProjectErrorHint(dir);
            });

            expect(hint).toBeUndefined();
            expect(warned).toContain('exports "errorHint" by name');
            expect(warned).toContain('export default errorHint');
        });
    });

    test('the warning names the export that looks like the hint, not a helper beside it', async () => {
        await withHintFile(
            'export function isMaintenance() { return false; }\nexport const errorHint = () => \'x\';\n',
            async (dir) => {
                const warned = await captureErrors(() => loadProjectErrorHint(dir));

                expect(warned).toContain('exports "errorHint" by name');
            },
        );
    });

    test('a hint that imports @apijack/core where it is not installed gets an install hint', async () => {
        await withHintFile(
            'import { isApiError } from \'@apijack/core\';\nexport default (e) => (isApiError(e) ? \'x\' : undefined);\n',
            async (dir) => {
                // An empty node_modules: the package is missing, and Bun, which only
                // auto-installs where there is no node_modules, won't fetch it.
                mkdirSync(join(dir, 'node_modules'));
                let hint: unknown = 'unset';
                const warned = await captureErrors(async () => {
                    hint = await loadProjectErrorHint(dir);
                });

                expect(hint).toBeUndefined();
                expect(warned).toContain('failed to load error hint');
                expect(warned).toContain('bun add -d @apijack/core');
            },
        );
    });

    test('the documented form, a type-only import, loads where @apijack/core is not installed', async () => {
        await withHintFile(
            'import type { ErrorHint } from \'@apijack/core\';\n'
            + 'const errorHint: ErrorHint = (error) =>\n'
            + '  typeof error === \'object\' && error !== null && \'status\' in error && error.status === 503 ? \'down\' : undefined;\n'
            + 'export default errorHint;\n',
            async (dir) => {
                mkdirSync(join(dir, 'node_modules'));
                let hint: ((e: unknown) => string | undefined) | undefined;
                const warned = await captureErrors(async () => {
                    hint = await loadProjectErrorHint(dir);
                });

                expect(warned).toBe('');
                expect(hint?.({ status: 503, body: '' })).toBe('down');
            },
        );
    });

    test('a default export that is not a function is not blamed on an unrelated helper', async () => {
        await withHintFile('export default \'x\';\nexport function helper() {}\n', async (dir) => {
            const warned = await captureErrors(() => loadProjectErrorHint(dir));

            expect(warned).toContain('has no function as its default export');
            expect(warned).not.toContain('helper');
        });
    });

    test('the @apijack/core advice covers both ways the import fails', () => {
        // With a node_modules that lacks the package:
        expect(errorHintLoadAdvice(new Error('Cannot find package \'@apijack/core\' from \'/p/.apijack/error-hint.ts\'')))
            .toContain('bun add -d @apijack/core');
        // Without one, Bun fetches npm's version, which may not have the export:
        expect(errorHintLoadAdvice(new SyntaxError(
            'Export named \'isApiError\' not found in module \'/home/u/.bun/install/cache/@apijack/core@1.18.0@@@1/src/index.ts\'.',
        ))).toContain('bun add -d @apijack/core');
        expect(errorHintLoadAdvice(new Error('Unexpected token'))).toBe('');
    });

    test('a well-formed hint file loads without a warning', async () => {
        await withHintFile('export default () => undefined;\n', async (dir) => {
            expect(await captureErrors(() => loadProjectErrorHint(dir))).toBe('');
        });
    });
});
