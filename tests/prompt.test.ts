import { describe, test, expect } from 'bun:test';
import { promptOutput } from '../src/prompt';

// A question written to a piped stdout lands in the pipe instead of in front of
// the person answering it, and on Bun leaves fd 1 non-blocking (#210).
describe('promptOutput', () => {
    test('asks on stdout when stdout is a terminal', () => {
        expect(promptOutput(true)).toBe(process.stdout);
    });

    test('asks on stderr when stdout is not a terminal', () => {
        expect(promptOutput(false)).toBe(process.stderr);
    });
});
