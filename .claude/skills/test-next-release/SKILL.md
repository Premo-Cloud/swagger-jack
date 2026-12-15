---
name: test-next-release
description: Use after next-deployer publishes @apijack/core@next, before shipping a stable release — installs the @next build globally and smoke-tests it against the petstore example (session + CSRF auth, CRUD, routines, the faker plugin, readable errors, large piped output), isolated from the real ~/.apijack
---

# Test @next Release

Smoke test for the `@apijack/core@next` build against the [petstore example](https://github.com/normalled/apijack-petstore-example), run in a throwaway project under `/tmp/apijack-next-smoke`. Everything but the global install stays in that directory.

**Prerequisites:** bun, npm, git, curl, lsof, jq; network access to GitHub and npm; port 3459 free.

Run `apijack` only through `scripts/apijack.sh`: it runs inside the throwaway project with a throwaway HOME. Paths below are from the repo root. Each check states what passes; record pass/fail for each. If anything in section 1 fails, report it and go to section 8. Otherwise run every check, even after a failure.

## 1. Install and set up

```bash
.claude/skills/test-next-release/scripts/install-next.sh            # optional arg: an exact version; fails unless apijack --version matches
.claude/skills/test-next-release/scripts/setup-petstore.sh
.claude/skills/test-next-release/scripts/configure-project.sh
.claude/skills/test-next-release/scripts/apijack.sh generate
```

Pass: the installed version is reported, petstore is ready, and generate prints `Generated files written to …`.

## 2. Reads (session cookie)

```bash
.claude/skills/test-next-release/scripts/apijack.sh pets list
.claude/skills/test-next-release/scripts/apijack.sh pets get 1
.claude/skills/test-next-release/scripts/apijack.sh pets list --species cat
.claude/skills/test-next-release/scripts/apijack.sh owners list
.claude/skills/test-next-release/scripts/apijack.sh owners get 1
```

Pass: each prints JSON. `pets list` has 5 pets, and `owners get 1` has a `pets` array.

## 3. Writes (session cookie + XSRF header)

```bash
.claude/skills/test-next-release/scripts/apijack.sh pets create-pet --name SmokeTest --species bird --age 2     # note the new pet's id
.claude/skills/test-next-release/scripts/apijack.sh pets update <id> --name SmokeTestUpdated
.claude/skills/test-next-release/scripts/apijack.sh pets delete <id>
```

Pass: create prints the new pet, update prints the new name, delete prints the deleted pet.

## 4. Auth headers in a curl preview

```bash
.claude/skills/test-next-release/scripts/apijack.sh pets create-pet --name CurlTest --species fish --age 1 -o curl-with-creds
```

Pass: prints a curl command (without sending it) that has `Cookie: SESSION=…; XSRF-TOKEN=…` and `X-XSRF-TOKEN: …`.

## 5. Routine

```bash
.claude/skills/test-next-release/scripts/apijack.sh routine run smoke-test --json | jq -e '.status == "ok" and .stepsRun == 3 and .stepsFailed == 0'
```

Pass: prints `true`.

## 6. Plugins

```bash
.claude/skills/test-next-release/scripts/apijack.sh plugins list
.claude/skills/test-next-release/scripts/apijack.sh plugins check
.claude/skills/test-next-release/scripts/apijack.sh routine run plugin-test --json | jq -e '.status == "ok" and (.steps[0].output.name | test("^[A-Za-z]+$"))'
```

Pass:
- `plugins list` shows `faker`, and `plugins check` prints `All plugins OK`.
- The routine prints `true`: the pet's name is a generated first name, not the literal `$_faker(...)`.

An `@next` core must also accept a plugin whose peer range is `^1.0.0` (#225). If it doesn't, every command fails at startup with a plugin peer-version error.

## 7. What's new in 1.19.0

```bash
.claude/skills/test-next-release/scripts/check-1.19.sh
```

Pass: four `PASS` lines.
- **Readable error:** `pets get 999` exits 1, with a JSON error on stderr.
- **Large piped output:** more than 64 KB reaches a slow pipe reader whole.
- **`skills status`:** lists the built-in skills.
- **`--config nope`:** is rejected.

## 8. Report and clean up

Report the installed version and pass/fail for each section, with the output of any failure. Then, whatever the outcome:

```bash
.claude/skills/test-next-release/scripts/teardown-petstore.sh
```

It stops the petstore server and removes `/tmp/apijack-next-smoke`. The global install stays. `install-next.sh` printed the previously installed version, which `bun add -g @apijack/core@<version>` restores.
