import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { listCommandsConfig, listCommandsTool } from '../src/mcp/tools/commands/list-commands/list-commands';

/**
 * list_commands must include a project's hand-written commands (#205, #212). It asks
 * the real CLI for them (`--custom-commands-json`), so this runs against
 * bin/apijack.ts with fixture projects.
 */

const repoRoot = join(import.meta.dir, '..');
const binPath = join(repoRoot, 'bin', 'apijack.ts');
const projectRoot = join(tmpdir(), `apijack-mcp-list-custom-${Date.now()}-${process.pid}`);
const fakeHome = join(projectRoot, '.home');
const generatedDir = join(projectRoot, '.apijack', 'generated');

// The CLI that list_commands spawns inherits this process's environment; point its
// home at the fixture (os.homedir() reads USERPROFILE on Windows, HOME elsewhere).
const savedEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    APIJACK_SKIP_UPDATE: process.env.APIJACK_SKIP_UPDATE,
};

beforeAll(() => {
    mkdirSync(join(projectRoot, '.apijack', 'commands'), { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    writeFileSync(join(projectRoot, '.apijack.json'), JSON.stringify({ name: 'list-int-cli' }));
    writeFileSync(
        join(projectRoot, '.apijack', 'commands', 'import-pets.ts'),
        `export default (program) => {
    program.command('import-pets <file>').description('Import pets from a CSV file').action(() => {});
};
`,
    );
    // A description that runs over several lines, with a blank one in the middle.
    writeFileSync(
        join(projectRoot, '.apijack', 'commands', 'notes.ts'),
        `export default (program) => {
    program.command('notes').description('Export notes\\nto a file of your choice\\n\\nExamples:\\n  notes --all').action(() => {});
};
`,
    );
    writeFileSync(
        join(projectRoot, '.apijack', 'commands', 'ping.ts'),
        `export default (program) => {
    program.command('ping').action(() => {});
};
`,
    );
    // One file, several commands: a group with a subcommand, and a second top-level one.
    writeFileSync(
        join(projectRoot, '.apijack', 'commands', 'reports.ts'),
        `export default (program) => {
    const reports = program.command('reports').description('Reports');
    reports.command('weekly').description('Weekly   report,  spacing kept').action(() => {});
    program.command('export-all').description('\\n\\n  Export everything\\nmore detail').action(() => {});
};
`,
    );
    // A project file that prints while it loads, without even a newline: the
    // listing must survive it.
    writeFileSync(
        join(projectRoot, '.apijack', 'commands', 'noisy.ts'),
        `process.stdout.write('loading noisy.ts');
export default (program) => {
    program.command('noisy').description('Prints at import').action(() => {});
};
`,
    );
    // A subcommand hooked onto a generated group: the subcommand is custom, the group isn't.
    writeFileSync(
        join(projectRoot, '.apijack', 'commands', 'admin-audit.ts'),
        `export default (program) => {
    program.commands.find(c => c.name() === 'admin').command('audit').description('Audit admins').action(() => {});
};
`,
    );
    // The generated half of the listing, from the list-commands fixture map, plus
    // hand-written generated commands so the CLI has an \`admin\` group to hook onto.
    cpSync(join(repoRoot, 'src', 'mcp', 'tools', 'commands', 'list-commands', 'fixtures'), generatedDir, { recursive: true });
    writeFileSync(
        join(generatedDir, 'commands.ts'),
        `export function registerGeneratedCommands(program) {
    const admin = program.command('admin');
    admin.command('list').description('List admins').action(() => {});
}
`,
    );
    writeFileSync(join(generatedDir, 'client.ts'), 'export class ApiClient { constructor() {} }\n');

    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    process.env.APIJACK_SKIP_UPDATE = '1';
});

afterAll(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }

    rmSync(projectRoot, { recursive: true, force: true });
});

async function list(filter?: string, cliInvocation: string[] = [process.execPath, binPath]): Promise<string> {
    const result = await listCommandsTool.handler({ filter }, {
        cliName: 'apijack',
        cliInvocation,
        generatedDir,
        routinesDir: join(projectRoot, '.apijack', 'routines'),
        projectRoot,
    });

    return result.content[0].text;
}

describe('MCP list_commands in a project with custom commands', () => {
    test('a custom command is listed with its description and marked custom', async () => {
        expect(await list('import')).toBe('import-pets  - Import pets from a CSV file  [custom]');
    });

    test('a custom command without a description is listed by name', async () => {
        expect(await list('ping')).toBe('ping  [custom]');
    });

    test('every command a project file registers is listed, at any depth, and nothing else', async () => {
        const lines = (await list()).split('\n');

        expect(lines.filter(l => l.endsWith('[custom]')).sort()).toEqual([
            'admin audit  - Audit admins  [custom]',
            'export-all  - Export everything  [custom]',
            'import-pets  - Import pets from a CSV file  [custom]',
            'noisy  - Prints at import  [custom]',
            'notes  - Export notes  [custom]',
            'ping  [custom]',
            'reports  - Reports  [custom]',
            'reports weekly  - Weekly   report,  spacing kept  [custom]',
        ]);
    });

    test('the filter matches a subcommand by its full path', async () => {
        expect(await list('reports weekly')).toBe('reports weekly  - Weekly   report,  spacing kept  [custom]');
    });

    test("--help's Custom Commands section uses the same classification", async () => {
        const proc = Bun.spawn([process.execPath, binPath, '--help'], { cwd: projectRoot, stdout: 'pipe', stderr: 'pipe' });
        const help = await new Response(proc.stdout).text();
        await proc.exited;
        const section = help.split('\nCustom Commands:\n')[1]?.split('\n\n')[0] ?? '';
        const names = section.split('\n').map(line => line.trim().split(/\s+/)[0]).filter(Boolean).sort();

        // The second command in reports.ts is here; the generated admin group is not.
        expect(names).toEqual(['export-all', 'import-pets', 'noisy', 'notes', 'ping', 'reports']);
        // A description that starts with blank lines shows its first non-empty line.
        expect(section).toMatch(/export-all\s+Export everything$/m);
    });

    test('a generated group with a project subcommand on it is not listed as custom', async () => {
        const lines = (await list('admin')).split('\n');

        expect(lines).toContain('admin list  - List admins');
        expect(lines).toContain('admin audit  - Audit admins  [custom]');
        expect(lines.some(l => l.startsWith('admin  '))).toBe(false);
    });

    test('custom commands follow the generated ones in the full listing', async () => {
        const lines = (await list()).split('\n');

        expect(lines).toContain('admin list  - List admins');
        expect(lines.indexOf('admin list  - List admins')).toBeLessThan(lines.indexOf('ping  [custom]'));
    });

    test('a filter that matches neither kind reports no commands', async () => {
        expect(await list('nonexistent')).toBe('No commands found matching "nonexistent".');
    });

    test('generated commands are still listed when the CLI cannot be run, with a note saying so', async () => {
        const text = await list('admin', ['/nonexistent/apijack-cli']);

        expect(text).toContain('admin list');
        expect(text).not.toContain('[custom]');
        expect(text).toContain('(Project commands could not be listed: the CLI could not be started');
    });
});

/** A second fixture project, with its own command files and nothing generated. */
function makeProject(name: string, commands: Record<string, string>): string {
    const root = join(projectRoot, name);
    mkdirSync(join(root, '.apijack', 'commands'), { recursive: true });
    writeFileSync(join(root, '.apijack.json'), JSON.stringify({ name }));

    for (const [file, source] of Object.entries(commands)) {
        writeFileSync(join(root, '.apijack', 'commands', file), source);
    }

    return root;
}

async function listIn(root: string): Promise<{ text: string; isError?: boolean }> {
    const result = await listCommandsTool.handler({}, {
        cliName: 'apijack',
        cliInvocation: [process.execPath, binPath],
        generatedDir: join(root, '.apijack', 'generated'),
        routinesDir: join(root, '.apijack', 'routines'),
        projectRoot: root,
    });

    return { text: result.content[0].text, isError: result.isError };
}

describe('MCP list_commands without generated code, or with a CLI that hangs', () => {
    test('a project with custom commands and no generated code lists them, with a note to run generate', async () => {
        const root = makeProject('custom-only-cli', {
            'hello.ts': "export default (program) => { program.command('hello').description('Say hello').action(() => {}); };\n",
        });
        const { text, isError } = await listIn(root);

        expect(isError).toBeUndefined();
        expect(text).toBe('hello  - Say hello  [custom]\n(No generated API commands: run generate to add them.)');

        // A filter that matches nothing keeps the note: the commands may just not be generated yet.
        const filtered = await listCommandsTool.handler({ filter: 'pets' }, {
            cliName: 'apijack',
            cliInvocation: [process.execPath, binPath],
            generatedDir: join(root, '.apijack', 'generated'),
            routinesDir: join(root, '.apijack', 'routines'),
            projectRoot: root,
        });

        expect(filtered.content[0].text)
            .toBe('No commands found matching "pets".\n(No generated API commands: run generate to add them.)');
    });

    test('a command file that fails to register is skipped, and the listing says so', async () => {
        const root = makeProject('broken-file-cli', {
            'hello.ts': "export default (program) => { program.command('hello').description('Say hello').action(() => {}); };\n",
            // Hooks onto a generated group that doesn't exist until generate has run.
            'audit.ts': "export default (program) => { program.commands.find(c => c.name() === 'admin').command('audit'); };\n",
        });
        const { text, isError } = await listIn(root);

        expect(isError).toBeUndefined();
        expect(text).toContain('hello  - Say hello  [custom]');
        expect(text).toContain('(Project commands: some may be missing or fail to run (project command "audit" failed to register:');
    });

    test('a CLI that hangs while loading its commands does not hang the tool', async () => {
        const root = makeProject('hanging-cli', {
            'stuck.ts': 'await new Promise(() => {});\nexport default () => {};\n',
        });
        const saved = listCommandsConfig.customCommandsTimeoutMs;
        listCommandsConfig.customCommandsTimeoutMs = 1500;

        try {
            const started = Date.now();
            const { text, isError } = await listIn(root);
            const elapsed = Date.now() - started;

            // It waited for the timeout (the CLI didn't just fail fast), and no longer.
            expect(elapsed).toBeGreaterThanOrEqual(1500);
            expect(elapsed).toBeLessThan(5000);
            // Nothing generated and no custom commands could be read, and it says why.
            expect(isError).toBe(true);
            expect(text).toContain('Command map not available');
            expect(text).toContain('(Project commands could not be listed: the CLI did not answer within 2s.)');
        } finally {
            listCommandsConfig.customCommandsTimeoutMs = saved;
        }
    }, 15_000);
});
