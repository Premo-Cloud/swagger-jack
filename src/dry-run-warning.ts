/**
 * The warning a project command without `supportsDryRun` gets in a
 * request-preview run (#235), in one place so MCP tools can tell it apart
 * from the command's own stderr.
 */
export function dryRunWarning(commandPath: string, mode: string): string {
    return `warning: "${commandPath}" doesn't declare ${mode} support (supportsDryRun), so it runs: only its requests through ctx.client are previewed.`;
}

const DRY_RUN_WARNING_LINE = /^warning: ".*" doesn't declare .* support \(supportsDryRun\), so it runs: /;

/** Split `stderr` into dry-run warnings and everything else. */
export function splitDryRunWarnings(stderr: string): { warnings: string[]; rest: string } {
    const lines = stderr.split('\n');

    return {
        warnings: lines.filter(l => DRY_RUN_WARNING_LINE.test(l)),
        rest: lines.filter(l => !DRY_RUN_WARNING_LINE.test(l)).join('\n'),
    };
}
