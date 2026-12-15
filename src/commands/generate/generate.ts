import { Command } from 'commander';
import { getActiveEnvConfig } from '../../config';
import {
    fetchSpec as defaultFetchSpec,
    generate as defaultGenerate,
    type FetchSpecOptions,
    type GenerateOptions,
} from '../../codegen/index';
import type { ProgramFlag } from '../../codegen/command-map';
import type { AuthStrategy } from '../../auth/types';
import type { SessionManager } from '../../session';

export interface GenerateInput {
    env: { url: string; user: string; password: string } | null;
    specPath: string;
    outDir: string;
    strategy?: AuthStrategy;
    sessionManager?: SessionManager;
    fetchSpec: (opts: FetchSpecOptions) => Promise<unknown>;
    generate: (opts: GenerateOptions) => Promise<void>;
    programFlags?: ProgramFlag[];
    onWarning?: (message: string) => void;
}

export async function generateAction(input: GenerateInput): Promise<void> {
    if (!input.env) {
        throw new Error('No active environment.');
    }

    const spec = await input.fetchSpec({
        baseUrl: input.env.url,
        specPath: input.specPath,
        auth: { username: input.env.user, password: input.env.password },
        strategy: input.strategy,
        sessionManager: input.sessionManager,
    });

    await input.generate({
        spec: spec as GenerateOptions['spec'],
        outDir: input.outDir,
        programFlags: input.programFlags,
        onWarning: input.onWarning,
    });
}

/**
 * The program's own long options. Commander gives these first claim on their flag
 * anywhere on the command line, so a generated flag of the same name loses it.
 * (Help isn't one: a command's own `--help <value>` takes precedence over it.)
 */
export function programFlagNames(program: Command): ProgramFlag[] {
    return program.options
        .filter(option => option.long)
        .map(option => ({ name: option.long!.replace(/^--/, ''), takesValue: option.required || option.optional }));
}

export function registerGenerateCommand(
    program: Command,
    cliName: string,
    specPath: string,
    generatedDir: string,
    configOpts?: { configPath?: string; environment?: string },
    strategy?: AuthStrategy,
    sessionManager?: SessionManager | null,
): void {
    program
        .command('generate')
        .description("Regenerate CLI from the selected (or active) environment's OpenAPI spec")
        .action(async () => {
            const env = getActiveEnvConfig(cliName, configOpts);
            try {
                console.log(`Generating from ${env?.url} ...`);
                await generateAction({
                    env,
                    specPath,
                    outDir: generatedDir,
                    strategy,
                    sessionManager: sessionManager ?? undefined,
                    fetchSpec: defaultFetchSpec,
                    generate: defaultGenerate,
                    programFlags: programFlagNames(program),
                    onWarning: message => console.error(`Warning: ${message}`),
                });
                console.log(`Generated files written to ${generatedDir}`);
            } catch (err) {
                console.error('Generation failed:', err instanceof Error ? err.message : String(err));
                process.exit(1);
            }
        });
}
