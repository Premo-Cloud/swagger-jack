import { readFileSync } from 'fs';
import { Command, type Option } from 'commander';
import type {
    CliOptions,
    CliContext,
    CommandRegistrar,
    DispatcherHandler,
    CommandDispatcher,
    CustomResolver,
    ApijackPlugin,
} from './types';
import { resolveEnvironment, verifyCredentials, saveEnvironment, getActiveEnvConfig, environmentNames, type ResolvedEnvironment } from './config';
import { SessionManager } from './session';
import { formatOutput, isOutputMode, REQUEST_PREVIEW_FORMATS, writeOut, type OutputMode } from './output';
import { formatDryRun, formatCurl, type CapturedRequest } from './output-request';
import { dryRunWarning } from './dry-run-warning';
import { buildDispatcher } from './routine/dispatcher';
import { homedir } from 'os';
import { resolve, join } from 'path';
import { isatty } from 'tty';
import { registerPluginCommand } from './plugin/register';
import { registerPluginsCommand } from './commands/plugins/register';
import { PluginRegistry } from './plugin/registry';
import { loadPluginPeerInfo, checkPeerRange } from './plugin/peer-version';
import { PluginPeerMismatchError } from './plugin/errors';
import { registerSetupCommand, setupAction, setupUrlDefault } from './commands/setup/setup';
import { registerConfigCommand } from './commands/config/register';
import { registerGenerateCommand } from './commands/generate/generate';
import { registerUpgradeCommand } from './commands/upgrade/upgrade';
import { REFRESH_SKILLS_ENV, shouldReinstallPlugin } from './post-update';
import {
    printSkillsResult,
    registerSkillsCommand,
    skillsInstallAction,
    skillsMigrateFromPluginAction,
    skillsUpdateAction,
    type SkillsContext,
} from './commands/skills/skills';
import { collectSkillSources } from './skills/sources';
import { BUILTIN_SKILLS_DIR, claudeDir, claudeSkillsDir, skillsStatePath } from './skills/paths';
import { skillsNotice } from './skills/notice';
import { offerSkillsInstall } from './skills/offer';
import { commandGates } from './command-gates';
import { getPluginPaths } from './plugin/paths';
import { registerMcpCommand } from './commands/mcp/mcp';
import { registerRoutineCommand, loadBuiltinRoutines } from './commands/routine/register';
import { prompt, hiddenPrompt } from './prompt';
import { SessionAuthStrategy } from './auth/session-auth';
import { resolveRequestHeaders } from './auth/resolve-headers';
import { resolveRefreshWiring } from './auth/refresh-wiring';
import type { SessionAuthConfig } from './auth/types';
import { loadPreRequestHook } from './pre-request';
import { ALL_VARIANTS_FLAG } from './codegen/util';
import { debugErrorsEnabled, formatCliError } from './cli-error';
import type { RoutineResult } from './routine/executor';
import { executeRoutine } from './routine/executor';
import { loadRoutineFile, validateRoutine } from './routine/loader';
import { loadAliases, collectCommandPaths, rewriteArgv, resolveLeadingTokens } from './aliases';
import { scanLeadingOptions, takeLeadingOption, findOptionValue, stripShortOptionEquals } from './leading-options';

const coreManifest = JSON.parse(
    readFileSync(join(import.meta.dir, '..', 'package.json'), 'utf-8'),
) as { version: string };

export interface CommandOptions {
    requiresAuth?: boolean;
    /**
     * The command handles request-preview runs (`--dry-run`, `-o curl`,
     * `-o curl-with-creds`): it checks `ctx.dryRun` and skips its own side
     * effects, and its `ctx.client` requests are printed as previews. Without
     * it, such a run warns that the command runs anyway (#235).
     */
    supportsDryRun?: boolean;
}

export interface DispatcherOptions {
    requiresAuth?: boolean;
}

export interface Cli {
    command(name: string, registrar: CommandRegistrar, options?: CommandOptions): void;
    dispatcher(name: string, handler: DispatcherHandler, options?: DispatcherOptions): void;
    resolver(name: string, handler: CustomResolver): void;
    use(plugin: ApijackPlugin): void;
    run(): Promise<void>;
    /** `run()` for a process entry point: a failed command prints one readable error
     *  on stderr (see `formatCliError`) and exits 1, where `run()` rejects. */
    main(): Promise<void>;
    runRoutine(name: string, opts?: RunRoutineOptions): Promise<RoutineResult>;
}

export interface RunRoutineOptions {
    vars?: Record<string, unknown>;
    dryRun?: boolean;
}

/** Still registered, but left out of the bare command listing. */
const DEPRECATED_COMMANDS = new Set(['plugin']);

/**
 * Hidden: print the project's own commands as JSON and exit. The MCP list_commands
 * tool reads this instead of the --help layout (#212).
 */
export const CUSTOM_COMMANDS_JSON_FLAG = '--custom-commands-json'; // list-commands.ts has a copy: keep in step

/** Every command under `root`, at any depth. */
function allCommands(root: Command): Command[] {
    return root.commands.flatMap(cmd => [cmd, ...allCommands(cmd)]);
}

/** The first non-empty line of a description, trimmed at its ends only. */
function firstDescriptionLine(description: string): string {
    return description.split('\n').map(line => line.trim()).find(Boolean) ?? '';
}

/** The commands help would show under `root`, at any depth: a hidden command's subcommands are hidden too. */
function visibleCommandTree(root: Command): Command[] {
    return root.createHelp().visibleCommands(root).flatMap(cmd => [cmd, ...visibleCommandTree(cmd)]);
}

/** A command's path from the program down, e.g. `reports weekly`. */
function commandPath(cmd: Command): string {
    const names: string[] = [];

    for (let c: Command | null = cmd; c?.parent; c = c.parent) names.unshift(c.name());

    return names.join(' ');
}

/** The option `name` (`-x` or `--name`) as `cmd` parses it: its own, or a parent's. */
function findOptionInChain(cmd: Command, name: string): Option | undefined {
    for (let c: Command | null = cmd; c; c = c.parent) {
        const option = c.options.find(o => o.short === name || o.long === name);

        if (option) return option;
    }

    return undefined;
}

/**
 * The index of the last token the option at `tokens[i]` takes, read the way
 * Commander does: `--name=value`, a value in the next token (optional ones only
 * when it isn't an option), `-abc` as switches or `-a` with the value `bc`,
 * and a variadic option's values up to the next option. An unknown option is
 * taken as a switch, since nothing says whether it takes a value.
 */
function lastTokenOfOption(cmd: Command, tokens: readonly string[], i: number): number {
    const token = tokens[i];
    let option: Option | undefined;
    let valueAttached = false;

    if (token.startsWith('--')) {
        const eq = token.indexOf('=');
        option = findOptionInChain(cmd, eq > 0 ? token.slice(0, eq) : token);
        valueAttached = eq > 0;
    } else {
        for (let j = 1; j < token.length; j++) {
            option = findOptionInChain(cmd, `-${token[j]}`);

            if (!option) return i;

            if (option.required || option.optional) {
                valueAttached = j < token.length - 1;
                break;
            }

            if (j === token.length - 1) return i;
        }
    }

    if (!option || !(option.required || option.optional)) return i;

    let last = i;

    if (!valueAttached) {
        const next = tokens[i + 1];

        if (next === undefined || (option.optional && next.startsWith('-'))) return i;

        last = i + 1;
    }

    if (option.variadic) {
        while (last + 1 < tokens.length && !tokens[last + 1].startsWith('-')) last++;
    }

    return last;
}

/**
 * Whether the command `tokens` name (e.g. `['data', 'export', '-o', 'x.csv']`), or
 * a parent of it, declares the short option `flag` itself. The walk follows
 * subcommand names and aliases, steps over options known on the way and their
 * values (`data --since 7 export`, `data -vs 7 export`), and stops at the first
 * other token, so what follows the command doesn't matter.
 */
export function commandDeclaresShortOption(program: Command, tokens: readonly string[], flag: string): boolean {
    let cmd = program;

    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];

        if (token === '--') break;

        if (token.length > 1 && token.startsWith('-')) {
            i = lastTokenOfOption(cmd, tokens, i);
            continue;
        }

        const sub = cmd.commands.find(c => c.name() === token || c.aliases().includes(token));

        if (!sub) break;

        cmd = sub;

        if (cmd.options.some(o => o.short === flag)) return true;
    }

    return false;
}

function showCustomHelp(
    program: Command,
    displayName: string,
    showAll: boolean,
    /** Every Command a project registrar added, so a second command in one file
     *  counts, and a generated group with a project subcommand hooked on doesn't. */
    customCommands: ReadonlySet<Command>,
    /** The built-in Command instances, so an API group that happens to share a
     *  built-in's name (e.g. `mcp` once the built-in is off) isn't listed as one. */
    builtinCommands: ReadonlySet<Command>,
): void {
    console.log(`Usage: ${program.name()} [options] [command]\n`);
    console.log(`${program.description()}\n`);

    // Options
    console.log('Options:');

    for (const opt of program.options) {
        console.log(`  ${opt.flags.padEnd(30)} ${opt.description}`);
    }

    // Not a Commander option: run() takes it out of argv before parsing.
    console.log(`  ${'--config <name>'.padEnd(30)} Use this configured environment instead of the active one`);

    console.log(`  ${'-h, --help'.padEnd(30)} display help for command`);

    // Core commands
    const core = program.commands.filter(
        c => builtinCommands.has(c) && (showAll || !DEPRECATED_COMMANDS.has(c.name())),
    );
    const custom = program.commands.filter(c => !builtinCommands.has(c) && customCommands.has(c));
    const api = program.commands.filter(
        c => !builtinCommands.has(c) && !customCommands.has(c) && c.name() !== 'help',
    );

    if (core.length > 0) {
        console.log('\nCommands:');

        for (const cmd of core) {
            console.log(`  ${cmd.name().padEnd(30)} ${cmd.description()}`);
        }
    }

    if (custom.length > 0) {
        console.log('\nCustom Commands:');

        for (const cmd of custom) {
            console.log(`  ${cmd.name().padEnd(30)} ${firstDescriptionLine(cmd.description())}`);
        }
    }

    if (showAll && api.length > 0) {
        console.log(`\nAPI Commands (${api.length}):`);

        for (const cmd of api) {
            console.log(`  ${cmd.name()}`);
        }
    } else if (api.length > 0) {
        console.log(
            `\n  ${api.length} API command groups available — run '${displayName} --help' to list all`,
        );
    }

    console.log(`\nRun '${displayName} <command> --help' for details on any command.`);
}

export function createCli(options: CliOptions): Cli {
    const consumerCommands: { name: string; registrar: CommandRegistrar; requiresAuth?: boolean; supportsDryRun?: boolean }[] = [];
    const consumerDispatchers = new Map<string, { handler: DispatcherHandler; requiresAuth?: boolean }>();
    const consumerResolvers = new Map<string, CustomResolver>();
    const pluginRegistry = new PluginRegistry();
    const cliName = options.name;
    const displayName = options.programName ?? options.name;

    // Both names end up in paths, prompts and skill names; one that slugs to
    // nothing would produce `~/.` or `-write-routine`. Refuse it up front.
    for (const [label, value] of [['name', cliName], ['programName', displayName]] as const) {
        if (!/[\p{L}\p{N}]/u.test(value)) {
            throw new Error(`CLI ${label} '${value}' must contain at least one letter or digit`);
        }
    }

    const configOpts = options.configPath ? { configPath: options.configPath } : undefined;
    const configDir = options.configPath
        ? resolve(options.configPath, '..')
        : join(homedir(), `.${cliName}`);
    const routinesDir = join(configDir, 'routines');
    const generatedDir = options.generatedDir ?? join(process.cwd(), 'src', 'generated');
    const { mcpEnabled, pluginEnabled } = commandGates(options.disableCommands);
    const defaultRequiresAuth = options.customCommandDefaults?.requiresAuth ?? false;
    let skillSourceWarningsShown = false;
    const collectSources = () => collectSkillSources({
        builtinDir: BUILTIN_SKILLS_DIR,
        projectDir: options.skillsDir,
        includeBuiltin: options.builtinSkills ?? true,
        cli: displayName,
    });
    const skillsCtx: SkillsContext = {
        cli: displayName,
        claudeDir: claudeDir(),
        skillsDir: claudeSkillsDir(),
        statePath: skillsStatePath(),
        marketplaceDir: getPluginPaths(options.version).marketplaceDir,
        loadSources: () => {
            const { sources, warnings } = collectSources();

            if (!skillSourceWarningsShown) {
                skillSourceWarningsShown = true;

                for (const w of warnings) console.error(`${displayName}: skills: ${w}`);
            }

            return sources;
        },
    };
    // Set once `run()` has registered the built-in `skills` command (an API or
    // project command of the same name wins, and then there's nothing to offer).
    let skillsRegistered = false;
    const offerSkills = async (): Promise<void> => {
        if (!skillsRegistered) return;

        try {
            await offerSkillsInstall(skillsCtx, {
                // isatty(1), not process.stdout.isTTY — see the note at the skills notice in run().
                isTTY: Boolean(process.stdin.isTTY) && isatty(1),
                ask: q => prompt(q, ''),
                install: () => printSkillsResult(skillsInstallAction(skillsCtx, [], {})),
            });
        } catch (err) {
            console.error(`${displayName}: skills: ${(err as Error).message}`);
        }
    };
    const effectiveRequiresAuth = (explicit: boolean | undefined): boolean =>
        explicit ?? defaultRequiresAuth;
    // The environment this invocation uses: a leading `--config <name>` (run() sets
    // it), else options.environment, else the env vars / config.json's active one.
    // It selects the credentials, the session file, and the env-level
    // sessionAuth / refreshOn settings.
    let selectedEnvironment = options.environment;
    const envOpts = () => ({ ...configOpts, environment: selectedEnvironment });
    const currentEnvironment = (): ResolvedEnvironment | null => resolveEnvironment(cliName, envOpts());
    const unknownEnvironmentError = (): string | null => {
        if (selectedEnvironment === undefined) return null;

        const names = environmentNames(cliName, configOpts);

        return names.includes(selectedEnvironment)
            ? null
            : `Environment '${selectedEnvironment}' not found. Available: ${names.join(', ') || 'none'}`;
    };
    const sessionManagerFor = (environment: ResolvedEnvironment): SessionManager =>
        SessionManager.forEnvironment(configDir, {
            env: environment.name,
            baseUrl: environment.auth.baseUrl,
            username: environment.auth.username,
        });

    let routineRuntime: {
        ctx: CliContext;
        dispatch: CommandDispatcher;
        customResolvers: Map<string, CustomResolver> | undefined;
        sessionMgr: SessionManager;
        routinesDir: string;
        builtinsMap: Record<string, string> | undefined;
    } | null = null;

    async function _buildRoutineRuntime(): Promise<NonNullable<typeof routineRuntime>> {
        if (routineRuntime) return routineRuntime;

        // 1. Validate plugins (matches cli.run() logic, minus the `plugins check` skip).
        pluginRegistry.validateAll(consumerResolvers);

        for (const plugin of pluginRegistry.getAll()) {
            if (!plugin.__package) {
                console.error(
                    `Warning: plugin "${plugin.name}" did not self-report its package; skipping peer-version check.`,
                );
                continue;
            }

            const info = loadPluginPeerInfo(plugin.__package.name, [process.cwd(), import.meta.dir]);
            const mismatchMsg = checkPeerRange({
                declaredRange: info.declaredRange,
                installedVersion: coreManifest.version,
            });

            if (mismatchMsg) {
                throw new PluginPeerMismatchError(
                    plugin.name,
                    info.declaredRange ?? '(none)',
                    coreManifest.version,
                );
            }
        }

        // 2. Resolve auth from the selected (or active) env config.
        const unknownEnvironment = unknownEnvironmentError();

        if (unknownEnvironment) throw new Error(unknownEnvironment);

        const environment = currentEnvironment();

        if (!environment) {
            throw new Error(`No active env config. Run '${displayName} setup' to configure credentials.`);
        }

        const resolved = environment.auth;

        // 3. Compute auth strategy + sessionMgr.
        const envConfig = getActiveEnvConfig(cliName, envOpts());
        const { mergedSessionAuth, refreshOn } = resolveRefreshWiring(options, envConfig);
        const strategy = mergedSessionAuth
            ? new SessionAuthStrategy(options.auth, mergedSessionAuth)
            : options.auth;
        const sessionMgr = sessionManagerFor(environment);

        // 4. Import generated client (best-effort — same as cli.run()).
        let ApiClientClass: (new (...args: unknown[]) => Record<string, unknown>) | null = null;

        try {
            const cmds = await import(resolve(generatedDir, 'commands'));

            if (cmds.registerGeneratedCommands) {
                const clientMod = await import(resolve(generatedDir, 'client'));
                ApiClientClass = clientMod.ApiClient;
            }
        } catch (err) {
            // A genuinely-absent module is expected before the first `generate`
            // (routines that don't dispatch to API methods still work) — stay
            // silent. A module that exists but fails to import (e.g. a codegen
            // syntax error) is a real problem — surface it to stderr.
            if ((err as { code?: string }).code !== 'ERR_MODULE_NOT_FOUND') {
                console.warn(`[apijack] Generated module failed to import: ${(err as Error).message}`);
            }
        }

        // 5. Build CliContext with lazy session.
        const ctx: CliContext = {
            client: null,
            session: null,
            auth: resolved,
            strategy,
            refreshSession: async () => {
                sessionMgr.invalidate();
                ctx.session = await sessionMgr.resolve(strategy, resolved);
            },
            resolveSession: async () => {
                if (ctx.session) return;

                ctx.session = await sessionMgr.resolve(strategy, resolved);
            },
            saveSession: async () => {
                if (ctx.session) {
                    sessionMgr.save(ctx.session);
                } else {
                    sessionMgr.invalidate();
                }
            },
        };

        // 6. Wire client if generated commands are present.
        if (ApiClientClass) {
            const getHeaders = (method: string) =>
                resolveRequestHeaders(ctx.session ?? { headers: {} }, mergedSessionAuth, method);

            const client = new ApiClientClass(
                resolved.baseUrl ?? '',
                getHeaders,
                async () => { await ctx.refreshSession(); },
                refreshOn,
            ) as Record<string, unknown>;

            ctx.client = client;
            client.ensureReady = ctx.resolveSession;

            // Pre-request hook (project-level)
            const consumerHook = await loadPreRequestHook(configDir);

            if (consumerHook && !consumerHook.beforeDryRun) {
                const existing = client.interceptRequest as
                    ((req: { method: string; url: string; body?: unknown }) => unknown | undefined) | undefined;
                client.interceptRequest = (req: { method: string; url: string; body?: unknown }) => {
                    if (existing) {
                        const result = existing(req);

                        if (result !== undefined) return result;
                    }

                    try {
                        consumerHook.handler(structuredClone(req));
                    } catch { /* observer */ }

                    return undefined;
                };
            } else if (consumerHook?.beforeDryRun) {
                client.preRequest = consumerHook.handler;
            }
        }

        // 7. Build commandMap import (best-effort).
        let commandMap:
            | Record<string, { operationId: string; pathParams: string[]; queryParams: string[]; hasBody: boolean }>
            | undefined;

        try {
            const mapModule = await import(resolve(generatedDir, 'command-map'));
            commandMap = mapModule.commandMap;
        } catch {
            // No command-map available
        }

        // 8. Merge custom resolvers (consumer + plugin stateless).
        const mergedResolvers = new Map<string, CustomResolver>(consumerResolvers);

        for (const plugin of pluginRegistry.getAll()) {
            for (const [key, fn] of Object.entries(plugin.resolvers ?? {})) {
                mergedResolvers.set(key, fn);
            }
        }

        const customResolvers = mergedResolvers.size > 0 ? mergedResolvers : undefined;

        // 9. Wrap dispatcher handlers with ensureReady where required.
        let dispatcherHandlers: Map<string, DispatcherHandler> | undefined;

        if (consumerDispatchers.size > 0) {
            dispatcherHandlers = new Map();

            for (const [name, entry] of consumerDispatchers) {
                if (effectiveRequiresAuth(entry.requiresAuth)) {
                    dispatcherHandlers.set(name, async (args, positional, dctx) => {
                        await ctx.resolveSession();

                        return entry.handler(args, positional, dctx);
                    });
                } else {
                    dispatcherHandlers.set(name, entry.handler);
                }
            }
        }

        // 10. Build dispatch.
        const builtinsMap = options.builtinRoutinesDir
            ? loadBuiltinRoutines(options.builtinRoutinesDir)
            : undefined;
        const dispatch = buildDispatcher({
            commandMap,
            client: ctx.client as Record<string, unknown> | undefined,
            consumerHandlers: dispatcherHandlers,
            customResolvers,
            pluginRegistry,
            preDispatch: options.preDispatch,
            ctx,
            routinesDir,
            builtinsMap,
        });

        routineRuntime = {
            ctx,
            dispatch,
            customResolvers,
            sessionMgr,
            routinesDir,
            builtinsMap,
        };

        return routineRuntime;
    }

    /** Whether an API group or project command claims the `skills` name. */
    async function skillsNameTaken(): Promise<boolean> {
        if (consumerCommands.some(c => c.name === 'skills')) return true;

        try {
            const mod = await import(resolve(generatedDir, 'commands'));

            if (typeof mod.registerGeneratedCommands !== 'function') return false;

            const scratch = new Command();
            mod.registerGeneratedCommands(scratch, {}, () => {});

            return scratch.commands.some(c => c.name() === 'skills' || c.aliases().includes('skills'));
        } catch {
            return false;
        }
    }

    const cli: Cli = {
        command(name: string, registrar: CommandRegistrar, cmdOpts?: CommandOptions): void {
            consumerCommands.push({ name, registrar, requiresAuth: cmdOpts?.requiresAuth, supportsDryRun: cmdOpts?.supportsDryRun });
        },

        dispatcher(name: string, handler: DispatcherHandler, dispOpts?: DispatcherOptions): void {
            consumerDispatchers.set(name, { handler, requiresAuth: dispOpts?.requiresAuth });
        },

        resolver(name: string, handler: CustomResolver): void {
            consumerResolvers.set(name, handler);
        },

        use(plugin: ApijackPlugin): void {
            pluginRegistry.register(plugin);
        },

        async runRoutine(name: string, opts?: RunRoutineOptions): Promise<RoutineResult> {
            const runtime = await _buildRoutineRuntime();
            const def = loadRoutineFile(name, runtime.routinesDir, runtime.builtinsMap);
            const errors = validateRoutine(def);

            if (errors.length > 0) {
                throw new Error(`Validation errors:\n${errors.map(e => `  - ${e}`).join('\n')}`);
            }

            runtime.sessionMgr.invalidate();

            return executeRoutine(def, opts?.vars ?? {}, runtime.dispatch, {
                dryRun: opts?.dryRun,
                silent: true,
                customResolvers: runtime.customResolvers,
                pluginRegistry,
            });
        },

        async run(): Promise<void> {
            // Re-spawned by an update (see post-update.ts): refresh this CLI's
            // installed skills from the new version and stop. Handled before argv
            // is read so it can't collide with an API's own `skills` group.
            if (process.env[REFRESH_SKILLS_ENV] === '1') {
                printSkillsResult(skillsUpdateAction(skillsCtx, { ifInstalled: true }));
                process.exit(0);
            }

            // Load aliases once; reused both for early best-effort token resolution
            // (so pre-build argv reads see through aliases) and for the late
            // validated argv rewrite that runs just before parseAsync.
            const { map: aliasMap, errors: aliasLoadErrors } = loadAliases(configDir, cliName);

            for (const err of aliasLoadErrors) {
                console.error(`${displayName}: aliases: ${err}`);
            }

            // A leading `--config <name>` picks the environment for this one
            // invocation. Take it out of argv so Commander never sees it: a
            // generated command may have a --config option of its own.
            const configFlag = takeLeadingOption(process.argv.slice(2), '--config');

            if (configFlag.found) {
                if (!configFlag.value) {
                    console.error("error: option '--config <name>' argument missing");
                    process.exit(1);
                }

                selectedEnvironment = configFlag.value;
                process.argv = [...process.argv.slice(0, 2), ...configFlag.args];
            }

            const unknownEnvironment = unknownEnvironmentError();

            if (unknownEnvironment) {
                console.error(unknownEnvironment);
                process.exit(1);
            }

            // Leading program options (`--quiet`, `-o json`, ...) come before the
            // command token, so skip them before any check that reads the command.
            const {
                options: leadingOptions,
                leading: leadingArgs,
                rest: commandArgs,
            } = scanLeadingOptions(process.argv.slice(2));
            const effectiveArgs = resolveLeadingTokens(commandArgs, aliasMap);
            const effectiveArgv2 = effectiveArgs[0];
            const effectiveArgv3 = effectiveArgs[1];

            // 0. Validate plugins (namespace, collisions, peer versions).
            // Skip throwing when the user invoked `plugins check` so the command
            // can report all issues non-destructively.
            const isPluginsCheck = effectiveArgv2 === 'plugins' && effectiveArgv3 === 'check';

            if (!isPluginsCheck) {
                pluginRegistry.validateAll(consumerResolvers);

                for (const plugin of pluginRegistry.getAll()) {
                    if (!plugin.__package) {
                        console.error(
                            `Warning: plugin "${plugin.name}" did not self-report its package; skipping peer-version check.`,
                        );
                        continue;
                    }

                    const info = loadPluginPeerInfo(plugin.__package.name, [process.cwd(), import.meta.dir]);
                    const mismatchMsg = checkPeerRange({
                        declaredRange: info.declaredRange,
                        installedVersion: coreManifest.version,
                    });

                    if (mismatchMsg) {
                        throw new PluginPeerMismatchError(
                            plugin.name,
                            info.declaredRange ?? '(none)',
                            coreManifest.version,
                        );
                    }
                }
            }

            const program = new Command();

            // 1. Build Commander program
            program
                .name(displayName)
                .description(options.description)
                .version(options.version);

            // A --config after the command isn't the global one, which goes first
            // (and was taken out of argv above). Say so when a command rejects it.
            // Set before any subcommand exists so they all inherit it.
            program.addHelpText('after', '\nGlobal option (put it before the command):\n  --config <name>  Use this configured environment instead of the active one');
            program.configureOutput({
                outputError: (str, write) => write(
                    /unknown option '--config(=[^']*)?'/.test(str)
                        ? `${str}(--config <name> goes before the command: ${displayName} --config <name> <command> ...)\n`
                        : str,
                ),
            });

            // 2. Register output mode flags
            if (options.outputModes?.includes('table')) {
                program.option('--table', 'Output as table');
            }

            if (options.outputModes?.includes('quiet')) {
                program.option('--quiet', 'Suppress output');
            }

            // JSON is the default output, so `-o json` always works; `table` and
            // `quiet` follow `outputModes`, like `--table` / `--quiet` above.
            const oFormats = [
                ...new Set<string>(['json', ...(options.outputModes ?? ['table', 'quiet']).filter(isOutputMode)]),
                ...REQUEST_PREVIEW_FORMATS,
            ];
            program.option(
                '-o <format>',
                `Output format (${oFormats.join(', ')})`,
                (raw: string) => {
                    // `-o=curl` as `curl`, matching the request-preview detection below.
                    const value = stripShortOptionEquals(raw);

                    // Fails while parsing, so an unknown format fails before any request is sent.
                    // Not InvalidArgumentError: Commander's message quotes the raw token, `=x` for `-o=x`.
                    // Keep the default `commander.error` code: under exitOverride, Commander re-reports
                    // a `commander.invalidArgument` thrown from a parser, printing the error twice (#231).
                    if (!oFormats.includes(value)) {
                        program.error(`error: option '-o <format>' argument '${value}' is invalid. Expected one of: ${oFormats.join(', ')}.`);
                    }

                    return value;
                },
            );
            program.option('--dry-run', 'Preview the API request without executing');

            // 3. Register built-in commands. Track the Command instances so help
            // can tell them apart from API groups and project commands.
            const builtinCommands = new Set<Command>();
            const markBuiltins = (register: () => void): void => {
                const before = new Set(program.commands);
                register();

                for (const c of program.commands) {
                    if (!before.has(c)) builtinCommands.add(c);
                }
            };
            markBuiltins(() => {
                registerSetupCommand(program, cliName, {
                    allowedCidrs: options.allowedCidrs,
                    configPath: options.configPath,
                    displayName,
                    defaultUrl: options.defaultUrl,
                    afterSave: offerSkills,
                });
                registerConfigCommand(program, cliName, {
                    configPath: options.configPath,
                    knownSites: options.knownSites,
                    allowedCidrs: options.allowedCidrs,
                    displayName,
                    sessions: { configDir, currentEnvironment },
                });
                registerUpgradeCommand(program, options.version, {
                    reinstallPlugin: () => shouldReinstallPlugin({
                        mcpEnabled,
                        pluginEnabled,
                        marketplaceDir: getPluginPaths(options.version).marketplaceDir,
                    }),
                });

                if (mcpEnabled) {
                    registerMcpCommand(
                        program,
                        cliName,
                        resolve(options.generatedDir || 'src/generated'),
                        join(homedir(), '.' + options.name, 'routines'),
                        { environment: () => selectedEnvironment, configPath: options.configPath },
                    );
                }

                if (pluginEnabled) {
                    registerPluginCommand(program, displayName, options.version, {
                        migrateSkills: () => {
                            // Only a CLI with its own `skills` command can manage what this
                            // installs; otherwise keep the plugin's copies so nothing is lost.
                            if (!skillsRegistered) return { keepPluginSkills: true };

                            const result = skillsMigrateFromPluginAction(skillsCtx);
                            printSkillsResult(result);

                            return { keepPluginSkills: result.keepPluginSkills };
                        },
                    });
                }

                // Core's version, as the startup check uses: options.version is this CLI's own.
                registerPluginsCommand(program, pluginRegistry, coreManifest.version);
            });

            // 4. Resolve auth
            let environment = currentEnvironment();
            let offerSkillsAfterRegistration = false;
            let resolved = environment?.auth ?? null;

            const cmd = effectiveArgv2;
            const skipAuthCommands = new Set([
                'help',
                'login',
                'setup',
                'config',
                'routine',
                'generate',
                'upgrade',
                'plugins',
                // Only while the built-in exists: with it off, an API group of
                // that name is an ordinary API command and needs auth.
                ...(mcpEnabled ? ['mcp'] : []),
                ...(pluginEnabled ? ['plugin'] : []),
                // The built-in `skills` gives way to an API group or project command
                // of that name (step 10b); then it's theirs, and needs auth.
                ...(cmd === 'skills' && await skillsNameTaken() ? [] : ['skills']),
            ]);
            const isVersion = leadingOptions.some(o => o.flag === '--version' || o.flag === '-V');
            // A leading --config is already out of argv, so this holds behind one too.
            const isCustomCommandsListing = process.argv.length === 3 && process.argv[2] === CUSTOM_COMMANDS_JSON_FLAG;
            const isHelpOrVersion = isVersion
                || process.argv.includes('--help') || process.argv.includes('-h')
                // Like help: only lists commands, so no setup prompt and no session.
                || isCustomCommandsListing;

            if (
                !resolved
                && process.stdin.isTTY
                && cmd
                && !skipAuthCommands.has(cmd)
                && !isHelpOrVersion
            ) {
                console.log(`${displayName} Setup\n`);
                const envName = await prompt('Environment name [default]: ', 'default');
                const urlDefault = setupUrlDefault(options.defaultUrl);
                const url = await prompt(`URL [${urlDefault}]: `, urlDefault);
                const user = await prompt('Username/Email: ');
                const password = await hiddenPrompt('Password: ');

                if (user && password) {
                    const result = await setupAction({
                        cliName, envName, url, user, password,
                        verify: verifyCredentials,
                        save: saveEnvironment,
                        saveOpts: configOpts ?? {},
                    });

                    if (!result.verified) {
                        console.error(result.verifyReason);
                        console.error("Credentials saved anyway — they'll be used when the server is available.");
                    } else {
                        console.log('Credentials verified.');
                    }

                    console.log(`Saved environment '${envName}' to ~/.${cliName}/config.json`);
                    console.log(`Switched to '${envName}'\n`);
                    // Asked once `skills` is registered (below), when we know whether it exists.
                    offerSkillsAfterRegistration = true;
                } else {
                    console.error('Setup cancelled.');
                    process.exit(2);
                }

                environment = currentEnvironment();
                resolved = environment?.auth ?? null;
            }

            // 5. Compute auth strategy (no network — just config)
            let mergedSessionAuth: SessionAuthConfig | undefined;
            let refreshOn: number[] | undefined;
            let strategy = options.auth;
            let sessionMgr: SessionManager | null = null;

            if (environment) {
                const envConfig = getActiveEnvConfig(cliName, envOpts());
                ({ mergedSessionAuth, refreshOn } = resolveRefreshWiring(options, envConfig));
                strategy = mergedSessionAuth
                    ? new SessionAuthStrategy(options.auth, mergedSessionAuth)
                    : options.auth;
                sessionMgr = sessionManagerFor(environment);
            }

            // 5b. Register generate (depends on strategy + sessionMgr from step 5)
            markBuiltins(() => registerGenerateCommand(
                program,
                cliName,
                options.specPath,
                generatedDir,
                envOpts(),
                strategy,
                sessionMgr,
            ));

            // 6. Import generated commands (ALWAYS — no auth needed)
            let commandsModule: Record<string, unknown> | null = null;
            let ApiClientClass: (new (...args: unknown[]) => Record<string, unknown>) | null = null;

            try {
                const cmds = await import(resolve(generatedDir, 'commands'));

                if (cmds.registerGeneratedCommands) {
                    commandsModule = cmds;
                    const clientMod = await import(resolve(generatedDir, 'client'));
                    ApiClientClass = clientMod.ApiClient;
                }
            } catch (err) {
                // A genuinely-absent module is expected before the consumer runs
                // `generate` — stay silent. A module that exists but fails to
                // import (e.g. a codegen syntax error) is a real problem — surface it.
                if ((err as { code?: string }).code !== 'ERR_MODULE_NOT_FOUND') {
                    console.warn(`[apijack] Generated module failed to import: ${(err as Error).message}`);
                }
            }

            // 7. Detect request-preview output modes. Read `-o` the way Commander
            // does (`-o curl`, `-ocurl`, before or after the command, last wins),
            // or `-ocurl` would miss the preview and send the request. Provisional:
            // step 12a switches `-o` off when the command being run owns it (#233).
            // Read when a request is made or a command runs, not captured here.
            const isDryRun = process.argv.includes('--dry-run') && effectiveArgv2 !== 'routine';
            let oVal = findOptionValue(process.argv.slice(2), '-o');
            let isCurl = oVal === 'curl';
            let isCurlWithCreds = oVal === 'curl-with-creds';
            let isRoutineStep = oVal === 'routine-step';
            let isRequestPreview = isDryRun || isCurl || isCurlWithCreds;
            // Skip auth resolution for preview/inspection modes. curl-with-creds still resolves.
            let skipAuthResolution = isRoutineStep || isDryRun || isCurl || isHelpOrVersion;

            // Commander can still find a preview `-o` the lookup missed, e.g. inside
            // `-vocurl` with a consumer-registered `-v`. Fail before any action
            // (registered first, so before the requiresAuth hook and any project
            // hook) rather than send.
            program.hook('preAction', () => {
                const parsed = program.opts().o as string | undefined;

                if (
                    parsed !== oVal
                    // Every preview format, so one added to the list can't slip past and send.
                    && (REQUEST_PREVIEW_FORMATS as readonly (string | undefined)[]).includes(parsed)
                ) {
                    program.error(`error: -o ${parsed} was not recognized early enough to preview safely; pass it as a separate "-o ${parsed}" token`);
                }
            });

            // Shared session resolver — lazy, runs on first API request or explicit consumer call
            const resolveSession = async (): Promise<void> => {
                if (!resolved || !sessionMgr) {
                    throw new Error(`Not authenticated. Run '${displayName} setup' to configure credentials.`);
                }

                if (ctx && ctx.session) return;

                const session = await sessionMgr.resolve(strategy, resolved);

                if (ctx) ctx.session = session;
            };

            // 8. Create CliContext with lazy session
            let ctx: CliContext | null = null;

            if (resolved) {
                ctx = {
                    client: null,
                    session: null,
                    auth: resolved,
                    strategy,
                    // Provisional: set again in step 12a. A plain property, so a command
                    // that already keeps its own dryRun on ctx can still write it.
                    dryRun: isRequestPreview,
                    refreshSession: async () => {
                        sessionMgr!.invalidate();
                        ctx!.session = await sessionMgr!.resolve(strategy, resolved!);
                    },
                    resolveSession,
                    saveSession: async () => {
                        if (!sessionMgr) {
                            throw new Error(`Not authenticated. Run '${displayName} setup' to configure credentials.`);
                        }

                        if (ctx!.session) {
                            sessionMgr.save(ctx!.session);
                        } else {
                            sessionMgr.invalidate();
                        }
                    },
                };
            }

            // A previewed request, in the format the run asked for.
            const printRequestPreview = (captured: CapturedRequest): void => {
                if (isCurl) {
                    console.log(formatCurl(captured, { includeCreds: false }));
                } else if (isCurlWithCreds) {
                    console.log(formatCurl(captured, { includeCreds: true }));
                } else {
                    console.log(formatDryRun(captured));
                }
            };
            // Set when the command being run is a project command that supports dry runs.
            let printClientPreviews = false;

            // 9. Create ApiClient and register generated commands
            let generatedCommandsRegistered = false;
            // Generated actions call onResult without awaiting it; run() waits for
            // these so a caller that exits after run() doesn't cut the output off.
            const pendingOutput: Promise<void>[] = [];

            if (commandsModule && ApiClientClass) {
                const registerFn = commandsModule.registerGeneratedCommands as (
                    program: Command, client: unknown, onResult: (result: unknown) => void,
                ) => void;

                // Headers provider — reads from resolved session
                const getHeaders = (method: string) =>
                    resolveRequestHeaders(ctx?.session ?? { headers: {} }, mergedSessionAuth, method);

                // Create client
                const client = new ApiClientClass(
                    resolved?.baseUrl ?? '',
                    getHeaders,
                    ctx ? async () => { await ctx!.refreshSession(); } : undefined,
                    refreshOn,
                ) as Record<string, unknown>;

                if (ctx) ctx.client = client;

                // Wire ensureReady — lazy session resolution before first real request
                client.ensureReady = resolveSession;

                // Request-preview modes: hand back the request instead of sending it.
                // Reads the flags per request, since step 12a can still switch `-o`
                // off; a registrar's own requests, made before then, stay previewed.
                // A project command that supports dry runs gets its requests printed
                // here, as they're made; a generated command's go out through onResult.
                const previewInterceptor = (
                    req: { method: string; url: string; body?: unknown },
                ): unknown => {
                    if (!isRequestPreview) return undefined;

                    const printed = (captured: CapturedRequest): CapturedRequest => {
                        if (printClientPreviews) printRequestPreview(captured);

                        return captured;
                    };

                    if (isCurlWithCreds) {
                        return (async () => {
                            await resolveSession();

                            return printed({
                                ...req,
                                headers: { ...getHeaders(req.method), 'Content-Type': 'application/json' },
                            });
                        })();
                    }

                    return printed({ ...req, headers: { 'Content-Type': 'application/json' } });
                };

                client.interceptRequest = previewInterceptor;

                // Wire consumer pre-request hook
                const consumerHook = await loadPreRequestHook(configDir);

                if (consumerHook) {
                    if (consumerHook.beforeDryRun) {
                        // Sees ALL requests (before interceptor). structuredClone in generated pipeline.
                        client.preRequest = consumerHook.handler;
                    } else {
                        // Only sees real requests: the ones the preview interceptor lets through.
                        client.interceptRequest = (
                            req: { method: string; url: string; body?: unknown },
                        ) => {
                            const previewed = previewInterceptor(req);

                            if (previewed !== undefined) return previewed;

                            try {
                                consumerHook.handler(structuredClone(req));
                            } catch { /* observer */ }

                            return undefined;
                        };
                    }
                }

                // Build onResult handler
                const onResult = (result: unknown): Promise<void> | undefined => {
                    if (result === undefined) return;

                    // Handle request preview modes
                    if (isRequestPreview && result && typeof result === 'object' && 'method' in result && 'url' in result) {
                        printRequestPreview(result as CapturedRequest);

                        return;
                    }

                    // `-o table|quiet|json` wins over `--table` / `--quiet` (#217).
                    const oMode = program.opts().o as string | undefined;
                    const mode: OutputMode = isOutputMode(oMode)
                        ? oMode
                        : program.opts().table
                            ? 'table'
                            : program.opts().quiet
                                ? 'quiet'
                                : 'json';
                    const output = formatOutput(result, mode);

                    // Not console.log: a coloured table (a terminal) has cli-table3's colour
                    // check read `process.stdout`, which leaves console.log cutting off a large
                    // table (#210). writeOut is safe either way.
                    if (!output) return;

                    const written = writeOut(`${output}\n`);
                    pendingOutput.push(written);

                    return written;
                };

                registerFn(program, client, onResult);
                generatedCommandsRegistered = true;
            }

            // 10. Register consumer commands and attach per-command requiresAuth preAction hooks.
            // Track the actual Command instances each registrar adds (not just the logical name),
            // so the hook still fires if the registrar names its subcommand differently.
            const requiresAuthCommands = new Set<Command>();
            // Every Command a project registrar adds, at any depth: a second command in
            // one file, and a subcommand hooked onto a generated group (but not the group).
            const customCommands = new Set<Command>();

            // Project commands that handle request-preview runs themselves (#235).
            const dryRunCommands = new Set<Command>();

            for (const { name, registrar, requiresAuth, supportsDryRun } of consumerCommands) {
                const before = new Set(allCommands(program));
                // When auth is not configured, ctx is null. Consumers should only touch ctx
                // inside action callbacks (which won't run until run() is further along).
                // Awaited, so an async registrar's commands are in the tree for the diff below.
                try {
                    await registrar(program, ctx ?? (null as unknown as CliContext));
                } catch (err) {
                    // Listing only: one broken file (say, one that hooks onto a generated
                    // group before `generate` has run) mustn't hide every other command.
                    // Said on stderr, which list_commands passes on.
                    if (!isCustomCommandsListing) throw err;

                    console.error(`Warning: project command "${name}" failed to register: ${err instanceof Error ? err.message : String(err)}`);
                }

                for (const cmd of allCommands(program)) {
                    if (before.has(cmd)) continue;

                    customCommands.add(cmd);

                    // At any depth, so a subcommand hooked onto a generated group gets
                    // its session even though the group itself doesn't need one.
                    if (effectiveRequiresAuth(requiresAuth)) requiresAuthCommands.add(cmd);

                    if (supportsDryRun) dryRunCommands.add(cmd);
                }
            }

            // A request preview holds back a project command's ctx.client requests, but
            // the command itself still runs. One that supports dry runs gets those
            // requests printed; any other is run with a warning (refused in 2.0, #236).
            // Per action, and put back after it, so a command that runs another
            // (`program.parseAsync([...])`) prints only what its own run asks for.
            const printClientPreviewsBefore: boolean[] = [];

            program.hook('preAction', (_thisCommand, actionCommand) => {
                printClientPreviewsBefore.push(printClientPreviews);
                printClientPreviews = isRequestPreview && dryRunCommands.has(actionCommand);

                // -o routine-step prints a template instead of running the command.
                if (!isRequestPreview || isRoutineStep || !customCommands.has(actionCommand)) return;

                if (!dryRunCommands.has(actionCommand)) {
                    const mode = isCurl ? '-o curl' : isCurlWithCreds ? '-o curl-with-creds' : '--dry-run';
                    console.error(dryRunWarning(commandPath(actionCommand), mode));
                }
            });
            program.hook('postAction', () => {
                printClientPreviews = printClientPreviewsBefore.pop() ?? false;
            });

            if (requiresAuthCommands.size > 0) {
                program.hook('preAction', async (_thisCommand, actionCommand) => {
                    // Read now: step 12a may have switched a preview `-o` off.
                    if (skipAuthResolution) return;

                    for (let cmd: Command | null = actionCommand; cmd && cmd !== program; cmd = cmd.parent) {
                        if (requiresAuthCommands.has(cmd)) {
                            await resolveSession();

                            return;
                        }
                    }
                });
            }

            // 10b. Built-in `skills`, registered last so an API group or project
            // command with the same name wins instead of crashing Commander.
            if (!program.commands.some(c => c.name() === 'skills' || c.aliases().includes('skills'))) {
                markBuiltins(() => registerSkillsCommand(program, skillsCtx));
                skillsRegistered = true;
            }

            if (offerSkillsAfterRegistration) await offerSkills();

            // Code generated before #210 doesn't await onResult, so a command's output can
            // still be on its way out when its action returns. Commander runs postAction
            // hooks newest first, so this one, added after the project's commands, runs
            // before any postAction hook of theirs: what they print comes after the output.
            program.hook('postAction', async () => {
                await Promise.all(pendingOutput);
            });

            // 11. Build dispatcher
            let commandMap:
                | Record<
                    string,
                    {
                        operationId: string;
                        pathParams: string[];
                        queryParams: string[];
                        hasBody: boolean;
                    }
                >
                | undefined;

            try {
                const mapModule = await import(resolve(generatedDir, 'command-map'));
                commandMap = mapModule.commandMap;
            } catch {
                // No command-map available
            }

            let dispatch: CommandDispatcher | undefined;

            // Merge consumer resolvers (from cli.resolver()) + stateless plugin resolvers
            const mergedResolvers = new Map<string, CustomResolver>(consumerResolvers);

            for (const plugin of pluginRegistry.getAll()) {
                for (const [key, fn] of Object.entries(plugin.resolvers ?? {})) {
                    mergedResolvers.set(key, fn);
                }
            }

            const customResolvers = mergedResolvers.size > 0 ? mergedResolvers : undefined;

            // Unwrap dispatcher entries and wrap requiresAuth handlers with ensureReady
            let dispatcherHandlers: Map<string, DispatcherHandler> | undefined;

            if (consumerDispatchers.size > 0) {
                dispatcherHandlers = new Map();

                for (const [name, entry] of consumerDispatchers) {
                    if (effectiveRequiresAuth(entry.requiresAuth)) {
                        dispatcherHandlers.set(name, async (args, positional, dctx) => {
                            await resolveSession();

                            return entry.handler(args, positional, dctx);
                        });
                    } else {
                        dispatcherHandlers.set(name, entry.handler);
                    }
                }
            }

            if (ctx) {
                dispatch = buildDispatcher({
                    commandMap,
                    client: ctx.client as Record<string, unknown> | undefined,
                    consumerHandlers: dispatcherHandlers,
                    customResolvers,
                    pluginRegistry,
                    preDispatch: options.preDispatch,
                    ctx,
                    routinesDir,
                    builtinsMap: options.builtinRoutinesDir
                        ? loadBuiltinRoutines(options.builtinRoutinesDir)
                        : undefined,
                });
            }

            // 12. Register routine commands
            markBuiltins(() => registerRoutineCommand(program, cliName, routinesDir, dispatch, options.builtinRoutinesDir, customResolvers, pluginRegistry, displayName));

            // 12a. A project command that declares a short `-o` of its own, or sits under
            // one that does, gets it (#233): the program's `-o <format>` would otherwise
            // take the value wherever it appears. For that run the program has no `-o`,
            // so no `-o` format or preview applies (`--dry-run` still does). The command
            // is found the way step 13 routes argv, aliases included.
            const routedArgs = rewriteArgv(
                commandArgs,
                aliasMap,
                collectCommandPaths(program),
                { generatedCommandsPresent: generatedCommandsRegistered },
            ).rewrittenArgs;

            if (commandDeclaresShortOption(program, routedArgs, '-o')) {
                // Commander has no way to remove an option, but parsing and help only
                // look options up in `options` (Commander 14), so taking it out of that
                // array is enough; nothing emits its `option:o` listener any more.
                const programO = program.options.findIndex(o => o.short === '-o');

                if (programO !== -1) (program.options as Option[]).splice(programO, 1);

                oVal = undefined;
                isCurl = false;
                isCurlWithCreds = false;
                isRoutineStep = false;
                isRequestPreview = isDryRun;
                skipAuthResolution = isDryRun || isHelpOrVersion;
            }

            if (ctx) ctx.dryRun = isRequestPreview;

            // 13. Handle -o routine-step
            if (isRoutineStep) {
                program.hook('preAction', (_thisCommand, actionCommand) => {
                    const cmdParts: string[] = [];
                    let cmd: Command = actionCommand;

                    while (cmd.parent && cmd.parent !== program) {
                        cmdParts.unshift(cmd.name());
                        cmd = cmd.parent;
                    }

                    cmdParts.unshift(cmd.name());
                    const commandPath = cmdParts.join(' ');

                    // Get all options from the command definition. `--all-variants`
                    // (and `-V`, which generated code used for it before #221) only
                    // shapes help and this template: it isn't an argument.
                    const allOptions = actionCommand.options || [];
                    const skipFlags = new Set([
                        '-o',
                        '-V',
                        ALL_VARIANTS_FLAG,
                    ]);
                    const skipKeys = new Set(allOptions
                        .filter(opt => skipFlags.has(opt.long ?? opt.short ?? ''))
                        .map(opt => opt.attributeName()));
                    const showVariants = process.argv.includes(ALL_VARIANTS_FLAG);

                    // Get provided values
                    const opts = actionCommand.opts();
                    const providedArgs: Record<string, unknown> = {};

                    for (const [key, val] of Object.entries(opts)) {
                        if (val !== undefined && key !== 'output' && !skipKeys.has(key)) {
                            providedArgs[`--${key}`] = val;
                        }
                    }

                    // Build output lines manually for comment support
                    const positional = actionCommand.args || [];
                    const lines: string[] = [];
                    lines.push(`- name: ${cmdParts[cmdParts.length - 1]}`);
                    lines.push(`  command: ${commandPath}`);

                    if (
                        allOptions.length > 0
                        || Object.keys(providedArgs).length > 0
                    ) {
                        lines.push('  args:');
                        const emitted = new Set<string>();

                        // Provided args first (uncommented)
                        for (const [flag, val] of Object.entries(providedArgs)) {
                            if (skipFlags.has(flag)) continue;

                            lines.push(`    ${flag}: ${JSON.stringify(val)}`);
                            emitted.add(flag);
                        }

                        // Remaining options as commented-out
                        for (const opt of allOptions) {
                            const flag = opt.long || opt.short;

                            if (!flag || skipFlags.has(flag) || emitted.has(flag))
                                continue;

                            // Skip hidden (variant-specific) options unless --all-variants
                            if (opt.hidden && !showVariants) continue;

                            const desc = opt.description || '';
                            lines.push(
                                `    # ${flag}: "" # optional — ${desc}`,
                            );
                        }
                    }

                    if (positional.length > 0) {
                        lines.push('  args-positional:');

                        for (const p of positional)
                            lines.push(`    - ${JSON.stringify(p)}`);
                    }

                    console.log(lines.join('\n'));
                    process.exit(0);
                });
            }

            if (isCustomCommandsListing) {
                // From the tree as it ends up, in its order: a command one registrar added
                // and a later one removed is gone. What help hides stays hidden here too.
                const listing = visibleCommandTree(program)
                    .filter(cmd => customCommands.has(cmd))
                    .map(cmd => ({ path: commandPath(cmd), description: firstDescriptionLine(cmd.description()) }));
                // On a line of its own, after anything a project file printed while loading.
                await writeOut(`\n${JSON.stringify(listing)}\n`);
                process.exit(0);
            }

            // 12. Custom help — intercept no command (past any leading program
            // options) and --help. --version, and any option this program would
            // reject, go to Commander.
            const isHelpFlag = (flag: string) => flag === '--help' || flag === '-h';
            const leadingAccepted = leadingOptions.every(o =>
                o.known
                && (isHelpFlag(o.flag) || program.options.some(opt => opt.short === o.flag || opt.long === o.flag)),
            );

            if (commandArgs.length === 0 && !isVersion && leadingAccepted) {
                const showAll = leadingOptions.some(o => isHelpFlag(o.flag));
                showCustomHelp(program, displayName, showAll, customCommands, builtinCommands);
                process.exit(0);
            }

            // 13. Apply project-local aliases (.apijack/aliases.json) by rewriting argv
            // before Commander parses. Real command paths always win over aliases;
            // expansions that don't resolve to a known command are skipped with an error
            // — unless codegen hasn't run yet (or ran incompletely), in which case
            // there's nothing meaningful to validate against and unresolved expansions
            // are skipped silently.
            // The map was already loaded at the top of run() for early best-effort
            // resolution of pre-build argv reads — we reuse it here for the validated
            // rewrite now that the full Commander tree exists.
            if (Object.keys(aliasMap).length > 0) {
                const realPaths = collectCommandPaths(program);
                const { rewrittenArgs, warnings, errors } = rewriteArgv(
                    commandArgs,
                    aliasMap,
                    realPaths,
                    // Set iff generated-command registration actually ran, so this
                    // guard cannot diverge from the registration condition above.
                    { generatedCommandsPresent: generatedCommandsRegistered },
                );

                for (const w of warnings) {
                    console.error(`${displayName}: aliases: ${w}`);
                }

                for (const e of errors) {
                    console.error(`${displayName}: aliases: ${e}`);
                }

                // Leading program options stay in front of the expansion.
                process.argv = [...process.argv.slice(0, 2), ...leadingArgs, ...rewrittenArgs];
            }

            // 14. Parse and execute
            if (skillsRegistered) {
                try {
                    // Quiet sources: the notice runs on every command, and a bad project
                    // skill is reported by the `skills` commands, not on each run.
                    // Ask the file descriptors, not `process.stdout` / `process.stderr`: on Bun,
                    // reading either stream puts its fd in non-blocking mode, and console.log
                    // then drops whatever a pipe cannot take in one write (#204). For the same
                    // reason the notice goes out through console.error, which leaves fd 2 alone,
                    // rather than process.stderr.write (#210).
                    const notice = skillsNotice({ ...skillsCtx, loadSources: () => collectSources().sources }, {
                        stdoutTTY: isatty(1),
                        stderrTTY: isatty(2),
                        argv: process.argv.slice(2),
                        command: effectiveArgv2,
                        subcommand: effectiveArgv3,
                    });

                    if (notice) console.error(notice);
                } catch {
                    // A notice must never break the command.
                }
            }

            await program.parseAsync();
            await Promise.all(pendingOutput);
        },

        async main(): Promise<void> {
            try {
                await cli.run();
            } catch (error) {
                // The runtime's own uncaught-error dump, stack trace included.
                if (debugErrorsEnabled()) throw error;

                const report = `${formatCliError(error, options.errorHint)}\n`;

                // Exit only once both streams have taken everything: exiting right after a
                // write drops whatever a full pipe had not taken yet. Ending stdout first
                // flushes what the command printed before it failed.
                await new Promise<never>(() => {
                    // The command is over, and the callback is what lets us exit safely.
                    // eslint-disable-next-line no-restricted-syntax
                    process.stdout.end(() => process.stderr.write(report, () => process.exit(1)));
                });
            }
        },
    };

    return cli;
}
