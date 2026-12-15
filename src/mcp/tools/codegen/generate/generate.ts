import { defineTool } from '../../../types';
import { textResult } from '../../../utils/text-result';
import { runCli } from '../../../utils/run-cli';

export const generateTool = defineTool({
    name: 'generate',
    description: "Regenerate CLI client code from the active environment's OpenAPI spec.",
    schema: {},
    handler: async (_params, ctx) => {
        const { stdout, stderr, exitCode } = await runCli(
            ctx.cliInvocation,
            ['generate'],
            ctx.projectRoot ?? undefined,
        );

        if (exitCode !== 0) {
            return textResult(
                `Generate failed (exit ${exitCode}):\n${stderr || stdout}`,
                true,
            );
        }

        // Whatever the CLI put on stderr during a successful run, such as generate's
        // warning about a parameter whose flag the program takes, is worth seeing.
        return textResult(stderr ? `${stdout}${stdout.endsWith('\n') ? '' : '\n'}${stderr}` : stdout);
    },
});
