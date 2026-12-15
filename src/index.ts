export { createCli } from './cli-builder';
export type { Cli, CommandOptions, DispatcherOptions, RunRoutineOptions } from './cli-builder';
export { runRoutine } from './run-routine';
export type { StandaloneRunRoutineOptions } from './run-routine';
export type { RoutineResult, RoutineResultStep } from './routine/executor';
export type {
    CliOptions,
    CliContext,
    AuthedCliContext,
    CommandRegistrar,
    DispatcherHandler,
    CommandDispatcher,
    CustomResolver,
    CustomResolverHelpers,
    ApijackPlugin,
    DisableableCommand,
} from './types';
export {
    PluginNamespaceError,
    PluginCollisionError,
    PluginPeerMismatchError,
    PluginRegistrationError,
} from './plugin/errors';
export { loadProjectAuth, loadProjectCommands, loadProjectDispatchers, loadProjectPlugins, loadProjectResolvers } from './project-loader';
export type { LoadedCommand, LoadedDispatcher } from './project-loader';
export { loadProjectSettings } from './settings';
export type { ProjectSettings } from './settings';
export type { AuthStrategy, AuthSession, ResolvedAuth, SessionAuthConfig } from './auth/types';
export { BasicAuthStrategy } from './auth/basic';
export { BearerTokenStrategy } from './auth/bearer';
export { ApiKeyStrategy } from './auth/api-key';
export { SessionAuthStrategy } from './auth/session-auth';
export { resolveRequestHeaders } from './auth/resolve-headers';
export { deepMergeSessionAuth } from './auth/config-merge';
export type { RoutineDefinition, RoutineStep } from './routine/types';
export { formatOutput } from './output';
export { formatCliError } from './cli-error';
export { isApiError } from './cli-error';
export type { ErrorHint, ApiError } from './cli-error';
export type { CapturedRequest } from './output-request';
export { updateEnvironmentField, verifyCredentials, getActiveEnvConfig } from './config';
export { listRoutinesStructured } from './routine/loader';
export { installPlugin } from './plugin/install';
export type { InstallOptions, InstallResult } from './plugin/install';
export { uninstallPlugin } from './plugin/uninstall';
export type { UninstallOptions, UninstallResult } from './plugin/uninstall';
export { getPluginPaths } from './plugin/paths';
export type { PluginPaths } from './plugin/paths';
