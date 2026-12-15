import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

/**
 * The `.apijack/error-hint.ts` example in the agent guides must compile under
 * `strict` as it is written (#215): an ErrorHint gets `unknown`, so an example that
 * reads `error.status` without narrowing it fails with TS2339 in a consumer project.
 * Type-checks the example from each guide against the package's own exports.
 */

const repoRoot = join(import.meta.dir, '..');
const tscPath = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
const GUIDES = ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md'];

let workDir: string;

beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), 'apijack-docs-error-hint-'));
});

afterAll(() => {
    rmSync(workDir, { recursive: true, force: true });
});

/** The ts code block in `markdown` that starts with `// .apijack/error-hint.ts`. */
function errorHintExample(markdown: string): string | undefined {
    return markdown.match(/```ts\r?\n(\/\/ \.apijack\/error-hint\.ts\r?\n[\s\S]*?)```/)?.[1];
}

describe('documented error-hint.ts example', () => {
    // typescript is a peer dependency: without it there is nothing to check with,
    // and the filters below would pass on Bun's "Module not found".
    test('tsc is available', () => {
        expect(existsSync(tscPath)).toBe(true);
    });

    for (const guide of GUIDES) {
        test(`${guide}: compiles under strict`, () => {
            const example = errorHintExample(readFileSync(join(repoRoot, guide), 'utf8'));

            expect(example).toBeDefined();

            // Resolve the package name to this checkout's entry point.
            const fileName = `${guide.replace('.md', '')}-error-hint.ts`;
            const file = join(workDir, fileName);
            writeFileSync(file, example!.replace('"@apijack/core"', JSON.stringify(join(repoRoot, 'src', 'index'))));

            const proc = Bun.spawnSync([
                process.execPath, tscPath, '--noEmit', '--strict', '--skipLibCheck', '--pretty', 'false',
                '--target', 'ESNext', '--module', 'ESNext', '--moduleResolution', 'bundler',
                '--types', 'bun',
                file,
            ], { cwd: repoRoot });
            const output = proc.stdout.toString() + proc.stderr.toString();

            // src/ has type errors of its own that tsc reports too; only the example's count.
            // tsc names files relative to its working directory, so match on the name.
            const exampleErrors = output.split('\n').filter(line => line.includes(fileName));

            expect(exampleErrors).toEqual([]);
            // An error with no file (a bad option, a missing type library) stops tsc
            // before it checks anything, which would pass the line above vacuously.
            expect(output.split('\n').filter(line => line.startsWith('error TS'))).toEqual([]);
            expect(output).not.toContain('Module not found');
        }, 60_000);
    }
});
