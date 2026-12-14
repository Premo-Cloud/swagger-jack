import { describe, test, expect } from 'bun:test';
import { runCommandsTool } from './run-commands';
import type { McpContext } from '../../../types';

function makeCtx(overrides: Partial<McpContext> = {}): McpContext {
    return {
        cliName: 'testcli',
        cliInvocation: ['/usr/bin/testcli'],
        generatedDir: '/fake/generated',
        routinesDir: '/fake/routines',
        ...overrides,
    };
}

describe('runCommandsTool', () => {
    test('constructs correct CLI args for each command', async () => {
        const spawnCalls: unknown[][] = [];
        const origSpawn = Bun.spawn;

        // @ts-expect-error - mocking Bun.spawn
        Bun.spawn = (cmd: string[], _opts: unknown) => {
            spawnCalls.push(cmd);

            return {
                stdout: new ReadableStream({
                    start(c) {
                        c.enqueue(new TextEncoder().encode('ok'));
                        c.close();
                    },
                }),
                stderr: new ReadableStream({
                    start(c) {
                        c.close();
                    },
                }),
                exited: Promise.resolve(0),
            };
        };

        const ctx = makeCtx();
        await runCommandsTool.handler({
            commands: [
                { command: 'admin users create', args: { '--name': 'test' } },
                { command: 'matters list' },
            ],
        }, ctx);

        expect(spawnCalls).toHaveLength(2);
        expect(spawnCalls[0]).toEqual([
            '/usr/bin/testcli',
            'admin',
            'users',
            'create',
            '--name',
            'test',
        ]);
        expect(spawnCalls[1]).toEqual(['/usr/bin/testcli', 'matters', 'list']);

        // @ts-expect-error - restore
        Bun.spawn = origSpawn;
    });

    test('works with single command in array', async () => {
        const spawnCalls: unknown[][] = [];
        const origSpawn = Bun.spawn;

        // @ts-expect-error - mocking Bun.spawn
        Bun.spawn = (cmd: string[], _opts: unknown) => {
            spawnCalls.push(cmd);

            return {
                stdout: new ReadableStream({
                    start(c) {
                        c.enqueue(new TextEncoder().encode(''));
                        c.close();
                    },
                }),
                stderr: new ReadableStream({
                    start(c) {
                        c.close();
                    },
                }),
                exited: Promise.resolve(0),
            };
        };

        const ctx = makeCtx();
        await runCommandsTool.handler({
            commands: [{ command: 'matters list' }],
        }, ctx);

        expect(spawnCalls).toHaveLength(1);
        expect(spawnCalls[0]).toEqual(['/usr/bin/testcli', 'matters', 'list']);

        // @ts-expect-error - mocking Bun.spawn
        Bun.spawn = origSpawn;
    });

    describe('dry-run warnings from project commands (#235)', () => {
        const WARNING = 'warning: "sync" doesn\'t declare --dry-run support (supportsDryRun), so it runs: only its requests through ctx.client are previewed.';

        async function run(out: { stdout: string; stderr: string; exitCode: number }) {
            const origSpawn = Bun.spawn;
            const stream = (text: string) => new ReadableStream({
                start(c) {
                    if (text) c.enqueue(new TextEncoder().encode(text));

                    c.close();
                },
            });

            // @ts-expect-error - mocking Bun.spawn
            Bun.spawn = () => ({ stdout: stream(out.stdout), stderr: stream(out.stderr), exited: Promise.resolve(out.exitCode) });

            try {
                const result = await runCommandsTool.handler({ commands: [{ command: 'sync', args: { '--dry-run': 'true' } }] }, makeCtx());

                return result.content[0].text;
            } finally {
                // @ts-expect-error - restore
                Bun.spawn = origSpawn;
            }
        }

        test('a successful run passes the warning on', async () => {
            const text = await run({ stdout: 'synced\n', stderr: `${WARNING}\n`, exitCode: 0 });

            expect(text).toContain(`OK: sync\nsynced\n${WARNING}`);
        });

        test('a failed run still shows its stdout when stderr holds only the warning', async () => {
            const text = await run({ stdout: 'sync failed: no target\n', stderr: `${WARNING}\n`, exitCode: 1 });

            expect(text).toContain(`FAIL: sync\nsync failed: no target\n\n${WARNING}`);
        });

        test('a failed run shows its own stderr, then the warning', async () => {
            const text = await run({ stdout: '', stderr: `${WARNING}\nboom\n`, exitCode: 1 });

            expect(text).toContain('FAIL: sync\nboom');
            expect(text).toContain(WARNING);
        });

        test('without a warning, a failure is reported as before', async () => {
            const text = await run({ stdout: 'out', stderr: 'err', exitCode: 1 });

            expect(text).toContain('FAIL: sync\nerr');
            expect(text).not.toContain('out');
        });
    });
});
