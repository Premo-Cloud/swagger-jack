import { z } from 'zod';
import { defineTool } from '../../../types';
import { textResult } from '../../../utils/text-result';
import { runCli } from '../../../utils/run-cli';

export const getRoutineTemplatesTool = defineTool({
    name: 'get_routine_templates',
    description: 'Get YAML routine step templates for multiple commands at once. Returns each command as a routine step with provided args and available options as comments. Use this to discover command signatures when building routines. Give each command\'s required parameters (see describe_command): path parameters in command, e.g. "pets get 42", and required query/body parameters in args. A command missing one is rejected instead of templated.',
    schema: {
        commands: z.array(
            z.object({
                command: z.string().describe('Command path, e.g. "todos create"'),
                args: z.record(z.string(), z.string()).optional().describe('Flag args to include in the template, keyed by flag, e.g. { "--name": "x" }; required query/body parameters must be here'),
            }),
        ).describe('Commands to get templates for'),
    },
    handler: async (params, ctx) => {
        const templates: string[] = [];

        for (const cmd of params.commands) {
            const cmdParts = cmd.command.split(/\s+/);
            const flagArgs = Object.entries(cmd.args || {}).flatMap(([k, v]) => [
                k,
                String(v),
            ]);
            // `-o` before the command: a project command that declares its own `-o`
            // gets an `-o` after it (#233), and would run instead of being templated.
            // In front, the program rejects it for such a command, so nothing runs.
            const { stdout, stderr, exitCode } = await runCli(ctx.cliInvocation, [
                '-o', 'routine-step',
                ...cmdParts,
                ...flagArgs,
            ], ctx.projectRoot ?? undefined);

            if (exitCode !== 0) {
                const error = /unknown option '-o'/.test(stderr)
                    ? `"${cmd.command}" declares its own -o, so it has no routine-step template`
                    : (stderr || stdout).trim();
                templates.push(`# Error getting template for: ${cmd.command}\n# ${error}`);
            } else {
                templates.push(stdout.trim());
            }
        }

        return textResult(templates.join('\n\n'));
    },
});
