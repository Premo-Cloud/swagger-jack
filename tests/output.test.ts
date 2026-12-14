import { describe, expect, test } from 'bun:test';
import { join } from 'path';
import { formatOutput, shouldColor } from '../src/output';

describe('formatOutput', () => {
    const sampleData = [
        { id: 1, name: 'Alice', role: 'admin' },
        { id: 2, name: 'Bob', role: 'user' },
    ];

    test('json mode returns pretty-printed JSON', () => {
        const result = formatOutput(sampleData, 'json');
        expect(result).toBe(JSON.stringify(sampleData, null, 2));
    });

    test('table mode returns cli-table3 table for array of objects', () => {
        const result = formatOutput(sampleData, 'table');
        // Table should contain the header keys and row values
        expect(result).toContain('id');
        expect(result).toContain('name');
        expect(result).toContain('role');
        expect(result).toContain('Alice');
        expect(result).toContain('Bob');
        expect(result).toContain('admin');
        expect(result).toContain('user');
        // Should not be JSON (tables use box-drawing characters)
        expect(result).toContain('─');
    });

    test('table mode falls back to JSON for non-array data', () => {
        const obj = { id: 1, name: 'Alice' };
        const result = formatOutput(obj, 'table');
        expect(result).toBe(JSON.stringify(obj, null, 2));
    });

    test('quiet mode returns empty string', () => {
        const result = formatOutput(sampleData, 'quiet');
        expect(result).toBe('');
    });

    const ANSI = /\x1b\[/;

    test('a table without colour has no ANSI escapes (#231)', () => {
        const result = formatOutput(sampleData, 'table', { color: false });

        expect(result).not.toMatch(ANSI);
        expect(result).toContain('│ Alice');
    });

    test('a table with colour colours its borders and header', async () => {
        // In a child process with FORCE_COLOR: cli-table3's colour library reads
        // the environment once, on first load, and switches itself off under CI=true.
        const script = `import { formatOutput } from ${JSON.stringify(join(import.meta.dir, '..', 'src', 'output.ts'))};`
            + `console.log(formatOutput(${JSON.stringify(sampleData)}, 'table', { color: true }));`;
        const proc = Bun.spawn([process.execPath, '-e', script], {
            stdout: 'pipe',
            env: { ...process.env, FORCE_COLOR: '1' },
        });
        const out = await new Response(proc.stdout).text();

        expect(await proc.exited).toBe(0);
        expect(out).toContain('Alice');
        expect(out).toMatch(ANSI);
    });
});

describe('shouldColor (#231)', () => {
    test.each([
        ['a terminal', {}, true, true],
        ['a pipe or file', {}, false, false],
        ['a terminal with NO_COLOR=1', { NO_COLOR: '1' }, true, false],
        ['a terminal with an empty NO_COLOR', { NO_COLOR: '' }, true, true],
    ])('%s', (_label, env, isTty, expected) => {
        expect(shouldColor(env, isTty)).toBe(expected);
    });
});
