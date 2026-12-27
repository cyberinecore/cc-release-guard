# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this repo is

`shipsafe`: a Claude Code plugin plus a standalone CLI that stop npm packages from shipping source by accident (source maps, `sourcesContent`, TypeScript sources, `src/`/test paths, credential files, oversized files, storage-bucket URLs). It prevents accidental leaks; it does not make JS unreversable, and docs must never claim otherwise. It started with npm and now also gates wheels, sdists, crates, `.vsix`, `.asar`, `.nupkg`, `.jar`, `.gem`, Helm charts, container images and static deploys.

## Commands

- All tests: `npm test` (runs `node --test tests/*.test.mjs`; `node --test tests/` fails because Node treats the dir as a module).
- One test: `node --test --test-name-pattern "inline and remote" tests/gate.test.mjs`
- Gate a tarball: `node cli/shipsafe.mjs check <file.tgz>... [--json]` (exit 0 all pass, 1 any findings, 2 any usage/config error; `--json` gives an array for several files).
- Dogfood the CLI package: `cd cli && npm pack --pack-destination /tmp && node shipsafe.mjs check /tmp/cyberinecore-shipsafe-<version>.tgz` must PASS.
- Validate the plugin: `claude plugin validate . --strict` and `claude plugin validate .claude-plugin/plugin.json --strict` (neither parses skill frontmatter). This file sits in `.claude/` because a root `CLAUDE.md` makes the strict plugin validation fail.
- Live hook check: `echo "<prompt>" | claude -p --model haiku --plugin-dir . --allowedTools "Bash(npm publish *)"` from a temp dir holding a `"private": true` package and `--registry http://127.0.0.1:9`, so a hook failure still cannot publish. Pass the prompt on stdin: a positional prompt after `--allowedTools` is read as a tool value (before 2.1.333 it was swallowed silently; on 2.1.333 Claude Code refuses to start, measured 2026-12-01), and several tools go in one comma-separated value.

No build step and no dependencies: the CLI is one plain ESM file for Node 18+.

## Architecture

The repo root is simultaneously the plugin root and a single-plugin marketplace (`.claude-plugin/marketplace.json` with `source: "./"`). The CLI ships from git tags and from npm as `@cyberinecore/shipsafe` (0.2.0 published 2026-10-28 by the owner with an OTP; the publish is always the owner's step): the root `package.json` is `private` and carries `bin` + `files: ["cli/shipsafe.mjs"]`, so `npm install github:cyberinecore/cc-release-guard#vX.Y.Z` installs only the CLI. `cli/package.json` is kept for the dogfood check.

`cli/shipsafe.mjs` is the single source of truth for both consumers:

- `check` mode is what CI and humans run.
- `hook` mode is what `hooks/hooks.json` runs (exec form: `node ${CLAUDE_PLUGIN_ROOT}/cli/shipsafe.mjs hook`). It reads the PreToolUse JSON on stdin, finds publish invocations in the `Bash` or `PowerShell` command, and re-runs the same `checkTarball()` on the named `.tgz`. It only ever emits `ask` or nothing: it never blocks (user decision 2026-09-27: the plugin suggests, the user decides) and never returns `allow`, so normal permission prompts still apply to a clean publish.

Key design decisions (do not reverse without the user):

- PyPI and crates.io (user answers 2026-09-27 after a Codex/Command Code/Muse round): wheels read config from the nearest on-disk `pyproject.toml` whose `[project].name` matches the wheel, never from a flag; `cargo publish` always asks, because the checked `.crate` and the uploaded one are separate packaging runs; `.pdb`/`.dSYM` are `native-debug-info` findings, unstripped native extensions only warn.

- Opt-ins live in `.claude/shipsafe.json`: `askOnDockerPush` and, since 0.2.0, `askOnTagPush` (git tag pushes that a `.github/workflows` file runs `on: push: tags` for) and `askOnBranchPush` (`true` or branch globs; a push to a deploy branch scans every commit it sends for `sensitive-file`/`secret-token`, history included, and asks only on a finding; `gh pr merge` asks once because its base and commits are remote). `shipSteps` (since this change; an array of wrapper commands such as `just ship` or `./scripts/go.sh` that always ask; read with `localOptIn`, matched in `scanSegment` before the SHELLS and script branches; shape errors ask only beside an already-detected command, invalid JSON stays silent for this key). `docker save | ssh ... docker load` asks under `askOnDockerPush` (detected on the `ssh` segment). Booleans default off. The branch scan runs local `git` read commands (`rev-list --not --remotes`, `diff-tree`, `cat-file --batch`) and never touches the network.
- Secret patterns are added only with a vendor-documented shape (2026-10-12): GitLab `glpat-`, SendGrid `SG.` and Azure `AccountKey=` are in; Hugging Face `hf_` and Google `GOCSPX-` were left out because neither vendor documents the length.
- Helm and docker (user answers 2026-09-27): Helm charts carry no config and get strict defaults; `values*.yaml` secrets are `secret-token` findings that never print the value. The docker push ask is opt-in, default off, via `askOnDockerPush` in the nearest `.claude/shipsafe.json` at or above the cwd, not a `package.json` key, because image repos are often not JS and packed config must describe only the artifact; when the pushed image is local, the ask runs `docker save` into a temp file (1 GiB and 120 s caps, `SHIPSAFE_DOCKER_BIN` overrides the binary for tests only, `tests/fake-docker.mjs` is the hermetic stand-in) and reports findings or "scan passed", falling back to the recipe plus a skip reason.

- Naming: the plugin and marketplace are `cyberine-releaseguard` (display name Cyberine ReleaseGuard, skills `/cyberine-releaseguard:<verb>`) since 2026-09-28 (user pick over `cyberine-shipsafe`, to keep ShipSafe out of the directory listing), because `shipsafe` collides with other security tools and another Claude plugin (KirtanUgreja/shipsafe) and would be held or blocked at directory submission; the CLI keeps the name `shipsafe`; the npm package is `@cyberinecore/shipsafe` (bin `shipsafe`). Every executable reference (npm scope, GitHub repo, marketplace, Action) uses the one handle `cyberinecore`, because the GitHub name `cyberine` belongs to someone else and a `@cyberine` npm scope would invite users to guess `github.com/cyberine/...`. Docs always spell out full install commands.
- No receipts/hash cache: the hook re-scans the exact tarball at publish time, so nothing can be forged or go stale.
- `check-dir` (static-site output) reads config from the nearest `package.json` at or above the directory, not from a file inside it, so nothing extra deploys to the CDN. It applies only the leak rules in `DIR_RULES`.
- Config lives in the PACKED `package.json` under `shipsafe` (`maxFileBytes`, `allow[]` with mandatory `reason`), so CI and the hook judge the same artifact identically. There are deliberately no CLI flags that change rules.
- `yarn npm publish` always triggers an ask (it cannot publish a prebuilt tarball); `--dry-run` publishes pass; a publish with no `.tgz` argument triggers an ask.
- Content rules are written so the gate's own source does not trip them (`sourcesContent` must be followed by `:`; inline maps need `data:<letter>`). Keep that property when adding rules, or the dogfood check fails.
- `hooks/hooks.json` holds one unfiltered entry with the matcher `Bash|PowerShell` (owner decision 2026-12-27, replacing about 80 `if` filters): Claude Code runs every filtered entry on a command with `$()` or a loop (about 770 ms against about 50 ms), and a filter that does not match hides a publish. Do not add `if` filters back. So exact detection happens in `findPublishes()` (recursive POSIX tokenizer `parseShell()`, `tokenizePwsh()` for PowerShell, `cd` tracking scoped to subshells, heredocs and stdin-fed shells, wrapper/env stripping, value-taking option skipping, recursion into shell `-c` wrappers (`sh`, `bash`, `zsh`), `eval`, package runners (the npm, pnpm and Bun runners, corepack, and each package manager's `exec`, `dlx` and `x` subcommands), and `xargs`/`find -exec`, whose tarball is unknowable and so always asked about, plus `npm run <script>` bodies from the nearest `package.json` and `make <target>` recipes with their prerequisites, one nested level, with the ask prefixed `via ...`). `tests/coverage-probe.test.mjs` is the SEEN/MISS table for ~180 real commands; add a row there before adding a command family, and a MISS row for any ordinary command that looks like it, because the hook now sees every command. `runHook()` claims the `tool_use_id` with an exclusive temp file just before it asks, so a second copy from a user's own hook entry stays silent. Matching is best-effort; a publish hidden in a shell script whose name carries none of release|publish|deploy|ship, or deeper than one nested `npm run`, is out of reach by design.

Archive parsing is hand-written to stay zero-dependency: tar (gzip via `node:zlib`, ustar + pax + GNU longname; entries rooted by stripping the first path segment, `package/`) and zip (central directory, stored + deflate via `inflateRawSync`; `.vsix` rooted at `extension/`). `openTarball()` returns a `kind` (`npm`, `vsix`, `webext`, `macapp`, `generic`) and `KIND_RULES` limits which rules apply to each. The zip reader is meant to be reused for PyPI wheels.

## Plugin constraints

- No top-level `bin/`: claude.ai and Cowork refuse a plugin that has one. The CLI lives in `cli/`.
- `plugin.json` pins `version`; bump it on every release, together with the root `package.json`, `cli/package.json` and `VERSION` in `cli/shipsafe.mjs`. Tag the release commit as `vX.Y.Z` (the tag the install lines in README and the skills name) and move the major tag (`v0`) there with `git tag -f -a` and `git push -f origin v0`: the README tells Action users to pin `@v0`, so each tag must run the CLI of that version.
- Skills are `release` (model-invocable; auto-triggers on publish intent), `init`, `check`, `verify`, `incident` (slash-only) and `help` (router, fires only with a shipsafe or releaseguard anchor), following the Cyberine ecosystem convention of `/<plugin>:<verb>`. The `release` skill stops before the publish command: the human runs it and types the OTP. Never add token storage or reading of token values.
- Tests build real fixtures with `npm pack` in a temp dir; keep them that way rather than hand-crafting tar bytes.
