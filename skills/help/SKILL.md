---
name: help
description: Use when the request names Cyberine ReleaseGuard, releaseguard or shipsafe but not which `/cyberine-releaseguard:*` command answers it, such as what the plugin can do or which command fits a task. Routes to the one skill that answers it (release, init, check, verify, incident). Does not fire without a shipsafe or releaseguard anchor; a bare publish request goes to /cyberine-releaseguard:release directly.
---

# shipsafe help

Pick the one command that answers the request and say why in one line. Ask one question only when two commands tie. Continue into `release` yourself; `init`, `check`, `verify` and `incident` start only when the user types them, so for those give the user the command to type.

| The user wants to | Command |
|---|---|
| Publish or release an npm package now | `/cyberine-releaseguard:release` |
| Set a repo up so its releases are safe (files allowlist, no source maps, prepack build, CI gate) | `/cyberine-releaseguard:init` |
| Know whether a package, archive or build output (`dist/`) would leak, without publishing or deploying | `/cyberine-releaseguard:check` |
| Prove a finished publish shipped exactly the checked tarball | `/cyberine-releaseguard:verify` |
| Respond to a leak already on npm (scan published versions, rotate, unpublish or deprecate) | `/cyberine-releaseguard:incident` |

`release` covers npm only. For another ecosystem, gate the built file with `shipsafe check` (or a build directory with `check-dir`) before uploading it.

## Facts for questions about the plugin

- **The hook** runs without a command. It watches the shell commands Claude runs and never blocks: when a publish, upload or deploy looks wrong, it asks the user, with the reason and the fix. A clean command goes through the normal permission prompt.
- **What the hook covers**: npm-family publishes (including release tools such as `semantic-release` and `changeset`), Python, Rust, NuGet, RubyGems, Maven, Gradle, Helm, JSR and VS Code uploads, `gh release` and release workflows, macOS notarization, static deploys, bucket and server uploads, and remote builders. It reads inside `npm run <script>`, `make <target>` and shell scripts one nested level deep, but only when the script or target name (or a shell script's argument) contains `release`, `publish`, `deploy` or `ship`. For whether one exact command is covered, read the table under "Limits" in `${CLAUDE_PLUGIN_ROOT}/README.md` instead of answering from this summary.
- **What the hook does not see**: commands the user types with the `!` prefix, scripts whose names carry none of those four words, terminals outside Claude Code, and CI jobs. Run `shipsafe check` in the same line as a hand-typed publish, and gate CI with the CLI.
- **Opt-ins** live in `.claude/shipsafe.json`: `askOnDockerPush`, `askOnTagPush`, `askOnBranchPush` and `shipSteps`. README "Configuration" explains each.
- **What `check` reads**: npm `.tgz`, `.vsix`, Electron `.asar`, browser-extension and macOS app `.zip`, `.nupkg`, `.jar`, `.gem`, wheels and sdists, `.crate`, Helm charts and `docker save` images. It exits 0 on pass, 1 on findings, 2 on a usage or config error. Exceptions live in the packed `package.json` under `"shipsafe"`.
- **The CLI outside Claude Code** installs from a release tag of this repository, the newest channel: `npm install --save-dev github:cyberinecore/cc-release-guard#v0.4.0`. npm 12 refuses git dependencies unless the project's `.npmrc` holds `allow-git=root`. The npm package `@cyberinecore/shipsafe` can be an older version than the tag.

shipsafe does not make JavaScript unreversable. When the user asks for "protection", say so: secret logic belongs on a server.
