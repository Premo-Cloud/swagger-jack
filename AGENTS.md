# apijack

apijack is a framework for generating full-featured CLIs from OpenAPI specs. It produces typed API clients, Commander-based command trees, and supports AI-agentic workflow automation via routines.

## Quick Start

```ts
import { createCli, BasicAuthStrategy } from "@apijack/core";

const cli = createCli({
  name: "mycli",
  description: "My API CLI",
  version: "1.0.0",
  specPath: "/v3/api-docs",
  auth: new BasicAuthStrategy(),
});

await cli.main();
```

## Failed commands

A command that fails by throwing exits 1 and reports the error on stderr, after anything it had already printed on stdout:

- A failed API response is a single JSON object, `{ "status": 500, "body": { ... } }`, with the response body parsed when it is JSON.
- Anything else is `error: <message>`, with no stack trace (a failed connection also names the URL).
- A CLI can add advice for an error it recognizes, through `.apijack/error-hint.ts` (default export) or `createCli({ errorHint })`. The function gets the error as thrown and returns a string, which becomes the JSON object's `hint` field or a `hint: ...` line after the message. A hint function that throws is ignored. An `error-hint.ts` that loads without a function as its default export (say, only `export const errorHint = ...`) gets a warning.
- Setting `APIJACK_DEBUG=1` skips all of this and lets the runtime print the uncaught error with its stack trace. An empty value, `0` and `false` leave it off.

The error arrives as `unknown`, so narrow it before reading fields. A failed API response is `{ status, body }` (the `ApiError` type):

```ts
// .apijack/error-hint.ts
import type { ErrorHint } from "@apijack/core";

const errorHint: ErrorHint = (error) =>
  typeof error === "object" && error !== null && "status" in error && error.status === 503
    ? "The API is down for maintenance; try again in a few minutes."
    : undefined;

export default errorHint;
```

`import type` is erased at runtime, so this works on the global `apijack` binary without `@apijack/core` installed in the project. Code that has the package as a dependency, such as a CLI with its own entry point passing `createCli({ errorHint })`, can narrow with `isApiError(error)` instead. A thrown fetch `Response` is reported as JSON too, with `status`, `statusText` and `url` in place of the unreadable body.

`cli.main()` is `run()` plus this reporting, and is what `bin/apijack.ts` calls, so a CLI's own entry point ends with `await cli.main()`. `cli.run()` rejects on failure instead of reporting it, which suits code that handles the error itself, such as a test or a wrapper with its own output; the exported `formatCliError(error, errorHint?)` gives it the same text.

## Code Generation

Run `<cli> generate` against a live API to produce:

- `src/generated/types.ts` -- TypeScript interfaces from OpenAPI component schemas
- `src/generated/client.ts` -- API client class with one method per operationId
- `src/generated/commands.ts` -- Commander subcommands grouped by OpenAPI tags
- `src/generated/command-map.ts` -- Lookup table mapping command paths to metadata (`queryFields` and `bodyFields` give each parameter's type, with arrays as `string[]` and the like, whether it is required, and its `enum` values when it has any)

A query parameter the spec marks `required` becomes a Commander `requiredOption`: the command is rejected before any request when it is missing, including under `--dry-run`, `-o curl` and `-o routine-step`. A query parameter or body property named like one of the CLI's own options (`--quiet`, `--table`, `--dry-run`, ...) loses `--name <value>` to the program, which reads its options anywhere on the command line. `generate` warns about each one, naming the command. When the program's option is a switch, `--name=<value>` still reaches the command; a routine can always set it, since routines call the API directly.

Generated commands print the response as JSON. `-o <format>` changes that, before or after the command: `-o table` prints a table (an array of objects; anything else falls back to JSON with a warning), `-o quiet` prints nothing, `-o curl` and `-o curl-with-creds` print the request as a curl command instead of sending it, and `-o routine-step` prints the command as a routine step. An unknown format fails before the command runs, listing the valid ones. `-o json` is always accepted. `table` and `quiet` are too, unless `createCli({ outputModes })` leaves them out; listing them there also registers `--table` / `--quiet`, and `-o` wins when both are given. The shared `apijack` binary passes no `outputModes`, so it has `-o table` and `-o quiet` but not `--table` / `--quiet`. A project command can declare a short `-o` of its own (e.g. `-o, --out <path>`): when the command being run, or a parent of it, declares one, the command gets `-o` and the program's `-o <format>` is set aside for that run. No `-o` format applies then: `-o curl` is passed to the command, and the requests it makes when it runs are sent. (Requests a project file makes while it loads are still previewed.) `--dry-run` still applies, and `-o` placed before the command is rejected as unknown.

Generated files are committed to git so the CLI works without a live API.

## Routine System

Routines are YAML-based workflow definitions stored in `~/.<cli>/routines/`. They chain CLI commands with variables, conditionals, loops, assertions, and sub-routines.

### Routine YAML Format

```yaml
name: my-routine
description: Example workflow
variables:
  project_name: "default-value"
steps:
  - name: create-resource
    command: resources create
    args:
      --name: "$project_name"
    output: created

  - name: verify-resource
    command: resources get
    args:
      --id: "$created.id"
    assert: "$verify-resource.name == $project_name"

  - name: process-items
    forEach: "$created.items"
    steps:
      - name: handle-item
        command: items process
        args:
          --id: "$item.id"

  - name: conditional-step
    command: resources finalize
    args:
      --id: "$created.id"
    condition: "$created.status == 'ready'"
```

### Key Routine Features

- **Variables**: Define defaults in `variables:`, override at runtime with `--set key=value`
- **Output capture**: `output: alias` stores step result, referenced as `$alias.field`
- **Conditions**: `condition:` expressions skip steps when false
- **forEach loops**: Iterate over arrays from previous step output
- **Assertions**: `assert:` is a condition string checked after the step runs, e.g. `assert: "$verify-resource.name == $project_name"` (refer to the step by its name or its `output:` alias). Same syntax as `condition:`: `==`, `!=`, or a bare `$ref` truthy check, with a literal, `$ref` or `undefined` on the right. A false assert fails the step and stops the routine unless `continueOnError: true`. There is no list form (`- path: ... equals: ...`); `routine validate` rejects it
- **Sub-routines**: `routine:` field runs another routine inline

### Routine Commands

```bash
<cli> routine list              # List available routines
<cli> routine list --tree       # Show full tree structure
<cli> routine run <name>        # Execute a routine
<cli> routine run <name> --set key=value  # Override variables
<cli> --config <env> routine run <name>   # Run against another configured environment
<cli> routine run <name> --dry-run        # Preview without executing
<cli> routine run <name> --json           # Emit RoutineResult as JSON to stdout
<cli> routine run <name> -s / --quiet     # Print only what the routine's commands print (failures still on stderr)
<cli> routine validate <name>   # Validate YAML structure
<cli> routine test <name>       # Run spec (test) file
<cli> routine dir               # Print the routines directory
<cli> routine init              # Install built-in routines
```

## Command Discovery with `-o routine-step`

Put `-o routine-step` before a CLI command to output its YAML step definition instead of executing it. After the command works too, except for a project command that declares its own `-o` (or sits under one that does): that command gets the `-o` and runs. In front, such a command is rejected instead, so prefer that form; the MCP `get_routine_templates` tool uses it. This is the primary way to discover command signatures for building routines. The command's required parameters still have to be given (path parameters as positional arguments, required query parameters and body properties as flags): without them the command is rejected before a template is printed. `describe_command` or `<command> --help` shows which they are.

```bash
<cli> -o routine-step resources create --name test
```

Outputs:

```yaml
- name: create
  command: resources create
  args:
    --name: "test"
    # --description: "" # optional -- Resource description
    # --tags: "" # optional -- Comma-separated tags
```

## Authentication Strategies

apijack supports pluggable authentication:

- **BasicAuthStrategy** -- HTTP Basic auth (username + password)
- **BearerTokenStrategy** -- Bearer token in Authorization header
- **ApiKeyStrategy** -- API key in a custom header
- **Custom** -- Implement the `AuthStrategy` interface for session-based or OAuth flows

## Dry runs in custom commands

`--dry-run`, `-o curl` and `-o curl-with-creds` hold back the requests a custom command makes through `ctx.client` (it gets the captured request back instead of a response), but the command itself still runs. A command that handles this declares it:

```ts
// .apijack/commands/sync.ts
export const supportsDryRun = true;   // or cli.command(name, registrar, { supportsDryRun: true })

const register: CommandRegistrar = (program, ctx) => {
  program.command("sync").action(async () => {
    await (ctx.client as ApiClient).deletePet(7);   // printed as a preview, not sent, under --dry-run
    if (!ctx.dryRun) writeFileSync(...);             // skip side effects of its own
  });
};
```

- With `supportsDryRun`, each request it makes through `ctx.client` is printed as a preview in the requested format, as a generated command's is, and `ctx.dryRun` is `true`.
- Without it, the command runs as before, after a warning on stderr that only its `ctx.client` requests are previewed. Its own side effects happen for real.
- `supportsDryRun` covers every command the file registers, at any depth.
- A command that declares its own `-o` (see Code Generation) takes `-o curl` as its own option: nothing is previewed and `ctx.dryRun` is `false`. `--dry-run` still applies.

## Built-in Commands

| Command | Description |
|---------|-------------|
| `setup` / `login` | Interactive credential configuration |
| `config list` | List configured environments |
| `config switch <name>` | Switch active environment |
| `config clear-session [name] [--all]` | Delete the named, selected or active environment's cached session; `--all` deletes every environment's |
| `--config <name> <command>` | Run one command against another configured environment, without switching (goes before the command) |
| `generate` | Regenerate CLI from the selected (or active) environment's OpenAPI spec |
| `routine list` | List available routines |
| `routine run <name>` | Execute a routine |
| `routine validate <name>` | Validate routine YAML |
| `routine test <name>` | Run a routine's spec/test file |
| `routine dir` | Print the directory routine files are read from |
| `skills install` / `update` / `status` / `uninstall` | Manage the CLI's Claude Code skills (see Claude Code Skills) |
| `plugin` | (deprecated) Register the Claude Code plugin for the MCP server |

### Turning off built-in commands

A CLI can leave out the optional `mcp` and `plugin` commands:

```json
// .apijack/settings.json
{ "disableCommands": ["mcp"] }
```

A project with its own `bin/<cli>.ts` passes `createCli({ disableCommands: ['mcp'], /* ... */ })` instead.

- Turning off `mcp` also turns off `plugin`, which registers the MCP server with Claude Code.
- With `plugin` off (directly or through `mcp`), updates (`upgrade` and the startup update prompt) no longer re-run `plugin install`.
- A turned-off command isn't registered: it's missing from help, and running it is an unknown-command error.
- Only `mcp` and `plugin` can be turned off. Any other value is dropped with a warning.

### Running one command against another environment

A leading `--config <name>` runs a single invocation against any environment in `config.json`, without changing the active one:

```bash
<cli> --config staging admin matters delete 7
<cli> --config staging routine run cleanup --set matterId=2   # every step and sub-routine uses staging
```

- Uses that environment's URL, credentials, auth type, `sessionAuth` / `refreshOn` and its own session file. It wins over `<CLI>_URL` / `_USER` / `_PASS`.
- It goes before the command; `--config=<name>` works too. A `--config` after the command belongs to that command (e.g. a generated flag for an API field named `config`); a command without one rejects it with a hint to move it.
- An unknown name fails with the list of configured environments.
- `<cli> --config <name> mcp` passes the environment on to every CLI call the MCP server makes.
- Programmatic: `runRoutine(name, { config: '<name>' })`, or `createCli({ environment: '<name>', ... })` (a leading `--config` still wins).

## Claude Code Skills

`<cli> skills install` copies the CLI's Claude Code skills into `~/.claude/skills/` (or `$CLAUDE_CONFIG_DIR/skills/`) as personal skills, one directory per skill named `<cli>-<skill>`. `setup` offers to do it. After that, if the CLI's skills change, a one-line notice says to run `<cli> skills update`. It's shown at most once a day, only in an interactive terminal, and never with `--json`, `-o` or `--quiet`, or during `routine run`.

- apijack ships `write-routine` (routine authoring through CLI commands) for every CLI, plus `setup-api` for the bare `apijack` CLI.
- A CLI adds its own skills in `.apijack/skills/<name>/SKILL.md`, or passes `createCli({ skillsDir })` in a project with its own `bin/<cli>.ts`. On the shared binary, project skills need `name` set in `.apijack.json`; without it they're ignored with a warning.
- A CLI skill with a built-in's name replaces it. `"skills": { "builtin": false }` in `.apijack/settings.json` (or `createCli({ builtinSkills: false })`) drops the built-ins.
- `{{cli}}` in a skill's `.md` files becomes the CLI's name when installed.
- On the shared binary, that name is `.apijack.json` `name`, so set it to the command your users actually type. It also prefixes the installed skill directories.
- `install`, `update` and `uninstall` only touch directories this CLI installed, which carry a `.apijack-skill.json` marker. `install --force` overwrites a directory it didn't install.

| Command | Description |
|---------|-------------|
| `skills install [names...] [--force]` | Install or refresh all skills, or only the named ones |
| `skills update` | Refresh changed skills, add ones the CLI started shipping, remove ones it stopped shipping |
| `skills status [--json]` | Each skill's status: `not installed`, `up to date`, `outdated`, `conflict` or `orphaned` |
| `skills uninstall` | Remove every skill this CLI installed |

`plugin` (the old Claude Code plugin, which registers the MCP server) is deprecated. It's left out of the bare command listing, marked `(deprecated)` in `--help`, and `plugin install` no longer copies skills. Before removing the plugin's copies, `plugin install` (which `upgrade` re-runs) installs the skills the new way for anyone who hasn't installed them through `skills install` yet, so nobody loses them.

## MCP Server

Run `<cli> mcp` to start a Model Context Protocol server, exposing all CLI commands as MCP tools for use with AI agents and editors. `list_commands` also lists the project's hand-written commands, subcommands included, marked `[custom]`, even before `generate` has run; `<command> --help` through `run_commands` shows their arguments. It gets them from the CLI's hidden `--custom-commands-json` flag, and gives up after 10 seconds if the CLI doesn't answer.

A CLI can turn it off with `disableCommands` — see "Turning off built-in commands" above.

## AI Agent Integration

apijack CLIs can be driven by any AI agent or automation tool:

- **CLI-first**: All operations are available as CLI commands with JSON output
- **Routine YAML**: Compose multi-step workflows in declarative YAML
- **MCP server**: `<cli> mcp` exposes all commands via the Model Context Protocol
- **Discovery**: Use `-o routine-step` on any command to get its YAML step template
- **Structured output**: Use `-o json` for machine-readable responses
