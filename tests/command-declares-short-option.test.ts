import { describe, expect, test } from 'bun:test';
import { Command } from 'commander';
import { commandDeclaresShortOption } from '../src/cli-builder';

// The program's own options, as createCli registers them, and a project tree:
// `data` (switch -v, value -s, variadic --tags, optional --limit [n]) with an
// owning `export`, `reports` owning -o for `weekly`, and `open` with a boolean -o.
function tree(): Command {
    const program = new Command();
    program.option('-o <format>').option('--dry-run');

    const data = program.command('data')
        .option('-v, --verbose')
        .option('-s, --since <days>')
        .option('--tags <tags...>')
        .option('--limit [n]')
        .option('--no-cache');
    data.command('export').alias('ex').option('-o, --out <path>');
    data.command('show');

    program.command('reports').option('-o, --out <path>').command('weekly');
    program.command('open').option('-o, --open');
    program.command('pets').command('list');

    return program;
}

describe('commandDeclaresShortOption (#233)', () => {
    test.each([
        ['the command itself', ['data', 'export', '-o', 'x']],
        ['an alias of it', ['data', 'ex', '-o', 'x']],
        ['a parent declaring it', ['reports', 'weekly', '-o', 'x']],
        ['a boolean -o', ['open', '-o']],
        ['after a switch', ['data', '-v', 'export']],
        ['after an option with a value', ['data', '--since', '7', 'export']],
        ['after --name=value', ['data', '--since=7', 'export']],
        ['after combined switches and a value: -vs 7', ['data', '-vs', '7', 'export']],
        ['after an attached value: -vs7', ['data', '-vs7', 'export']],
        ['after an optional value', ['data', '--limit', '5', 'export']],
        ['after an optional option with no value', ['data', '--limit', '--verbose', 'export']],
        ['after a negatable option', ['data', '--no-cache', 'export']],
        ['after a variadic option ended by an option', ['data', '--tags', 'a', 'b', '-v', 'export']],
        ['after the program\'s -o', ['-o', 'json', 'data', 'export']],
    ])('true: %s', (_label, tokens) => {
        expect(commandDeclaresShortOption(tree(), tokens, '-o')).toBe(true);
    });

    test.each([
        ['a generated command', ['pets', 'list', '-o', 'curl']],
        ['a sibling that doesn\'t declare it', ['data', 'show', '-o', 'curl']],
        ['the group alone', ['data', '-o', 'curl']],
        ['no command', ['-o', 'curl']],
        // Commander reads `export` as another --tags value and runs `data`.
        ['a variadic option swallowing the next word', ['data', '--tags', 'a', 'export', '-o', 'x']],
        ['an unknown word before the command', ['data', 'nope', 'export']],
        ['after --', ['data', '--', 'export']],
        ['an unknown option is a switch, so its value stops the walk', ['data', '--unknown', 'x', 'export']],
    ])('false: %s', (_label, tokens) => {
        expect(commandDeclaresShortOption(tree(), tokens, '-o')).toBe(false);
    });
});
