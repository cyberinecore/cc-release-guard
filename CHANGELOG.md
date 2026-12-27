# Changelog

All notable changes to shipsafe. Versions follow `version` in `.claude-plugin/plugin.json`, which always equals `cli/package.json` and `VERSION` in `cli/shipsafe.mjs`.

## [0.4.1] - 2026-12-27

- The hook is one entry that runs for every Bash and PowerShell command, in place of about 80 `if` filters. A command with `$()` or a loop used to start all of them and took about 770 ms; now every command costs about 50 ms.
- Commands the filters missed are checked: uploads with `rsync` and `scp` (never matched, in any earlier version), `bash < publish.sh`, `npm run` scripts and `make` targets with any name, and every command listed in `shipSteps`. A project-level hook for `shipSteps` is no longer needed.
- The hook writes its marker file only when it asks.
- The PowerShell and Monitor paths were measured on Claude Code 2.1.358 (PowerShell 7 on Linux).

## [0.4.0] - 2026-12-26

- The hook covers the `PowerShell` tool, `pwsh` and `.ps1` scripts, with the same filters as `Bash`. The filters follow Claude Code's documentation and were not measured in a live Windows session.
- The hook reads shell structure instead of splitting on separators: publishes inside `if`, loops, `{ }`, `$( )`, heredocs, stdin-fed shells, `source`, `tmux`, `parallel` and inline `node -e` or `python -c` code are seen, a `cd` inside `( )` no longer leaks out, and text in heredocs, comments and redirections no longer causes a false ask.
- New asks: npm's short forms (`npm pub`), `npm stage approve`, registry publishes over `ssh` or inside `docker run|exec`, and merges through `gh api` when `askOnBranchPush` is on.
- `npm publish dir/file.tgz` without a leading `./` asks, because npm reads that path as a GitHub repository. Hints and skills now print the `./` form.
- `make <target>` follows prerequisites one level, and `gh workflow run` also judges the workflow on the remote's default branch, read from the local git refs.
- A zip entry whose local header name differs from the central directory is an `archive-integrity` finding.
- A failure while reading one command no longer discards the findings of the others, and a command with a publish or deploy word that cannot be read asks.
- Hook entries set `onFailure: "continue"`, so a timeout in Code Mode does not refuse the command. Two filters that spanned a pipe could never match and were replaced.
- The manifest declares `network.hosts`. CI validates the plugin with Claude Code 2.1.358 and uses the current major versions of its actions.
- Skills: the CI template uses trusted publishing with `npm stage publish` and a human approval, and covers npm 12's refusal of git dependencies and passkey 2FA.

## [0.3.1] - 2026-12-02

- Fixes from a logic review of the 0.3.0 gates: `gh release` asset labels containing `/` and unresolved brace or bracket globs now ask; `gh workflow run` handles `--json`, `-R` before `run`, `--ref`, and picks a workflow by file name or by its top-level `name:` correctly, without asking for dry runs or echoed commands; `notarytool submit` reads packed short options and ignores `xcrun --find`; an app zip wins over a VSIX marker, AppleDouble files are dropped only when they really are AppleDouble, and symlink chains that leave the bundle are reported; `shipSteps` entries hold one command each and a path entry does not match a command found on `PATH`; `env -C`, `npm --prefix`, `make -C<dir>` and inline make recipes use the right directory; `ssh ... docker load` is detected per remote command; the image scan is skipped with a reason for `--context`/`--host` and `--all-tags` pushes, unreadable temp dirs, oversized saves and zstd layers.

## [0.3.0] - 2026-12-01

- `gh release create|upload` asks for installers and disk images (`.dmg`, `.pkg`, `.exe`, `.msi`, `.deb`, `.rpm`, `.AppImage`, `.apk`, `.ipa`, ...) instead of passing them unscanned, because shipsafe cannot open them.
- `gh workflow run <file|name>` asks when the local workflow it starts has a publish step (`npm publish`, `docker push`, `twine upload`, `gh release create`, ...) or is named for a release, publish, deploy or ship; with `-R` only the name is judged.
- `xcrun notarytool submit` (and bare `notarytool submit`) gates the `.zip` it uploads as a new `macapp` kind: the `X.app/` root is stripped, AppleDouble entries are ignored, nested `app.asar` is expanded, `.dSYM` is a `native-debug-info` finding, and relative symlinks that stay inside the bundle pass. `.dmg` and `.pkg` submissions ask.
- `shipSteps` in `.claude/shipsafe.json` lists project wrapper commands that always ask; a listed step whose text matches no hook filter needs a project-level hook entry (README shows one).
- `docker|podman load` over `ssh` asks like a push when `askOnDockerPush` is on; `docker save -o` stays silent.
- With `askOnDockerPush` on, `docker|podman push <image>` of a local image runs `docker save` and scans every layer first (up to 1 GiB), so the ask names leaked files such as `.env` or `.local/`; a skipped scan says why.
- `.local/` inside a container image is a `sensitive-file` finding, except tool directories (`.local/bin`, `lib`, `share`, `state`, `cache`).
- CI validates the plugin with Claude Code 2.1.333.

## [0.2.0] - 2026-10-12

- The hook looks inside script wrappers: `npm|pnpm|yarn|bun run <script>` (with `pre`/`post` scripts and the `prepublishOnly`...`postpublish` chain of a working-tree publish) and `make <target>` (with `-C`, `-f`, `$(VAR)` and one `$(MAKE)` level); the ask is prefixed `via npm run <script>` or `via make <target>`. One nested level is followed. The new `if` filters match only scripts and targets named with `release`, `publish`, `deploy` or `ship`, so `npm run build` never spawns the hook.
- Bucket and server uploads gate their local source directory like `check-dir`: `aws s3 sync|cp`, `gsutil rsync|cp`, `gcloud storage rsync|cp`, `az storage blob upload-batch|sync`, `azcopy copy|sync`, `rclone sync|copy`, `rsync` and `scp -r` to a remote. Downloads, bucket-to-bucket copies, single files and local destinations pass.
- New asks for publishes without a checkable artifact: `jsr publish` and `deno publish` (working directory, leak rules only, `.gitignore` and `publish.exclude` honored), `vsce publish` and `ovsx publish` (gated when `--packagePath` names a `.vsix`), `vercel` without `--prebuilt`, `fly deploy`, `railway up`, `gcloud run deploy --source`, `gcloud app|functions deploy`, `sam deploy`, `cdk deploy`, `serverless|sls deploy`, `goreleaser release`, `mvn deploy`, `gradle publish*`.
- Opt-in `askOnTagPush` in `.claude/shipsafe.json`: asks before `git push --tags`, `--follow-tags`, and a pushed tag that a `.github/workflows` file runs `on: push: tags` for.
- Opt-in `askOnBranchPush` in `.claude/shipsafe.json` (`true` or a list of branch globs): a `git push` that lands on a deploy branch scans every commit it sends for `sensitive-file` and `secret-token` findings, history included, and asks when one is found. Deploy branches come from the list, `on: push: branches` in `.github/workflows/` and `pipelines: branches:` in `bitbucket-pipelines.yml`. `gh pr merge` asks once while the opt-in is on, since its base and commits are not visible locally.
- Shell scripts named with `release`, `publish`, `deploy` or `ship`, or run with one of those verbs (`cf.sh deploy`), are read and scanned like an `npm run` body when run through `bash`, `sh`, `zsh` or by path.
- `sensitive-file` also matches `.dev.vars*`, `*.tfstate`, `*.tfstate.backup`, `*.tfvars`, `kubeconfig`, `.kube/config`, `.docker/config.json`, `.ssh/`, `.mcp.json` and `.claude/settings.local.json`. New rule `data-file` for `*.sqlite`, `*.sqlite3`, `*.db`, `*.dump` and `.sql` files that hold rows, so fixtures can be allowed with a reason.
- `secret-token` also matches GitLab `glpat-` tokens, SendGrid `SG.` keys and Azure storage `AccountKey=` values, formats confirmed against the vendors' documentation; placeholders and `EXAMPLE` suffixes are skipped as before. Hugging Face `hf_` and Google `GOCSPX-` were not added: neither vendor documents the token length.
- The CLI is distributed from this repository's release tags (`npm install --save-dev github:cyberinecore/cc-release-guard#v0.2.0`, or the Action), as well as from npm as `@cyberinecore/shipsafe`: the root `package.json` gains `bin`, `files` and `version`.
- `tests/coverage-probe.test.mjs`: 180 real publish, deploy and must-stay-silent commands, each also checked against the `if` filters in `hooks/hooks.json`.

## [0.1.0] - 2026-09-28

- `shipsafe check` gates npm tarballs, `.vsix`, browser-extension zips, Electron `.asar`, wheels, sdists, crates, `.nupkg`, `.jar`, `.gem`, Helm charts and container image archives; `check-dir` gates static-site output. Output as text, JSON, SARIF 2.1.0 or markdown.
- `shipsafe diff` and `shipsafe audit` compare against and scan published registry versions.
- PreToolUse hook that asks before an unchecked or failing publish, upload or deploy (npm, pnpm, yarn, bun, semantic-release, release-it, np, twine, uv, cargo, helm, wrangler, vercel, netlify, firebase, and opt-in docker push); it never blocks and never auto-allows.
- Skills `/cyberine-releaseguard:release`, `/cyberine-releaseguard:init`, `/cyberine-releaseguard:check`, `/cyberine-releaseguard:verify`, `/cyberine-releaseguard:incident` and `/cyberine-releaseguard:help`.
- GitHub Action (`action.yml`) that packs and gates in CI.
- The Claude Code plugin and marketplace are named `cyberine-releaseguard` (display name Cyberine ReleaseGuard), so skills live under `/cyberine-releaseguard:*`; the npm package `@cyberinecore/shipsafe` and the `shipsafe` command keep their names.
