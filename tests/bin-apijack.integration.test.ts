import { describe, test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const repoRoot = join(import.meta.dir, '..');
const binPath = join(repoRoot, 'bin', 'apijack.ts');
const projectRoot = join(tmpdir(), `apijack-bin-integration-${Date.now()}-${process.pid}`);
const fakeHome = join(projectRoot, '.home');
const sessionsDir = join(projectRoot, '.apijack', 'sessions');

interface RunResult {
    stdout: string;
    stderr: string;
    exitCode: number;
}

async function runBin(
    args: string[],
    env: Record<string, string> = {},
    wrap: (cmd: string[]) => string[] = cmd => cmd,
): Promise<RunResult> {
    // process.execPath is the bun binary running this test — using it directly
    // avoids a `bun` lookup on PATH and matches the runtime that owns these tests.
    const proc = Bun.spawn(wrap([process.execPath, binPath, ...args]), {
        cwd: projectRoot,
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
            ...process.env,
            // Off unless a test turns it on: a caller's own APIJACK_DEBUG would swap the
            // readable reports these tests check for the runtime's stack dump.
            APIJACK_DEBUG: '',
            HOME: fakeHome,
            APIJACK_SKIP_UPDATE: '1',
            // The routine path's _buildRoutineRuntime calls resolveAuth() which
            // needs either env vars or .apijack/config.json — even though our
            // .apijack/auth.ts overrides the strategy, resolveAuth still gates
            // routine startup. Sentinel values; never used over the network.
            APIJACK_URL: 'http://localhost:9999',
            APIJACK_USER: 'fixture-user',
            APIJACK_PASS: 'fixture-pass',
            ...env,
        },
    });
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;

    return { stdout, stderr, exitCode };
}

beforeAll(() => {
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });

    const apijackDir = join(projectRoot, '.apijack');
    mkdirSync(apijackDir, { recursive: true });
    mkdirSync(join(apijackDir, 'commands'), { recursive: true });
    mkdirSync(join(apijackDir, 'dispatchers'), { recursive: true });
    mkdirSync(join(apijackDir, 'resolvers'), { recursive: true });
    mkdirSync(join(apijackDir, 'routines'), { recursive: true });

    // .apijack.json — marks this dir as an apijack project so the binary
    // resolves configDir/projectRoot here instead of falling back to ~/.apijack.
    writeFileSync(
        join(projectRoot, '.apijack.json'),
        JSON.stringify({ name: 'bin-int-cli' }),
    );

    // Plugin — should appear in `plugins list` output.
    writeFileSync(
        join(apijackDir, 'plugins.ts'),
        `export default [
    { name: 'bin_int_plugin', version: '9.9.9' },
];
`,
    );

    // Custom command — should be invocable as \`apijack foo\`.
    writeFileSync(
        join(apijackDir, 'commands', 'foo.ts'),
        `export default (program) => {
    program.command('foo').action(() => {
        process.stdout.write('FOO_COMMAND_RAN\\n');
    });
};
`,
    );

    // Custom command that supports dry runs: prints what ctx.dryRun says (#235).
    writeFileSync(
        join(apijackDir, 'commands', 'dry-probe.ts'),
        `export const supportsDryRun = true;
export default (program, ctx) => {
    program.command('dry-probe').action(() => {
        process.stdout.write('DRYRUN=' + ctx?.dryRun + '\\n');
    });
};
`,
    );

    // Custom command with requiresAuth: true — should trigger the project
    // auth strategy below and surface the resulting session via ctx.
    writeFileSync(
        join(apijackDir, 'commands', 'auth-probe.ts'),
        `export const requiresAuth = true;
export default (program, ctx) => {
    program.command('auth-probe').action(() => {
        process.stdout.write('AUTH_HEADER=' + (ctx?.session?.headers?.['X-Test-Auth'] ?? 'MISSING') + '\\n');
    });
};
`,
    );

    // Commands that fail the two ways a real one does: the generated client's
    // thrown API response, and an ordinary Error.
    writeFileSync(
        join(apijackDir, 'commands', 'api-fail.ts'),
        `export default (program) => {
    program.command('api-fail <status>').action((status) => {
        throw { status: Number(status), body: '{"type":"ServerError","message":"boom"}' };
    });
};
`,
    );
    writeFileSync(
        join(apijackDir, 'commands', 'large-api-fail.ts'),
        `export default (program) => {
    program.command('large-api-fail').action(() => {
        throw { status: 500, body: JSON.stringify({ message: 'x'.repeat(100000) }) };
    });
};
`,
    );
    writeFileSync(
        join(apijackDir, 'commands', 'plain-fail.ts'),
        `export default (program) => {
    program.command('plain-fail').action(() => {
        throw new Error('plain failure');
    });
};
`,
    );

    // Prints more than a pipe buffer on stdout, then fails.
    writeFileSync(
        join(apijackDir, 'commands', 'print-then-fail.ts'),
        `export default (program) => {
    program.command('print-then-fail').action(() => {
        process.stdout.write('x'.repeat(190000) + '\\n');
        throw new Error('failed after printing');
    });
};
`,
    );

    // Project error hint — advice for an error this CLI recognizes.
    writeFileSync(
        join(apijackDir, 'error-hint.ts'),
        `export default (error) => (error?.status === 503 ? 'the fixture server is restarting' : undefined);
`,
    );

    // Custom dispatcher — invocable from a routine via \`command: bar\`.
    writeFileSync(
        join(apijackDir, 'dispatchers', 'bar.ts'),
        `export default async (args) => {
    return { dispatched: 'bar', received: args };
};
`,
    );

    // Custom resolver — must start with _; usable as \`$_baz\` in routines.
    writeFileSync(
        join(apijackDir, 'resolvers', '_baz.ts'),
        `export default () => 'BAZ_RESOLVED';
`,
    );

    // Custom auth strategy — returns a sentinel session so the auth-probe
    // command can prove the project's auth.ts was loaded and used.
    writeFileSync(
        join(apijackDir, 'auth.ts'),
        `export default {
    async authenticate() {
        return { headers: { 'X-Test-Auth': 'AUTHED_BY_FIXTURE' } };
    },
    async restore(cached) {
        return cached;
    },
};
`,
    );

    // Routine that exercises the bar dispatcher.
    writeFileSync(
        join(apijackDir, 'routines', 'use-bar.yaml'),
        `name: use-bar
description: Invoke the bar dispatcher
steps:
  - name: invoke-bar
    command: bar
    args:
      --hello: "world"
    output: barResult
`,
    );

    // Routine that exercises the _baz resolver by passing $_baz through to bar.
    writeFileSync(
        join(apijackDir, 'routines', 'use-baz.yaml'),
        `name: use-baz
description: Resolve $_baz and forward to bar
steps:
  - name: forward-baz
    command: bar
    args:
      --resolved: "$_baz"
    output: bazResult
`,
    );
});

beforeEach(() => {
    // SessionManager persists the resolved session to disk; clear it so
    // each test exercises the project's auth.ts strategy from scratch.
    rmSync(sessionsDir, { recursive: true, force: true });
});

afterAll(() => {
    rmSync(projectRoot, { recursive: true, force: true });
});

describe('bin/apijack.ts boot-time .apijack/* registration', () => {
    test('plugins.ts → cli.use(): plugin appears in `plugins list`', async () => {
        const result = await runBin(['plugins', 'list']);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('bin_int_plugin');
        expect(result.stdout).toContain('9.9.9');
    });

    test('commands/foo.ts → cli.command(): custom command runs', async () => {
        const result = await runBin(['foo']);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('FOO_COMMAND_RAN');
    });

    test('a command exporting supportsDryRun sees ctx.dryRun, and gets no warning (#235)', async () => {
        const dry = await runBin(['dry-probe', '--dry-run']);
        expect(dry.exitCode).toBe(0);
        expect(dry.stdout).toContain('DRYRUN=true');
        expect(dry.stderr).not.toContain('warning');

        const real = await runBin(['dry-probe']);
        expect(real.stdout).toContain('DRYRUN=false');
    });

    test('a command without supportsDryRun runs under --dry-run, with a warning (#235)', async () => {
        const result = await runBin(['foo', '--dry-run']);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('FOO_COMMAND_RAN');
        expect(result.stderr).toContain('warning: "foo" doesn\'t declare --dry-run support (supportsDryRun), so it runs');
    });

    test('dispatchers/bar.ts → cli.dispatcher(): invocable from a routine', async () => {
        const result = await runBin(['routine', 'run', 'use-bar', '--json']);
        expect(result.exitCode).toBe(0);

        const payload = JSON.parse(result.stdout) as {
            status: string;
            output: { barResult?: { dispatched?: string; received?: Record<string, unknown> } };
        };
        expect(payload.status).toBe('ok');
        expect(payload.output.barResult?.dispatched).toBe('bar');
        expect(payload.output.barResult?.received).toEqual({ '--hello': 'world' });
    });

    test('resolvers/_baz.ts → cli.resolver(): $_baz resolves inside a routine', async () => {
        const result = await runBin(['routine', 'run', 'use-baz', '--json']);
        expect(result.exitCode).toBe(0);

        const payload = JSON.parse(result.stdout) as {
            status: string;
            output: { bazResult?: { received?: Record<string, unknown> } };
        };
        expect(payload.status).toBe('ok');
        expect(payload.output.bazResult?.received).toEqual({ '--resolved': 'BAZ_RESOLVED' });
    });

    test('auth.ts → custom strategy: requiresAuth command receives the strategy\'s session', async () => {
        const result = await runBin(['auth-probe']);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('AUTH_HEADER=AUTHED_BY_FIXTURE');
    });
});

describe('bin/apijack.ts failed commands', () => {
    // The fixture plugin has no package to self-report, which warns on every run.
    const errorOutput = (stderr: string) => stderr.split('\n').filter(l => !l.startsWith('Warning: plugin')).join('\n');

    test('a failed API response is one JSON object on stderr, with nothing on stdout', async () => {
        const { stdout, stderr, exitCode } = await runBin(['api-fail', '500']);
        expect(exitCode).toBe(1);
        expect(stdout).toBe('');
        expect(JSON.parse(errorOutput(stderr)))
            .toEqual({ status: 500, body: { type: 'ServerError', message: 'boom' } });
    });

    // The pipeline needs a POSIX shell.
    test.skipIf(process.platform === 'win32')('an error larger than a pipe buffer arrives whole, even to a reader that starts late', async () => {
        // The late reader leaves the pipe full when the CLI is ready to exit; exiting then would cut the rest off.
        const { stdout } = await runBin(['large-api-fail'], {}, cmd => ['sh', '-c', '"$@" 2>&1 | (sleep 0.3; cat)', 'sh', ...cmd]);
        expect(JSON.parse(errorOutput(stdout)).body.message).toHaveLength(100000);
    });

    test.skipIf(process.platform === 'win32')('what a command printed before it failed still arrives whole', async () => {
        const { stdout } = await runBin(['print-then-fail'], {}, cmd => ['sh', '-c', '"$@" 2>/dev/null | (sleep 0.3; wc -c)', 'sh', ...cmd]);
        expect(Number(stdout.trim())).toBe(190001);
    });

    test('error-hint.ts adds its advice to an error it recognizes', async () => {
        const { stderr, exitCode } = await runBin(['api-fail', '503']);
        expect(exitCode).toBe(1);
        expect(JSON.parse(errorOutput(stderr)).hint).toBe('the fixture server is restarting');
    });

    test('any other error is one line, without a stack trace', async () => {
        const { stdout, stderr, exitCode } = await runBin(['plain-fail']);
        expect(exitCode).toBe(1);
        expect(stdout).toBe('');
        expect(errorOutput(stderr)).toBe('error: plain failure\n');
    });

    test('APIJACK_DEBUG keeps the stack trace', async () => {
        const { stderr, exitCode } = await runBin(['plain-fail'], { APIJACK_DEBUG: '1' });
        expect(exitCode).toBe(1);
        expect(stderr).toContain('plain-fail.ts');
    });
});

describe('bin/apijack.ts .apijack/settings.json disableCommands', () => {
    const settingsPath = join(projectRoot, '.apijack', 'settings.json');

    test('settings.json disableCommands reaches createCli: mcp and plugin are gone from --help', async () => {
        writeFileSync(settingsPath, JSON.stringify({ disableCommands: ['mcp'] }));

        try {
            const result = await runBin(['--help']);
            expect(result.exitCode).toBe(0);
            expect(result.stdout).not.toMatch(/^\s+mcp\s/m);
            expect(result.stdout).not.toMatch(/^\s+plugin\s/m);
            expect(result.stdout).toMatch(/^\s+plugins\s/m);
        } finally {
            rmSync(settingsPath, { force: true });
        }
    });
});

describe('bin/apijack.ts project skills', () => {
    const base = join(tmpdir(), `apijack-bin-skills-${Date.now()}-${process.pid}`);

    function project(dir: string, config: Record<string, unknown>, skills: string[]): string {
        const root = join(base, dir);
        mkdirSync(join(root, '.home'), { recursive: true });
        writeFileSync(join(root, '.apijack.json'), JSON.stringify(config));

        for (const s of skills) {
            mkdirSync(join(root, '.apijack', 'skills', s), { recursive: true });
            writeFileSync(join(root, '.apijack', 'skills', s, 'SKILL.md'), `---\nname: ${s}\n---\nuse {{cli}}\n`);
        }

        return root;
    }

    async function status(root: string): Promise<RunResult> {
        const proc = Bun.spawn([process.execPath, binPath, 'skills', 'status'], {
            cwd: root,
            stdout: 'pipe',
            stderr: 'pipe',
            env: {
                ...process.env,
                HOME: join(root, '.home'),
                CLAUDE_CONFIG_DIR: join(root, '.home', '.claude'),
                APIJACK_SKIP_UPDATE: '1',
            },
        });
        const stdout = await new Response(proc.stdout).text();
        const stderr = await new Response(proc.stderr).text();

        return { stdout, stderr, exitCode: await proc.exited };
    }

    afterAll(() => {
        rmSync(base, { recursive: true, force: true });
    });

    test('a named project ships its own skills plus write-routine, prefixed with its name', async () => {
        const result = await status(project('named', { name: 'acme' }, ['deploy']));

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('acme-deploy');
        expect(result.stdout).toContain('acme-write-routine');
        expect(result.stdout).not.toContain('setup-api');
    });

    test('a .apijack.json name without a letter or digit fails loudly', async () => {
        const result = await status(project('blank', { name: '' }, []));

        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain(".apijack.json 'name' must contain at least one letter or digit");
    });

    test('project skills without a name in .apijack.json are ignored with a warning', async () => {
        const result = await status(project('unnamed', {}, ['deploy']));

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain(
            "[apijack] .apijack/skills and settings.json 'skills' are ignored until .apijack.json sets 'name'",
        );
        expect(result.stdout).not.toContain('deploy');
        expect(result.stdout).toContain('apijack-write-routine');
        expect(result.stdout).toContain('apijack-setup-api');
    });
});
