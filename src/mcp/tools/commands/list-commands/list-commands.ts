import { z } from 'zod';
import { resolve } from 'path';
import { defineTool, type McpContext } from '../../../types';
import { textResult } from '../../../utils/text-result';
import { getGeneratedDir } from '../../../utils/get-generated-dir';
import { runCli } from '../../../utils/run-cli';

/** The hidden flag a CLI answers with its project's own commands as JSON. A copy of
 *  CUSTOM_COMMANDS_JSON_FLAG in cli-builder.ts, which this tool doesn't import: keep in step. */
const CUSTOM_COMMANDS_JSON_FLAG = '--custom-commands-json';

/**
 * How long to wait for the CLI to list its commands: a command file that hangs at
 * import must not hang the tool. Mutable so tests needn't wait the full time.
 */
export const listCommandsConfig = { customCommandsTimeoutMs: 10_000 };

interface CustomCommand {
    path: string;
    description: string;
}

/**
 * Hand-written commands are not in the command map, so ask the CLI for them. A CLI
 * that can't be run, fails, hangs or answers with something else lists none, and
 * `problem` says which, so "no custom commands" and "couldn't tell" differ.
 */
async function customCommands(
    ctx: McpContext,
    timeoutMs: number,
): Promise<{ commands: CustomCommand[]; problem?: string }> {
    let result: Awaited<ReturnType<typeof runCli>>;

    try {
        result = await runCli(ctx.cliInvocation, [CUSTOM_COMMANDS_JSON_FLAG], ctx.projectRoot ?? undefined, { timeoutMs });
    } catch (err) {
        return { commands: [], problem: `the CLI could not be started (${err instanceof Error ? err.message : String(err)})` };
    }

    if (result.timedOut) return { commands: [], problem: `the CLI did not answer within ${Math.round(timeoutMs / 1000)}s` };

    if (result.exitCode !== 0) {
        const reason = result.stderr.trim().split('\n').pop();

        return { commands: [], problem: `the CLI exited with ${result.exitCode}${reason ? `: ${reason}` : ''}` };
    }

    try {
        // The listing is the last line: anything a project file prints while it
        // loads (a console.log at import) comes before it.
        const parsed: unknown = JSON.parse(result.stdout.trimEnd().split('\n').pop() ?? '');

        if (!Array.isArray(parsed)) throw new Error('not a list');

        // A project command file that failed to register is skipped and reported on stderr.
        const failed = result.stderr.split('\n').filter(line => line.startsWith('Warning: project command '));

        return {
            commands: parsed.filter((entry): entry is CustomCommand =>
                typeof entry?.path === 'string' && entry.path !== '' && typeof entry.description === 'string'),
            ...(failed.length > 0
                ? { problem: `some may be missing or fail to run (${failed.map(line => line.replace(/^Warning: /, '')).join('; ')})` }
                : {}),
        };
    } catch {
        return { commands: [], problem: 'its answer was not a command listing' };
    }
}

function customLine({ path, description }: CustomCommand): string {
    return [path, ...(description ? [`- ${description}`] : []), '[custom]'].join('  ');
}

type CommandMap = Record<
    string,
    {
        operationId: string;
        pathParams: string[];
        queryParams: string[];
        hasBody: boolean;
        description?: string;
    }
>;

async function loadCommandMap(ctx: McpContext): Promise<CommandMap | null> {
    try {
        return (await import(resolve(getGeneratedDir(ctx), 'command-map'))).commandMap ?? null;
    } catch {
        return null;
    }
}

export const listCommandsTool = defineTool({
    name: 'list_commands',
    description: 'List available CLI commands. Optionally filter by a prefix to narrow results. Commands marked [custom] are hand-written: run "<command> --help" through run_commands for their arguments.',
    schema: {
        filter: z.string().optional().describe('Optional prefix to filter commands, e.g. "admin" or "todos"'),
    },
    handler: async (params, ctx) => {
        const [commandMap, { commands: custom, problem }] = await Promise.all([
            loadCommandMap(ctx),
            customCommands(ctx, listCommandsConfig.customCommandsTimeoutMs),
        ]);
        const problemNote = problem
            ? [custom.length > 0 ? `(Project commands: ${problem}.)` : `(Project commands could not be listed: ${problem}.)`]
            : [];

        // A project with only hand-written commands still has something to list.
        if (!commandMap && custom.length === 0) {
            return textResult(
                ['Command map not available. Run generate first.', `Looked in: ${getGeneratedDir(ctx)}/command-map.ts`, ...problemNote].join('\n'),
                true,
            );
        }

        const prefix = params.filter?.toLowerCase();
        const matches = (path: string) => !prefix || path.toLowerCase().startsWith(prefix);
        const entries = Object.entries(commandMap ?? {}).filter(([path]) => matches(path));
        const customMatches = custom.filter(cmd => matches(cmd.path));

        const note = [...(commandMap ? [] : ['(No generated API commands: run generate to add them.)']), ...problemNote];

        if (entries.length === 0 && customMatches.length === 0) {
            return textResult(
                params.filter
                    ? [`No commands found matching "${params.filter}".`, ...note].join('\n')
                    : ['No commands available. Run generate first.', ...problemNote].join('\n'),
            );
        }

        const lines = entries.map(([path, info]) => {
            const parts = [path];

            if (info.description) parts.push(`- ${info.description}`);

            if (info.pathParams.length > 0)
                parts.push(`[path: ${info.pathParams.join(', ')}]`);

            if (info.queryParams.length > 0)
                parts.push(`[query: ${info.queryParams.join(', ')}]`);

            if (info.hasBody) parts.push('[has body]');

            return parts.join('  ');
        });

        return textResult([...lines, ...customMatches.map(customLine), ...note].join('\n'));
    },
});
