import { readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import semver from 'semver';

export interface PeerCheckInput {
    declaredRange: string | undefined;
    installedVersion: string;
}

/**
 * Whether `version` is inside `range`, counting an @next prerelease of core
 * (1.19.0-next.0) as inside a plain range like ^1.0.0 (#225): plain semver puts
 * every prerelease outside every such range.
 *
 * Whatever plain semver accepts stays accepted, including ranges written with
 * prereleases (`>=1.19.0-next.2 <1.19.0`). What `includePrerelease` adds on top is
 * limited: the prerelease's release must be inside the range too, so `<1.19.0` (a
 * plugin avoiding 1.19) doesn't take 1.19.0-next.0, and `<2.0.0` doesn't take
 * 2.0.0-next.0.
 */
function satisfiesIncludingPrerelease(version: string, range: string): boolean {
    if (semver.satisfies(version, range)) return true;

    if (!semver.satisfies(version, range, { includePrerelease: true })) return false;

    const parsed = semver.parse(version);

    if (!parsed || parsed.prerelease.length === 0) return true;

    return semver.satisfies(`${parsed.major}.${parsed.minor}.${parsed.patch}`, range, { includePrerelease: true });
}

/**
 * Compare an installed version against a plugin's declared peer range.
 * Returns null if OK (including when the plugin didn't declare a peer),
 * or a human-readable message on mismatch.
 */
export function checkPeerRange(input: PeerCheckInput): string | null {
    if (input.declaredRange == null) return null;

    if (!semver.validRange(input.declaredRange)) {
        return `invalid peer range "${input.declaredRange}"`;
    }

    if (satisfiesIncludingPrerelease(input.installedVersion, input.declaredRange)) return null;

    return `peer range "${input.declaredRange}" does not include installed version ${input.installedVersion}`;
}

export interface PluginPeerInfo {
    declaredRange: string | undefined;
    packagePath: string | null;
}

/**
 * Locate a plugin's package.json on disk (via node_modules walk) and read
 * its @apijack/core peer range. Returns { declaredRange: undefined, packagePath: null }
 * if the package cannot be found. Returns { declaredRange: undefined, packagePath: <found> }
 * if the package exists but has no declared peer range.
 *
 * Accepts either a single search root or an array of roots; the first root
 * whose walk turns up the package wins.
 */
export function loadPluginPeerInfo(
    packageName: string,
    searchFromDir: string | string[],
): PluginPeerInfo {
    const roots = Array.isArray(searchFromDir) ? searchFromDir : [searchFromDir];

    for (const root of roots) {
        const pkgPath = findPluginPackageJson(packageName, root);

        if (!pkgPath) continue;

        try {
            const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
                peerDependencies?: Record<string, string>;
            };
            const range = pkg.peerDependencies?.['@apijack/core'];

            return { declaredRange: range, packagePath: pkgPath };
        } catch (e) {
            console.error(
                `Warning: failed to read peer info from ${pkgPath}: ${(e as Error).message}`,
            );

            return { declaredRange: undefined, packagePath: pkgPath };
        }
    }

    return { declaredRange: undefined, packagePath: null };
}

function findPluginPackageJson(packageName: string, startDir: string): string | null {
    let dir = startDir;

    while (true) {
        const candidate = join(dir, 'node_modules', packageName, 'package.json');

        if (existsSync(candidate)) return candidate;

        const parent = dirname(dir);

        if (parent === dir) return null;

        dir = parent;
    }
}
