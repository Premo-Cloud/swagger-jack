import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

/**
 * `cli.main()` for a CLI with its own entry point (#207): like `run()`, but a
 * failed command prints one readable error, with the `errorHint` passed to
 * `createCli`, and exits 1. Spawned as a real process, because that is what
 * `main()` is for: it writes to stderr and exits.
 */

const repoRoot = join(import.meta.dir, '..');
const workDir = join(tmpdir(), `apijack-cli-main-${Date.now()}-${process.pid}`);
const fakeHome = join(workDir, '.home');
const entryPath = join(workDir, 'ownbin.ts');

interface RunResult {
    stdout: string;
    stderr: string;
    exitCode: number;
}

async function runEntry(args: string[], env: Record<string, string> = {}): Promise<RunResult> {
    const proc = Bun.spawn([process.execPath, entryPath, ...args], {
        cwd: workDir,
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
            ...process.env,
            // Off unless a test turns it on: a caller's own APIJACK_DEBUG would swap the
            // readable reports these tests check for the runtime's stack dump.
            APIJACK_DEBUG: '',
            // os.homedir() reads USERPROFILE on Windows, HOME elsewhere.
            HOME: fakeHome,
            USERPROFILE: fakeHome,
            OWNBIN_URL: 'http://localhost:9999',
            OWNBIN_USER: 'fixture-user',
            OWNBIN_PASS: 'fixture-pass',
            ...env,
        },
    });
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;

    return { stdout, stderr, exitCode };
}

beforeAll(() => {
    mkdirSync(fakeHome, { recursive: true });
    writeFileSync(
        entryPath,
        `import { createCli, BasicAuthStrategy } from ${JSON.stringify(join(repoRoot, 'src', 'index.ts'))};

const cli = createCli({
    name: 'ownbin',
    description: 'A CLI with its own entry point',
    version: '1.0.0',
    specPath: '/v3/api-docs',
    auth: new BasicAuthStrategy(),
    errorHint: error => (error?.status === 503 ? 'the server is restarting, try again in a minute' : undefined),
});

cli.command('api-fail', (program) => {
    program.command('api-fail <status>').action((status) => {
        throw { status: Number(status), body: '{"type":"ServerError","message":"boom"}' };
    });
});
cli.command('plain-fail', (program) => {
    program.command('plain-fail').action(() => {
        throw new Error('plain failure');
    });
});
cli.command('ok', (program) => {
    program.command('ok').action(() => {
        console.log('fine');
    });
});

await cli.main();
`,
    );
});

afterAll(() => {
    rmSync(workDir, { recursive: true, force: true });
});

describe('cli.main() in a CLI with its own entry point', () => {
    test('a failed command prints one JSON error with the createCli errorHint, and exits 1', async () => {
        const { stdout, stderr, exitCode } = await runEntry(['api-fail', '503']);

        expect(exitCode).toBe(1);
        expect(stdout).toBe('');
        expect(JSON.parse(stderr)).toEqual({
            status: 503,
            body: { type: 'ServerError', message: 'boom' },
            hint: 'the server is restarting, try again in a minute',
        });
    });

    test('an error the hint does not recognize has no hint field', async () => {
        const { stderr, exitCode } = await runEntry(['api-fail', '500']);

        expect(exitCode).toBe(1);
        expect(JSON.parse(stderr)).toEqual({ status: 500, body: { type: 'ServerError', message: 'boom' } });
    });

    test('a command that succeeds is unaffected', async () => {
        const { stdout, stderr, exitCode } = await runEntry(['ok']);

        expect(exitCode).toBe(0);
        expect(stdout).toBe('fine\n');
        expect(stderr).toBe('');
    });

    test('any other error is one line, without a stack trace', async () => {
        const { stderr, exitCode } = await runEntry(['plain-fail']);

        expect(exitCode).toBe(1);
        expect(stderr).toBe('error: plain failure\n');
    });

    test('APIJACK_DEBUG lets the error through uncaught, with its stack', async () => {
        const { stderr, exitCode } = await runEntry(['plain-fail'], { APIJACK_DEBUG: '1' });

        expect(exitCode).toBe(1);
        expect(stderr).toContain('ownbin.ts');
    });

    test('APIJACK_DEBUG=0 and APIJACK_DEBUG=false leave the readable report on', async () => {
        for (const value of ['0', 'false']) {
            const { stderr, exitCode } = await runEntry(['plain-fail'], { APIJACK_DEBUG: value });

            expect(exitCode).toBe(1);
            expect(stderr).toBe('error: plain failure\n');
        }
    });
});
