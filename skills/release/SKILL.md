---
name: release
description: Use when the user is about to publish or release an npm package, or asks how to ship a package without its source. Builds, packs the real tarball, gates it with shipsafe, and hands the human the exact publish command for their OTP; never publishes.
---

# shipsafe release (npm)

Goal: the file that reaches the registry is exactly the file the gate checked, and that file carries build output only. This prevents accidental source leaks and raises the cost of reversing. It does not make JavaScript unreversable: minified JS, and the JS inside a `bun build --compile` executable, stay readable with effort (`strings` prints the JS of a Bun executable). Say this plainly whenever the user asks for "protection"; logic that must stay secret belongs on a server the user runs.

## Hard lines

- The human types the OTP. Never ask for it in chat, never store, create or pre-stage an automation token, never print or read a token value (paths and key names only).
- Never run the publish yourself. Prepare everything, then give the user the exact command to run with the `!` prefix.
- Publish only a packed `.tgz` that passed the gate, by its path. `npm pack --dry-run` does not run `prepublishOnly` and is not a substitute.
- These are not source protection, so do not offer them as such: `bun build --bytecode` (a startup optimization that Bun documents as not obscuring source), Node SEA code cache or snapshots (not documented to hide source), and obfuscators such as `javascript-obfuscator` (a large runtime cost at strong settings, and largely reversed by deobfuscation tools and LLMs).

## 1. Classify the package

Read `package.json`, the build config and the entry points, then pick one:

- **Library**: imported by other code (`main`/`exports`/`types`). Go to 2a.
- **Executable**: a CLI or server the user runs (`bin`). Go to 2b.
- **Contains logic that must stay secret**: tell the user no client-side packaging hides it and propose moving that part behind an API. Continue with 2a or 2b for the rest.

Also check the license field against the intent (closed source with `"license": "MIT"` lets anyone reuse what ships), and look for unreleased feature names, internal hostnames or customer names in the source; strip them at build time with `--define` dead-code elimination rather than shipping them behind runtime flags.

## 2a. Library build

- Bundle and minify with tsup or esbuild. Source maps off (`sourcemap: false`). If the user wants maps for their own error tracker, emit them with `sourcesContent: false`, keep them out of the tarball, and upload them privately.
- Types: emit bundled `.d.ts` (tsup `dts: true`, or api-extractor / rollup-plugin-dts). Make sure `node_modules` is installed first: a missing install makes `tsc` degrade imported types to `any` while still exiting 0.
- `package.json`: a `files` allowlist of build output only (for example `["dist"]`), never a `.npmignore` blocklist. `main`/`module`/`types`/`exports`/`bin` must all point inside the allowlist.
- Wire the build so packing always packs fresh output: `"prepack": "npm run build"`.

## 2b. Executable build

- One binary per target, no `--sourcemap`: `bun build ./src/cli.ts --compile --minify --target=bun-<os>-<arch> --outfile dist/<name>` for each of `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `windows-x64`.
- Ship each binary as its own package (`<name>-<os>-<arch>` with matching `os` and `cpu` fields) and a small launcher package that lists them all under `optionalDependencies` and execs the one matching `process.platform`/`process.arch`. This is the esbuild and Biome pattern.
- Per-platform binaries run to tens or hundreds of MB, so raise the size threshold only in those packages: `"shipsafe": { "maxFileBytes": 262144000 }`.
- Confirm every dependency, native addons in particular, runs under `bun --compile` before committing to this route.

## 3. Build, pack, gate

Run from the package directory, in this order, and stop at the first failure:

```sh
npm ci
npm run build
npm pack --pack-destination .shipsafe
node "${CLAUDE_PLUGIN_ROOT}/cli/shipsafe.mjs" check .shipsafe/<name>-<version>.tgz
```

Keep `.shipsafe/` in `.gitignore`. The gate prints each finding with its rule and path; the full rule list is the "Rules" table in `${CLAUDE_PLUGIN_ROOT}/README.md`. Fix the build, not the gate. When a finding is genuinely intended, add an exception to `package.json` and show it to the user; every exception needs a reason and ships inside the package:

```json
"shipsafe": { "allow": [{ "rule": "bucket-url", "path": "dist/*.js", "reason": "documented public download bucket" }] }
```

Review the delta before handing over: `node "${CLAUDE_PLUGIN_ROOT}/cli/shipsafe.mjs" diff .shipsafe/<name>-<version>.tgz` compares against the published `latest` and prints `RISK` lines for new install scripts, dependencies, bins, exports, exceptions and size jumps. Walk the user through every `RISK` line; the first release prints `no baseline`.

Then confirm the version is still free (npm never lets a version be republished): `npm view <name>@<version> version` must return E404. A staged version counts as used too: `npm stage list <name>` shows those.

## 4. Hand over the publish

Everything above happens before the user fetches an OTP, because a code lasts about 30 seconds and a failed build burns it. Give the user one line to run themselves, with the absolute tarball path from the gate's PASS line and the absolute path of this plugin's CLI written out (the user's shell has no `CLAUDE_PLUGIN_ROOT`), so the gate re-runs on the same file in the same line:

```sh
! node "${CLAUDE_PLUGIN_ROOT}/cli/shipsafe.mjs" check /abs/path/<name>-<version>.tgz && npm publish /abs/path/<name>-<version>.tgz --access public --otp <code>
```

The line carries its own gate because the plugin's hook does not fire for commands the user types with `!`; it fires only for commands Claude runs.

A user whose 2FA is a passkey or security key has no code to type: give them the same line without `!` and without `--otp`, to run in their own terminal, where npm opens the browser for the 2FA step.

## 5. After publish

When the user says the publish succeeded, prove that the registry holds the checked file: `node "${CLAUDE_PLUGIN_ROOT}/cli/shipsafe.mjs" verify /abs/path/<name>-<version>.tgz` must print MATCH (exit 0). Then smoke-test the checked tarball, which `verify` just proved is byte-identical to the published one, without running its scripts: install `/abs/path/<name>-<version>.tgz` with `--ignore-scripts` into a scratch directory and import it (or run its `bin --version`). `/cyberine-releaseguard:verify` carries the full procedure.

## CI

CI publishes never pass through the hook, so the job runs the gate itself, on the same file it uploads. Add the CLI to the project's `devDependencies` from a release tag (`npm install --save-dev github:cyberinecore/cc-release-guard#v0.4.0`), so the lockfile pins the commit and `npm ci` installs exactly the reviewed code. npm 12 refuses git dependencies by default, so also add `allow-git=root` to the project's `.npmrc`.

Prefer trusted publishing (OIDC) with staged publishing. No long-lived token exists, and the job cannot make a version public by itself: a maintainer approves it with 2FA, so the human still makes the final step.

Facts from npm's documentation, checked 2026-12-26. Re-read https://docs.npmjs.com/trusted-publishers/ and https://docs.npmjs.com/staged-publishing/ before using the template, because they change:

- Trusted publishing needs npm 11.5.1 or later and Node 22.14.0 or later; `npm stage publish` needs npm 11.15.0 or later. Node 24.18.0 is the first Node 24 release that bundles a new enough npm.
- The workflow needs `id-token: write`. Only cloud-hosted runners work: GitHub-hosted, GitLab.com shared, CircleCI cloud. Self-hosted runners are not supported.
- `repository.url` in `package.json` must match the GitHub repository exactly.
- A trusted publisher created now always allows `npm stage publish`. Direct `npm publish` is a separate optional permission: leave it off.
- A new trusted publisher expires unless its first publish succeeds within 2 days.
- npm recommends setting the package's publishing access to "Require two-factor authentication and disallow tokens" once trusted publishing works. Trusted publishers keep working with it.
- Provenance is added automatically for a public package from a public repository on GitHub Actions or GitLab; no flag is needed.
- Granular tokens that bypass 2FA lose direct `npm publish` in January 2027. Do not set up a new pipeline on one.

The user links the package to the repository and workflow file on npmjs.com (package settings, Trusted Publisher) and changes the publishing access. Those steps are theirs; guide them.

```yaml
name: release
on:
  push:
    tags: ['v*']
permissions:
  contents: read
  id-token: write
jobs:
  stage:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: '^24.18.0'
          registry-url: https://registry.npmjs.org
          package-manager-cache: false
      - run: npm ci
      - run: npm pack --pack-destination out
      - run: node_modules/.bin/shipsafe check out/*.tgz
      - run: for f in ./out/*.tgz; do npm stage publish "$f" --access public; done
```

Keep the leading `./` on the path: npm reads `out/<file>.tgz` as a GitHub repository, not as a file.

After the job, the version is staged and not public. Then:

1. The user finds the stage id with `npm stage list <name>` or in the Staged Packages tab on npmjs.com.
2. `npm stage download <stage-id>` saves the staged tarball. Run the gate on it and compare its sha256 with the one the job's gate step printed.
3. The user approves it on npmjs.com or with `! npm stage approve <stage-id> --otp <code>`. Never approve it yourself: approval is the publish.
4. Run `shipsafe verify` on the downloaded tarball. It cannot pass before the approval, so it is not in the job.

If the user wants the job to publish directly, they allow `npm publish` for the trusted publisher, the job uses `npm publish "$f" --access public` in place of `npm stage publish`, and it ends with `for f in out/*.tgz; do node_modules/.bin/shipsafe verify "$f"; done`.

What is not confirmed: npm's staged publishing page describes staging from the package directory and names no tarball path. `npm stage publish ./out/<file>.tgz --dry-run` accepted one on npm 11.21.3 and 12.2.3, but no real staged or trusted publish of a prebuilt tarball was tested, and npm does not say that the published file is byte-identical to the staged one. Make the first run a throwaway prerelease (add `--tag next`), and let step 4 prove the bytes. npm also does not say whether a staged version that nobody has approved counts as the first publish for the 2-day limit. Staging a package that does not exist yet makes npm publish a public `0.0.0-stage` placeholder.
