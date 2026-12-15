import { describe, test, expect } from 'bun:test';
import { runCli } from './run-cli';

// The pipelines need a POSIX shell.
describe.skipIf(process.platform === 'win32')('runCli', () => {
    test('returns the output and exit code', async () => {
        const result = await runCli(['sh', '-c'], ['echo out; echo err >&2; exit 3']);

        expect(result).toEqual({ stdout: 'out\n', stderr: 'err\n', exitCode: 3 });
    });

    test('a run that finishes within the timeout is unaffected by it', async () => {
        const result = await runCli(['sh', '-c'], ['echo done'], undefined, { timeoutMs: 5000 });

        expect(result).toEqual({ stdout: 'done\n', stderr: '', exitCode: 0 });
    });

    test('a run past the timeout is killed and reported as timed out', async () => {
        const started = Date.now();
        const result = await runCli(['sh', '-c'], ['sleep 30'], undefined, { timeoutMs: 300 });

        expect(result.timedOut).toBe(true);
        expect(result.exitCode).not.toBe(0);
        expect(Date.now() - started).toBeLessThan(5000);
    });

    test('returns at the timeout even when a process the CLI started keeps the pipes open', async () => {
        const started = Date.now();
        // The background sleep inherits stdout and outlives the killed shell.
        const result = await runCli(['sh', '-c'], ['sleep 10 & sleep 30'], undefined, { timeoutMs: 300 });

        expect(result.timedOut).toBe(true);
        expect(Date.now() - started).toBeLessThan(5000);
    });
});
