import { existsSync, readdirSync } from 'fs';
import { join, basename } from 'path';
import type { AuthStrategy, SessionAuthConfig } from './auth/types';
import { BUILTIN_RESOLVER_NAMES } from './routine/resolver';
import type { CommandRegistrar, DispatcherHandler, CustomResolver, ApijackPlugin } from './types';
import type { ErrorHint } from './cli-error';

export interface ProjectAuth {
    strategy: AuthStrategy | null;
    onChallenge: SessionAuthConfig['onChallenge'] | null;
}

export async function loadProjectAuth(
    apijackDir: string,
): Promise<ProjectAuth> {
    const authPath = join(apijackDir, 'auth.ts');

    if (!existsSync(authPath)) return { strategy: null, onChallenge: null };

    try {
        const mod = await import(authPath);

        const strategy = (mod.default ?? null) as AuthStrategy | null;
        const onChallenge = (mod.onChallenge ?? null) as SessionAuthConfig['onChallenge'] | null;

        return { strategy, onChallenge };
    } catch {
        return { strategy: null, onChallenge: null };
    }
}

export interface LoadedCommand {
    name: string;
    registrar: CommandRegistrar;
    requiresAuth?: boolean;
    supportsDryRun?: boolean;
}

export async function loadProjectCommands(
    apijackDir: string,
): Promise<LoadedCommand[]> {
    const cmdDir = join(apijackDir, 'commands');

    if (!existsSync(cmdDir)) return [];

    const commands: LoadedCommand[] = [];
    const files = readdirSync(cmdDir).filter(f => f.endsWith('.ts'));

    for (const file of files) {
        try {
            const mod = await import(join(cmdDir, file));
            const name = mod.name ?? basename(file, '.ts');
            const registrar = mod.default as CommandRegistrar;
            const requiresAuth = typeof mod.requiresAuth === 'boolean' ? mod.requiresAuth : undefined;
            const supportsDryRun = typeof mod.supportsDryRun === 'boolean' ? mod.supportsDryRun : undefined;

            if (mod.supportsDryRun !== undefined && supportsDryRun === undefined) {
                console.error(`Warning: .apijack/commands/${file}: supportsDryRun must be true or false; ignoring ${JSON.stringify(mod.supportsDryRun)}`);
            }

            if (typeof registrar === 'function') {
                commands.push({ name, registrar, requiresAuth, supportsDryRun });
            }
        } catch {
            // Skip files that fail to import
        }
    }

    return commands;
}

export interface LoadedDispatcher {
    name: string;
    handler: DispatcherHandler;
    requiresAuth?: boolean;
}

export async function loadProjectDispatchers(
    apijackDir: string,
): Promise<LoadedDispatcher[]> {
    const dispDir = join(apijackDir, 'dispatchers');

    if (!existsSync(dispDir)) return [];

    const dispatchers: LoadedDispatcher[] = [];
    const files = readdirSync(dispDir).filter(f => f.endsWith('.ts'));

    for (const file of files) {
        try {
            const mod = await import(join(dispDir, file));
            const name = mod.name ?? basename(file, '.ts');
            const handler = mod.default as DispatcherHandler;
            const requiresAuth = typeof mod.requiresAuth === 'boolean' ? mod.requiresAuth : undefined;

            if (typeof handler === 'function') {
                dispatchers.push({ name, handler, requiresAuth });
            }
        } catch {
            // Skip files that fail to import
        }
    }

    return dispatchers;
}

export async function loadProjectResolvers(
    apijackDir: string,
): Promise<Map<string, CustomResolver>> {
    const resDir = join(apijackDir, 'resolvers');

    if (!existsSync(resDir)) return new Map();

    const resolvers = new Map<string, CustomResolver>();
    const files = readdirSync(resDir).filter(f => f.endsWith('.ts'));

    for (const file of files) {
        try {
            const mod = await import(join(resDir, file));
            const name = mod.name ?? basename(file, '.ts');
            const resolver = mod.default as CustomResolver;

            if (typeof resolver !== 'function') continue;

            if (typeof name !== 'string' || !name.startsWith('_')) {
                console.error(
                    `Warning: skipping resolver "${file}" — name "${name}" must start with "_" (e.g. "_my_fn")`,
                );
                continue;
            }

            if (BUILTIN_RESOLVER_NAMES.has(name)) {
                console.error(
                    `Warning: skipping resolver "${file}" — name "${name}" collides with a built-in`,
                );
                continue;
            }

            resolvers.set(name, resolver);
        } catch {
            // Skip files that fail to import
        }
    }

    return resolvers;
}

export async function loadProjectPlugins(
    apijackDir: string,
): Promise<ApijackPlugin[]> {
    const pluginsPath = join(apijackDir, 'plugins.ts');

    if (!existsSync(pluginsPath)) return [];

    try {
        const mod = await import(pluginsPath);
        const plugins = mod.default;

        if (!Array.isArray(plugins)) return [];

        return plugins.filter(
            (p): p is ApijackPlugin => p != null && typeof p === 'object' && !Array.isArray(p),
        );
    } catch {
        return [];
    }
}

/**
 * Advice for an error-hint.ts that failed to load because of `@apijack/core`. A value
 * import (`isApiError`) needs the package in the project, which a project on the
 * global apijack binary usually doesn't have: with a node_modules, the import isn't
 * found; without one, Bun fetches whatever version npm has, which may lack the export.
 */
export function errorHintLoadAdvice(err: unknown): string {
    return /@apijack[\\/]core/.test(String(err))
        ? ' It imports from @apijack/core, which this project doesn\'t have installed (or has a different version of): run `bun add -d @apijack/core`, or import only types from it (`import type`).'
        : '';
}

/** `.apijack/error-hint.ts` — default export gives the CLI's own advice for an error it recognizes. */
export async function loadProjectErrorHint(apijackDir: string): Promise<ErrorHint | undefined> {
    const hintPath = join(apijackDir, 'error-hint.ts');

    if (!existsSync(hintPath)) return undefined;

    try {
        const mod = await import(hintPath) as Record<string, unknown>;

        if (typeof mod.default === 'function') return mod.default as ErrorHint;

        // Loaded, but nothing to call: say so, or the hints are just silently missing.
        // Name the likeliest misplaced hint: a function export named like one, or,
        // when there's no default export at all, the only kind of thing it could be.
        const functions = Object.keys(mod).filter(key => key !== 'default' && typeof mod[key] === 'function');
        const named = functions.find(key => /hint/i.test(key)) ?? (mod.default === undefined ? functions[0] : undefined);
        console.error(
            named
                ? `Warning: ${hintPath} exports "${named}" by name; error hints need it as the default export (export default ${named}).`
                : `Warning: ${hintPath} has no function as its default export; error hints are off.`,
        );

        return undefined;
    } catch (err) {
        console.error(`Warning: failed to load error hint from ${hintPath}: ${err}${errorHintLoadAdvice(err)}`);

        return undefined;
    }
}
