import { writeSync } from 'fs';
import Table from 'cli-table3';

export type OutputMode = 'json' | 'table' | 'quiet';

export const OUTPUT_MODES: readonly OutputMode[] = ['json', 'table', 'quiet'];

export function isOutputMode(value: unknown): value is OutputMode {
    return (OUTPUT_MODES as readonly unknown[]).includes(value);
}

/** `-o` formats that print the request instead of sending it (`curl-with-creds` includes the credentials). */
export const REQUEST_PREVIEW_FORMATS = ['routine-step', 'curl', 'curl-with-creds'] as const;

let epipeGuarded = false;

/**
 * Print to stdout and resolve once the write has finished.
 *
 * On Bun, touching `process.stdout` or `process.stderr` (reading a property, or
 * writing to it) puts that fd in non-blocking mode, and a later `console.log` then
 * drops whatever a pipe can't take in one write (#204, #210). Writing through
 * `process.stdout.write` and waiting for its callback keeps every byte, even to a
 * slow reader, so a caller that exits afterwards should await this first.
 *
 * Never rejects: a reader that went away (`| head`) is not the command's failure.
 */
export function writeOut(text: string): Promise<void> {
    if (!epipeGuarded) {
        epipeGuarded = true;
        // Without a listener, the EPIPE a closed reader causes is an uncaught
        // exception: a stack dump and exit 1 for `mycli things list | head`.
        process.stdout.on('error', (err: NodeJS.ErrnoException) => {
            if (err.code === 'EPIPE') return;

            // Anything else (ENOSPC on `> /dev/full`) is a real failure: one line, exit 1.
            console.error(`Error: could not write output: ${err.message}`);
            process.exitCode = 1;
        });
    }

    return new Promise((resolve) => {
        // The one sanctioned write: the callback is what makes it safe.
        // eslint-disable-next-line no-restricted-syntax
        process.stdout.write(text, () => resolve());
    });
}

/**
 * Write progress text to stderr without a trailing newline (`\r` status lines,
 * dots), which console.error can't do. Goes straight to fd 2 rather than through
 * `process.stderr`, which on Bun would leave fd 2 non-blocking and cut off large
 * output that follows under `2>&1 |` (#210). Progress is best-effort: a write the
 * fd can't take right now is dropped rather than thrown.
 */
export function writeProgress(text: string): void {
    try {
        writeSync(2, text);
    } catch {
        // EAGAIN on a full non-blocking pipe, or a closed stderr.
    }
}

export function formatOutput(data: unknown, mode: OutputMode): string {
    if (mode === 'quiet') return '';

    if (mode === 'table') return formatTable(data);

    return JSON.stringify(data, null, 2);
}

function formatTable(data: unknown): string {
    if (!Array.isArray(data) || data.length === 0 || typeof data[0] !== 'object' || data[0] === null) {
        console.error('Warning: response is not a flat array of objects, falling back to JSON');

        return JSON.stringify(data, null, 2);
    }

    const keys = Object.keys(data[0] as Record<string, unknown>);
    const table = new Table({ head: keys });

    for (const row of data) {
        const obj = row as Record<string, unknown>;
        table.push(keys.map(k => String(obj[k] ?? '')));
    }

    return table.toString();
}
