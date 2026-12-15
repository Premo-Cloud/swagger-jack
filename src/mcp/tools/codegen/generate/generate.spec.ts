import { describe, test, expect } from 'bun:test';
import { generateTool } from './generate';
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

describe('generate tool', () => {
    test('constructs correct CLI invocation', async () => {
        const spawnCalls: unknown[][] = [];
        const origSpawn = Bun.spawn;

        // @ts-expect-error - mocking Bun.spawn
        Bun.spawn = (cmd: string[], _opts: unknown) => {
            spawnCalls.push(cmd);

            return {
                stdout: new ReadableStream({
                    start(c) {
                        c.enqueue(new TextEncoder().encode('Generated files written'));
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
        const result = await generateTool.handler({}, ctx);

        expect(spawnCalls[0]).toEqual(['/usr/bin/testcli', 'generate']);
        expect(result.isError).toBeUndefined();

        // @ts-expect-error - mocking Bun.spawn
        Bun.spawn = origSpawn;
    });

    test('includes warnings the CLI printed on stderr in a successful result', async () => {
        const origSpawn = Bun.spawn;
        const stream = (text: string) => new ReadableStream({
            start(c) {
                if (text) c.enqueue(new TextEncoder().encode(text));

                c.close();
            },
        });

        const bun = Bun as unknown as { spawn: unknown };
        bun.spawn = (_cmd: string[], _opts: unknown) => ({
            stdout: stream('Generated files written to /x\n'),
            stderr: stream('Warning: items list: required query parameter "quiet" has the same flag as the program option --quiet, which takes --quiet <value> for itself: give it as --quiet=<value>, or set it from a routine.\n'),
            exited: Promise.resolve(0),
        });

        try {
            const result = await generateTool.handler({}, makeCtx());

            expect(result.isError).toBeUndefined();
            expect(result.content[0].text).toContain('Generated files written to /x');
            expect(result.content[0].text).toContain('Warning: items list: required query parameter "quiet"');
        } finally {
            bun.spawn = origSpawn;
        }
    });

    test('returns error result on non-zero exit code', async () => {
        const origSpawn = Bun.spawn;

        // @ts-expect-error - mocking Bun.spawn
        Bun.spawn = (_cmd: string[], _opts: unknown) => {
            return {
                stdout: new ReadableStream({
                    start(c) {
                        c.close();
                    },
                }),
                stderr: new ReadableStream({
                    start(c) {
                        c.enqueue(new TextEncoder().encode('Something went wrong'));
                        c.close();
                    },
                }),
                exited: Promise.resolve(1),
            };
        };

        const ctx = makeCtx();
        const result = await generateTool.handler({}, ctx);

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('Generate failed');

        // @ts-expect-error - mocking Bun.spawn
        Bun.spawn = origSpawn;
    });
});
