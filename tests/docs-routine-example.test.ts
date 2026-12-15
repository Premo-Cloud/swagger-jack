import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { parseRoutine, validateRoutine } from '../src/routine/loader';
import { executeRoutine } from '../src/routine/executor';
import type { CommandDispatcher } from '../src/types';

/**
 * The "Routine YAML Format" example in the agent guides must run as written (#223):
 * the guides used to show a list-form `assert` the engine never supported, so a
 * routine copied from them failed with `expr.match is not a function`.
 */

const repoRoot = join(import.meta.dir, '..');
const GUIDES = ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md'];

/** The yaml code block under the "### Routine YAML Format" heading. */
function routineExample(markdown: string): string | undefined {
    // Windows checkouts have CRLF line endings.
    return markdown.replace(/\r\n/g, '\n').match(/### Routine YAML Format\n+```yaml\n([\s\S]*?)```/)?.[1];
}

function dispatcherReturning(name: string): CommandDispatcher {
    return async (command) => {
        if (command === 'resources create') return { id: 1, status: 'ready', items: [{ id: 'a' }, { id: 'b' }] };

        if (command === 'resources get') return { id: 1, name };

        return { ok: true };
    };
}

describe('documented routine example', () => {
    for (const guide of GUIDES) {
        const yaml = routineExample(readFileSync(join(repoRoot, guide), 'utf-8'));

        test(`${guide}: passes routine validate`, () => {
            expect(yaml).toBeDefined();
            expect(validateRoutine(parseRoutine(yaml!))).toEqual([]);
        });

        test(`${guide}: assert passes when the response matches`, async () => {
            const result = await executeRoutine(parseRoutine(yaml!), {}, dispatcherReturning('default-value'), { silent: true });

            expect(result.status).toBe('ok');
            expect(result.stepsFailed).toBe(0);
        });

        test(`${guide}: assert fails the step when the response differs`, async () => {
            const result = await executeRoutine(parseRoutine(yaml!), {}, dispatcherReturning('something-else'), { silent: true });

            expect(result.status).toBe('failed');
            expect(result.steps.find(s => s.name === 'verify-resource')?.status).toBe('failed');
        });
    }
});
