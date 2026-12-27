# Privacy policy

shipsafe is a Claude Code plugin and a CLI that run only on your computer. This policy covers the plugin and the CLI as published from https://github.com/cyberinecore/cc-release-guard, and the npm package `@cyberinecore/shipsafe`.

## What it collects

Nothing. shipsafe has no telemetry and sends no data to its author, to Anthropic, or to anyone else.

## Network use

- The PreToolUse hook, `check` and `check-dir` make no network requests. The `git` commands the hook runs for `askOnBranchPush` and `gh workflow run` only read the local repository; the push itself is the command you or Claude run.
- `verify`, `diff` (against a registry version) and `audit` contact only the registry the command targets (the npm registry or the one set by `publishConfig.registry`/`--registry`, PyPI, or the crates.io index). They send a package name and version and download public metadata and tarballs. They run only when you or a skill you started invoke them.

## What it reads locally

To judge a publish or deploy, shipsafe reads, on your machine only: the Bash or PowerShell command Claude Code hands to the hook, the archive or build directory that command names, the packed `package.json`, `pyproject.toml` or `Cargo.toml`, the nearest on-disk `package.json` or `pyproject.toml` that configures an artifact, deploy config files that name an output directory (`wrangler.toml`/`wrangler.json`/`wrangler.jsonc`, `netlify.toml`, `firebase.json`, `.vercel/output`), the nearest `.claude/shipsafe.json`, the `package.json` scripts, Makefile recipes and release-named shell scripts a command runs, and the CI files that decide whether a push releases (`.github/workflows/`, `bitbucket-pipelines.yml`). With the `askOnBranchPush` opt-in on, a `git push` to a deploy branch also reads, through local `git` commands, the files added or changed by the commits that push sends. It never reads your conversation, Claude's memory, environment variables, registry tokens or OTPs.

## What it stores locally, and for how long

When the hook asks, it writes one empty marker file (`shipsafe-hook-<tool_use_id>`) in the OS temp directory, so that a second copy of the hook does not ask twice. Markers older than a day are removed on the next run. Nothing else is stored.

## Children

shipsafe is a developer tool and is not directed at children under 18.

## Contact

Questions or concerns: open an issue at https://github.com/cyberinecore/cc-release-guard/issues or email xinchao@nghia-pham.com. Security reports: see `SECURITY.md`.

## Changes

Changes to this policy are published in this file in the repository, with the history kept by git.
