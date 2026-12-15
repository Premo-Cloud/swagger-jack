import { describe, test, expect, beforeEach, afterEach, setDefaultTimeout } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';

// Each test runs dozens of git processes: about 4 s apiece on Windows CI,
// too close to bun's 5 s default.
setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, '..');
const shipPath = join(repoRoot, 'scripts', 'ship.sh');

/**
 * #167 — ship.sh's post-release sync must push dev back to origin.
 *
 * Before the fix, sync_branches rebased local dev onto main and stopped, so
 * origin/dev kept pointing at the pre-release commit. The next
 * `git pull origin dev` refused with "divergent branches", and anything
 * branching from origin/dev started from before the release.
 *
 * sync_branches is extracted from ship.sh rather than reimplemented, so these
 * tests exercise the shipped code. Running ship.sh end-to-end is not an option
 * here — it merges PRs and publishes to npm.
 */

const HELPERS = `
set -u
info() { echo "> $1"; }
ok()   { echo "OK $1"; }
fail() { echo "FAIL $1"; }
warn() { echo "WARN $1"; }
eval "$(sed -n '/^sync_branches() {/,/^}/p' "$SHIP_PATH")"
`;

interface RunResult {
    stdout: string;
    originDev: string;
    originMain: string;
    devLog?: string;
    localDev: string;
    localMain: string;
    rebasing: string;
}

describe('#167 ship.sh sync_branches pushes dev to origin', () => {
    let root: string;

    /** origin.git + a clone on `dev`, with `main` one release commit ahead. */
    function setupRepos(): string {
        const work = join(root, 'work');
        const script = join(root, 'setup.sh');

        writeFileSync(script, `
set -eu
cd "${root}"
git init -q --bare origin.git
git clone -q origin.git work
cd work
git config user.email t@t
git config user.name t
echo a > f
git add f
git commit -qm init
git branch -M main
git push -q -u origin main
git checkout -qb dev
git push -q -u origin dev
git checkout -q main
echo b > f
git commit -qam "chore(release): v9.9.9"
git push -q origin main
git checkout -q dev
`);
        spawnSync('bash', [script], { encoding: 'utf-8' });

        return work;
    }

    function runSync(work: string, extra = ''): RunResult {
        const script = join(root, 'run.sh');

        writeFileSync(script, `
export SHIP_PATH="${shipPath}"
cd "${work}"
${extra}
${HELPERS}
# As in ship.sh: a step that trips errexit ends the run before EXIT= prints.
set -euo pipefail
sync_branches
echo "EXIT=$?"
set +e
git fetch -q origin
echo "ORIGIN_DEV=$(git rev-parse origin/dev)"
echo "ORIGIN_MAIN=$(git rev-parse origin/main)"
echo "DEV_LOG=$(git log origin/dev --oneline | tr '\\n' '|')"
echo "LOCAL_DEV=$(git rev-parse dev)"
echo "LOCAL_MAIN=$(git rev-parse main)"
echo "REBASING=$(test -d "$(git rev-parse --git-dir)/rebase-merge" && echo yes || echo no)"
`);
        const r = spawnSync('bash', [script], { encoding: 'utf-8' });
        const out = `${r.stdout}${r.stderr}`;
        const pick = (k: string): string => out.match(new RegExp(`${k}=(.*)`))?.[1]?.trim() ?? '';

        return {
            stdout: out,
            originDev: pick('ORIGIN_DEV'),
            originMain: pick('ORIGIN_MAIN'),
            devLog: pick('DEV_LOG'),
            localDev: pick('LOCAL_DEV'),
            localMain: pick('LOCAL_MAIN'),
            rebasing: pick('REBASING'),
        };
    }

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'apijack-sync-'));
    });

    afterEach(() => {
        // Retried: on Windows a git process that's still exiting holds the directory.
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    });

    test('normal post-release: origin/dev is fast-forwarded to main', () => {
        const work = setupRepos();
        const r = runSync(work);

        expect(r.stdout).toContain('dev synced to origin');
        expect(r.stdout).toContain('EXIT=0');
        expect(r.originDev).toBe(r.originMain);
        expect(r.originDev).not.toBe('');
        // main isn't checked out anywhere, so its ref is brought up too (#239).
        expect(r.stdout).toContain('main synced to origin');
        expect(r.localMain).toBe(r.originMain);
    });

    test('contended dev: push is rejected, never forced, and the ship still succeeds', () => {
        const work = setupRepos();

        // Someone lands work on dev after the release merge, while local dev
        // sits at main's tip: the push cannot fast-forward.
        const intruder = `
git checkout -q dev
echo intruder > g
git add g
git commit -qm "landed during release"
git push -q origin dev
git reset -q --hard origin/main
`;
        const r = runSync(work, intruder);

        expect(r.stdout).toContain('Could not fast-forward origin/dev');
        // A merge, never a rebase, which would drop the release merge (#239).
        expect(r.stdout).toContain('git pull --no-rebase origin dev');
        // Must not fail the ship: the release has already published by now.
        expect(r.stdout).toContain('EXIT=0');
        // The other person's commit must survive — no force-push.
        expect(r.devLog).toContain('landed during release');
        expect(r.originDev).not.toBe(r.originMain);
    });
});

describe('#239 ship.sh sync_branches from a worktree, with main checked out elsewhere', () => {
    let root: string;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'apijack-sync-wt-'));
    });

    afterEach(() => {
        // Retried: on Windows a git process that's still exiting holds the directory.
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    });

    function sh(script: string): string {
        const file = join(root, `step-${Math.random().toString(36).slice(2)}.sh`);
        writeFileSync(file, `set -eu\ncd "${root}"\n${script}`);
        const r = spawnSync('bash', [file], { encoding: 'utf-8' });

        if (r.status !== 0) throw new Error(`setup failed: ${r.stdout}${r.stderr}`);

        return r.stdout.trim();
    }

    /**
     * The v1.19.0 ship: `work` has main checked out at the previous release's
     * merge commit (which dev isn't based on), and `wt` is a worktree on dev.
     * A second clone merges dev into main --no-ff and pushes it: the release.
     */
    function setupRelease(): { wt: string; devTipBefore: string } {
        sh(`
git init -q --bare origin.git
git clone -q origin.git work
cd work
git config user.email t@t && git config user.name t
echo a > base && git add base && git commit -qm init
git branch -M main && git push -q -u origin main
git checkout -qb dev
echo 1 > one && git add one && git commit -qm "feat: previous release"
git push -q -u origin dev
git checkout -q main
git merge -q --no-ff dev -m "Merge previous release"
git push -q origin main
echo hot > base && git commit -qam "fix: hotfix on main"
git push -q origin main
git checkout -q dev
echo 2 > two && git add two && git commit -qm "feat: this release"
echo 3 > base && git commit -qam "fix: base"
# dev takes the hotfix in by merging main, as dev does after a hotfix. A rebase
# onto the stale main replays "fix: base" against the hotfix and conflicts.
git merge -q origin/main -m "Merge main into dev" || { echo 3hot > base; git commit -qam "Merge main into dev"; }
git push -q origin dev
git checkout -q main
git worktree add -q ../wt dev
cd ..
git clone -q origin.git releaser
cd releaser
git config user.email t@t && git config user.name t
git checkout -q main
git merge -q --no-ff origin/dev -m "Merge pull request: this release"
git push -q origin main
`);

        return { wt: join(root, 'wt'), devTipBefore: sh('git -C wt rev-parse dev') };
    }

    function runSync(cwd: string, extra = ''): RunResult & { workMain: string } {
        const script = join(root, 'run.sh');

        writeFileSync(script, `
export SHIP_PATH="${shipPath}"
cd "${cwd}"
${extra}
${HELPERS}
set -euo pipefail
sync_branches
echo "EXIT=$?"
set +e
git fetch -q origin
echo "ORIGIN_DEV=$(git rev-parse origin/dev)"
echo "ORIGIN_MAIN=$(git rev-parse origin/main)"
echo "LOCAL_DEV=$(git rev-parse dev)"
echo "LOCAL_MAIN=$(git rev-parse main)"
echo "REBASING=$(test -d "$(git rev-parse --git-dir)/rebase-merge" && echo yes || echo no)"
echo "WORK_MAIN=$(git -C "${join(root, 'work')}" rev-parse HEAD)"
`);
        const r = spawnSync('bash', [script], { encoding: 'utf-8' });
        const out = `${r.stdout}${r.stderr}`;
        const pick = (k: string): string => out.match(new RegExp(`${k}=(.*)`))?.[1]?.trim() ?? '';

        return {
            stdout: out,
            originDev: pick('ORIGIN_DEV'),
            originMain: pick('ORIGIN_MAIN'),
            localDev: pick('LOCAL_DEV'),
            localMain: pick('LOCAL_MAIN'),
            rebasing: pick('REBASING'),
            workMain: pick('WORK_MAIN'),
        };
    }

    test('dev is fast-forwarded to the release and pushed, never rebased', () => {
        const { wt, devTipBefore } = setupRelease();
        const mainBefore = sh('git -C work rev-parse HEAD');
        const r = runSync(wt);

        expect(r.stdout).toContain('EXIT=0');
        expect(r.rebasing).toBe('no');
        expect(r.localDev).toBe(r.originMain);
        expect(r.originDev).toBe(r.originMain);
        expect(r.stdout).toContain('dev synced to origin');
        // dev's own commits are still there, unchanged: a fast-forward, not a copy.
        expect(sh(`git -C wt merge-base --is-ancestor ${devTipBefore} dev && echo kept`)).toBe('kept');
        // main is checked out in work: left alone, with a pointer to pull there.
        expect(r.workMain).toBe(mainBefore);
        // git prints the path its own way (forward slashes, long names on Windows).
        expect(r.stdout).toMatch(/Local main not updated: it's checked out at .*[\\/]work\. Run 'git pull' there\./);
    });

    test('local dev with commits origin/main lacks: warns, leaves dev as it is, and the ship goes on', () => {
        const { wt } = setupRelease();
        const local = `git config user.email t@t && git config user.name t
echo local > local && git add local && git commit -qm "unpushed local work"`;
        const devBefore = (() => {
            sh(`cd wt && ${local}`);

            return sh('git -C wt rev-parse dev');
        })();
        const r = runSync(wt);

        expect(r.stdout).toContain('EXIT=0');
        expect(r.stdout).toContain("Local dev isn't the release: it has commits origin/main lacks");
        expect(r.rebasing).toBe('no');
        expect(r.localDev).toBe(devBefore);
        expect(r.originDev).not.toBe(r.originMain);
    });

    test('local dev already past the release with commits of its own: nothing is pushed', () => {
        const { wt } = setupRelease();
        // As on the resume path: dev holds the release merge plus an unreviewed commit.
        sh(`cd wt && git config user.email t@t && git config user.name t
git merge -q --ff-only origin/main
echo extra > extra && git add extra && git commit -qm "unreviewed local commit"`);
        const originDevBefore = sh('git -C wt rev-parse origin/dev');
        const r = runSync(wt);

        expect(r.stdout).toContain('EXIT=0');
        expect(r.stdout).toContain("Local dev isn't the release");
        expect(r.originDev).toBe(originDevBefore);
    });

    test('origin/dev already has the release: says so, pushes nothing', () => {
        const { wt } = setupRelease();
        sh('cd releaser && git push -q origin origin/main:refs/heads/dev');
        const r = runSync(wt);

        expect(r.stdout).toContain('EXIT=0');
        expect(r.stdout).toContain('dev already has the release');
        expect(r.localDev).toBe(r.originMain);
        expect(r.originDev).toBe(r.originMain);
    });

    test('local main with commits of its own, not checked out: left alone, with git\'s reason', () => {
        const { wt } = setupRelease();
        // main moves out of work (which takes dev's place there), and gets a local commit.
        sh(`cd work && git config user.email t@t && git config user.name t
echo own > own && git add own && git commit -qm "local-only main commit"
git checkout -q --detach`);
        const mainBefore = sh('git -C work rev-parse main');
        const r = runSync(wt);

        expect(r.stdout).toContain('EXIT=0');
        expect(r.stdout).toMatch(/Local main not updated: .*rejected.*non-fast-forward/);
        expect(r.localMain).toBe(mainBefore);
        // dev is still synced.
        expect(r.originDev).toBe(r.originMain);
    });

    test('a worktree deleted without pruning: says so, with the prune to run', () => {
        const { wt } = setupRelease();
        // main moves to a third worktree, whose directory is then deleted.
        sh('git -C work checkout -q --detach && git -C work worktree add -q ../gone main && rm -rf gone');
        const r = runSync(wt);

        expect(r.stdout).toContain('EXIT=0');
        expect(r.stdout).toMatch(/still registered as checked out at .*gone, which no longer exists/);
        expect(r.stdout).toContain('git worktree prune && git fetch origin main:main');
        // dev is still synced.
        expect(r.originDev).toBe(r.originMain);
    });

    test('an unreachable origin: warns with the manual sync, and the ship goes on', () => {
        const { wt } = setupRelease();
        const r = runSync(wt, 'git remote set-url origin /nonexistent/origin.git');

        expect(r.stdout).toContain('EXIT=0');
        expect(r.stdout).toContain('Could not fetch origin');
        expect(r.stdout).toContain('git fetch origin && git checkout dev && git merge --ff-only origin/main && git push origin dev');
    });

    test('not on dev: warns, and the ship goes on', () => {
        const { wt } = setupRelease();
        const r = runSync(wt, 'git checkout -q --detach');

        expect(r.stdout).toContain('EXIT=0');
        expect(r.stdout).toContain('Not on dev, so dev was not synced');
    });
});
