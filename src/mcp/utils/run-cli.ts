export interface RunCliOptions {
    /**
     * Kill the CLI after this many milliseconds and report it as failed, with
     * `timedOut: true` and no output.
     */
    timeoutMs?: number;
}

export async function runCli(
    cliInvocation: string[],
    args: string[],
    cwd?: string,
    options: RunCliOptions = {},
): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut?: boolean }> {
    const proc = Bun.spawn([...cliInvocation, ...args], {
        stdout: 'pipe',
        stderr: 'pipe',
        ...(cwd ? { cwd } : {}),
    });
    // Both at once: reading one to the end first can stall on the other filling up.
    const finished = Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ]).then(([stdout, stderr, exitCode]) => ({ stdout, stderr, exitCode }));

    if (options.timeoutMs === undefined) return finished;

    let timer: ReturnType<typeof setTimeout> | undefined;
    // Doesn't wait for the pipes to close after the kill: a process the CLI started
    // can still hold them open.
    const timedOut = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
            proc.kill('SIGKILL');
            resolve(null);
        }, options.timeoutMs);
    });

    try {
        return (await Promise.race([finished, timedOut])) ?? { stdout: '', stderr: '', exitCode: 1, timedOut: true };
    } finally {
        clearTimeout(timer);
    }
}
