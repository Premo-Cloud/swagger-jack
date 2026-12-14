import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

/**
 * Output larger than a pipe buffer must reach a pipe reader whole (#204, #210).
 * Runs the real bin/apijack.ts through a shell pipeline, because the faults are in
 * what the CLI touches before it prints: on Bun, reading `process.stdout` (or
 * `process.stderr`), or writing to it, puts its fd in non-blocking mode, and a
 * later `console.log` drops whatever the pipe cannot take in one write.
 *
 * Every reader sleeps first, so the pipe is still full when the CLI has printed
 * everything, and a process that exits straight after writing loses the rest.
 */

const binPath = join(import.meta.dir, '..', 'bin', 'apijack.ts');
const srcIndex = join(import.meta.dir, '..', 'src', 'index.ts');
const projectRoot = join(tmpdir(), `apijack-bin-pipe-${Date.now()}-${process.pid}`);
const fakeHome = join(projectRoot, '.home');
const apijackDir = join(projectRoot, '.apijack');
// A project's own bin, for what the shared binary doesn't offer (--table). It
// exits straight after run(), as bins that need to close keep-alive handles do.
const ownBinPath = join(projectRoot, 'own-cli.ts');

// Comfortably past the 64 KB pipe buffer.
const BIG = 100_000;
// Rows for the table and JSON commands: each comes to well over 64 KB.
const ROWS = 3000;

beforeAll(() => {
    for (const sub of ['commands', 'dispatchers', 'generated', 'routines']) {
        mkdirSync(join(apijackDir, sub), { recursive: true });
    }

    mkdirSync(fakeHome, { recursive: true });
    // A named project registers the built-in `skills` command, which is what
    // makes `run()` build the skills notice before every command.
    writeFileSync(join(projectRoot, '.apijack.json'), JSON.stringify({ name: 'pipe-int-cli' }));

    // Prints through console.log, the way a project's own command would.
    writeFileSync(
        join(apijackDir, 'commands', 'big-output.ts'),
        `export default (program) => {
    program.command('big-output').action(() => {
        console.log('x'.repeat(${BIG}));
    });
};
`,
    );

    // A project hook that prints after every command, as a consumer might.
    writeFileSync(
        join(apijackDir, 'commands', 'done-marker.ts'),
        `export default (program) => {
    program.hook('postAction', () => {
        if (process.env.PRINT_DONE_MARKER) console.log('DONE-MARKER');
    });
};
`,
    );

    // Generated commands, hand-written the way codegen wrote them before #210,
    // which didn't await onResult: they hand a large result to the CLI's
    // output handler, which prints it as JSON or, with --table, as a table.
    writeFileSync(
        join(apijackDir, 'generated', 'commands.ts'),
        `export function registerGeneratedCommands(program, client, onResult) {
    program.command('big-list').action(() => {
        onResult(Array.from({ length: ${ROWS} }, (_, i) => ({ id: i, name: 'row ' + i })));
    });
}
`,
    );
    writeFileSync(
        join(apijackDir, 'generated', 'client.ts'),
        'export class ApiClient { constructor() {} }\n',
    );

    writeFileSync(
        ownBinPath,
        `import { createCli, BasicAuthStrategy } from ${JSON.stringify(srcIndex)};

await createCli({
    name: 'pipe-table-cli',
    description: 'pipe test',
    version: '0.0.0',
    specPath: '',
    auth: new BasicAuthStrategy(),
    outputModes: ['json', 'table', 'quiet'],
    generatedDir: ${JSON.stringify(join(apijackDir, 'generated'))},
}).run();
process.exit(0);
`,
    );

    // A routine that shows forEach progress on stderr, then prints a lot.
    writeFileSync(
        join(apijackDir, 'dispatchers', 'three-items.ts'),
        'export default async () => [1, 2, 3];\n',
    );
    writeFileSync(
        join(apijackDir, 'dispatchers', 'big-print.ts'),
        `export default async () => { console.log('z'.repeat(${BIG})); return null; };\n`,
    );
    writeFileSync(
        join(apijackDir, 'routines', 'progress-then-big.yaml'),
        'name: progress-then-big\nsteps:\n  - name: list\n    command: three-items\n    output: items\n'
        + '  - name: each\n    forEach: "$items"\n    steps:\n      - name: noop\n        command: three-items\n'
        + '  - name: print\n    command: big-print\n',
    );

    // A routine whose result carries a large value, and one that then fails.
    writeFileSync(
        join(apijackDir, 'dispatchers', 'big-value.ts'),
        `export default async () => 'y'.repeat(${BIG});\n`,
    );
    writeFileSync(
        join(apijackDir, 'dispatchers', 'explode.ts'),
        "export default async () => { throw new Error('boom'); };\n",
    );
    writeFileSync(
        join(apijackDir, 'routines', 'big-ok.yaml'),
        'name: big-ok\nsteps:\n  - name: make\n    command: big-value\n    output: big\n',
    );
    writeFileSync(
        join(apijackDir, 'routines', 'big-fail.yaml'),
        'name: big-fail\nsteps:\n  - name: make\n    command: big-value\n    output: big\n'
        + '  - name: fail\n    command: explode\n',
    );
});

afterAll(() => {
    rmSync(projectRoot, { recursive: true, force: true });
});

/** Run `apijack <args>` piped into `reader`, a shell command reading the CLI's output. */
async function pipeThrough(
    args: string,
    reader: string,
    opts: { aliases?: Record<string, string>; bin?: string; env?: Record<string, string> } = {},
): Promise<{ received: string; exitCode: number }> {
    if (opts.aliases) {
        writeFileSync(join(apijackDir, 'aliases.json'), JSON.stringify(opts.aliases));
    } else {
        rmSync(join(apijackDir, 'aliases.json'), { force: true });
    }

    // A pipeline's status is the reader's, and sh has no PIPESTATUS: record the
    // CLI's own status in a file.
    const statusFile = join(projectRoot, '.status');
    const script = `{ "$0" "$1" ${args}; echo $? > "${statusFile}"; } | ${reader}`;

    const proc = Bun.spawn(['sh', '-c', script, process.execPath, opts.bin ?? binPath], {
        cwd: projectRoot,
        stdout: 'pipe',
        // A CLI that fails to start shows up as a wrong byte count; let it say why.
        stderr: 'inherit',
        env: {
            ...process.env,
            // os.homedir() reads USERPROFILE on Windows, HOME elsewhere.
            HOME: fakeHome,
            USERPROFILE: fakeHome,
            ...opts.env,
            APIJACK_SKIP_UPDATE: '1',
            APIJACK_URL: 'http://localhost:9999',
            APIJACK_USER: 'fixture-user',
            APIJACK_PASS: 'fixture-pass',
        },
    });
    const received = (await new Response(proc.stdout).text()).trim();

    await proc.exited;

    return { received, exitCode: Number(await Bun.file(statusFile).text()) };
}

// The pipeline needs a POSIX shell.
describe.skipIf(process.platform === 'win32')('bin/apijack.ts output through a pipe', () => {
    test('output larger than the pipe buffer arrives whole, even to a reader that starts late', async () => {
        const { received } = await pipeThrough('big-output', '(sleep 0.3; wc -c)');

        expect(Number(received)).toBe(BIG + 1); // the text plus console.log's newline
    });

    test('with stderr on the same pipe (2>&1), output arrives whole (#204)', async () => {
        const { received } = await pipeThrough('big-output 2>&1', '(sleep 0.3; wc -c)');

        expect(Number(received)).toBe(BIG + 1);
    });

    test('a warning on stderr before the command runs does not cut off its output under 2>&1 (#210)', async () => {
        // An alias that shadows a real command: the CLI warns about it at startup.
        const { received } = await pipeThrough(
            'big-output 2>&1',
            '(sleep 0.3; tr -cd x | wc -c)',
            { aliases: { 'big-output': 'skills list' } },
        );

        expect(Number(received)).toBe(BIG);
    });

    test('a table larger than the pipe buffer arrives whole (#210)', async () => {
        // Count the rows that made it: one line each.
        const { received } = await pipeThrough(
            '--table big-list',
            '(sleep 0.3; grep -c "row ")',
            { bin: ownBinPath },
        );

        expect(Number(received)).toBe(ROWS);
    });

    test('a piped table carries no ANSI colour escapes (#231)', async () => {
        // FORCE_COLOR lets cli-table3's colour library colour a pipe, as it does
        // locally without it; CI=true (GitHub Actions) would otherwise switch it
        // off on its own, and the test would pass without the fix.
        const { received, exitCode } = await pipeThrough('--table big-list', 'cat', {
            bin: ownBinPath,
            env: { FORCE_COLOR: '1' },
        });
        const lines = received.split('\n');

        expect(exitCode).toBe(0);
        expect(lines.filter(l => l.includes('row ')).length).toBe(ROWS);
        expect(lines.filter(l => l.includes('\x1b[')).length).toBe(0);
    });

    test('JSON output larger than the pipe buffer arrives whole', async () => {
        const { received } = await pipeThrough('big-list', '(sleep 0.3; grep -c "\\"row ")');

        expect(Number(received)).toBe(ROWS);
    });

    test('a bin that exits straight after run() still delivers the whole output (#210)', async () => {
        const { received } = await pipeThrough('big-list', '(sleep 0.3; grep -c "\\"row ")', { bin: ownBinPath });

        expect(Number(received)).toBe(ROWS);
    });

    test("a project's postAction hook prints after the command's output, not inside or instead of it", async () => {
        const { received } = await pipeThrough(
            'big-list',
            '(sleep 0.3; cat)',
            { env: { PRINT_DONE_MARKER: '1' } },
        );

        expect(received.match(/"row /g)?.length).toBe(ROWS);
        expect(received.endsWith('DONE-MARKER')).toBe(true);
    });

    test.skipIf(process.platform !== 'linux')('a failed write to stdout (> /dev/full) is a one-line error and exit 1', async () => {
        const errFile = join(projectRoot, '.full-stderr');
        const { received, exitCode } = await pipeThrough(`big-list >/dev/full 2>"${errFile}"`, 'cat');
        const stderr = await Bun.file(errFile).text();

        expect(received).toBe('');
        expect(stderr.trim()).toMatch(/^Error: could not write output: .+$/);
        expect(exitCode).toBe(1);
    });

    test('a reader that stops early (| head) is not an error: exit 0, nothing on stderr', async () => {
        const errFile = join(projectRoot, '.head-stderr');
        const { received, exitCode } = await pipeThrough(`big-list 2>"${errFile}"`, 'head -c 10');

        expect(received.length).toBeGreaterThan(0);
        expect(await Bun.file(errFile).text()).toBe('');
        expect(exitCode).toBe(0);
    });

    test('routine progress on stderr does not cut off later output under 2>&1 (#210)', async () => {
        const { received } = await pipeThrough(
            'routine run progress-then-big 2>&1',
            '(sleep 0.3; tr -cd z | wc -c)',
        );

        expect(Number(received)).toBe(BIG);
    });

    test('routine run --json with a large result reaches a slow reader whole, and exits 0 (#210)', async () => {
        const { received, exitCode } = await pipeThrough('routine run big-ok --json', '(sleep 0.3; cat)');
        const result = JSON.parse(received) as { status: string; output: { big: string } };

        expect(result.status).toBe('ok');
        expect(result.output.big.length).toBe(BIG);
        expect(exitCode).toBe(0);
    });

    test('routine run --json on a failed routine still delivers the whole result, and exits 1 (#210)', async () => {
        const { received, exitCode } = await pipeThrough('routine run big-fail --json', '(sleep 0.3; cat)');
        const result = JSON.parse(received) as { status: string; output: { big: string } };

        expect(result.status).toBe('failed');
        expect(result.output.big.length).toBe(BIG);
        expect(exitCode).toBe(1);
    });
});
