import * as readline from 'readline';
import { isatty } from 'tty';

/**
 * Where a prompt's question goes: stdout when it is a terminal, stderr otherwise.
 * With stdout piped (`mycli setup | tee log`), the question would land in the pipe
 * instead of in front of the person answering it, and on Bun, touching
 * `process.stdout` would also leave fd 1 non-blocking for the command that
 * follows, cutting off its output past 64 KB (#210).
 */
export function promptOutput(stdoutIsTTY: boolean = isatty(1)): NodeJS.WriteStream {
    return stdoutIsTTY ? process.stdout : process.stderr;
}

export function prompt(message: string, defaultValue?: string): Promise<string> {
    return new Promise((resolve) => {
        const rl = readline.createInterface({
            input: process.stdin,
            output: promptOutput(),
        });
        rl.question(message, (answer) => {
            rl.close();
            resolve(answer || defaultValue || '');
        });
    });
}

export function hiddenPrompt(message: string, defaultValue?: string): Promise<string> {
    const out = promptOutput();
    out.write(message);

    return new Promise((resolve) => {
        const stdin = process.stdin;
        const wasRaw = stdin.isRaw;
        stdin.setRawMode(true);
        stdin.resume();

        // Enable bracketed paste mode so terminals wrap pastes in \x1b[200~ ... \x1b[201~
        out.write('\x1b[?2004h');

        let input = '';
        let escBuf = '';

        const cleanup = () => {
            out.write('\x1b[?2004l'); // disable bracketed paste mode
            stdin.setRawMode(wasRaw);
            stdin.pause();
            stdin.removeListener('data', onData);
        };

        const onData = (buf: Buffer) => {
            const ch = buf.toString('utf8');

            for (let i = 0; i < ch.length; i++) {
                const c = ch[i];

                // Accumulate escape sequences
                if (escBuf.length > 0 || c === '\x1b') {
                    escBuf += c;

                    // Check for bracketed paste start: \x1b[200~
                    if (escBuf === '\x1b[200~' || escBuf === '\x1b[201~') {
                        escBuf = '';
                        continue;
                    }

                    // Still accumulating — wait for more chars (max 6 for bracketed paste)
                    if (escBuf.length < 6 && escBuf.startsWith('\x1b')) continue;

                    // Not a recognized sequence — discard
                    escBuf = '';
                    continue;
                }

                if (c === '\r' || c === '\n') {
                    cleanup();
                    out.write('\n');
                    resolve(input || defaultValue || '');

                    return;
                } else if (c === '\x7f' || c === '\b') {
                    input = input.slice(0, -1);
                } else if (c === '\x03') {
                    cleanup();
                    out.write('\n');
                    process.exit(2);
                } else if (c! >= ' ') {
                    input += c;
                }
            }
        };

        stdin.on('data', onData);
    });
}
