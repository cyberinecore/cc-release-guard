// Coverage probe: one row per real publish or deploy command. SEEN means the hook answers `ask`,
// MISS means it stays silent. Every SEEN row must also match at least one `if` filter in
// hooks/hooks.json, or Claude Code never spawns the hook for it in the first place.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeDocker } from './fake-docker.mjs';

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '../cli/shipsafe.mjs');
const HOOKS = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../hooks/hooks.json'), 'utf8'));
const FILTERS = HOOKS.hooks.PreToolUse.flatMap((e) => e.hooks.map((h) => h.if));
const root = mkdtempSync(join(tmpdir(), 'shipsafe-probe-'));
const fake = fakeDocker(join(root, 'fake-docker'));
process.env.SHIPSAFE_DOCKER_BIN = fake.bin;
fake.addImage('probe/leaky:1', { files: { 'app/index.js': 'a()\n', 'app/.env': 'X=1\n', 'srv/.local/notes/creds.txt': 'pw\n' } });
fake.addImage('probe/clean:1', { files: { 'app/index.js': 'a()\n' } });

function write(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

function hook(command, cwd, tool = 'Bash') {
  const r = spawnSync('node', [CLI, 'hook'], {
    input: JSON.stringify({ tool_name: tool, tool_input: { command }, cwd, hook_event_name: 'PreToolUse' }),
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
}

// Claude Code's tool(<glob>) filter: the pattern is tried on each subcommand (hooks docs, 2026-12-26), so a filter that spans a pipe never matches. Quoted text stays in one subcommand. Measured on 2.1.358 (2026-12-27): `< file` is dropped before matching, and a trailing `:*` is the old prefix syntax, with the rest of the pattern taken literally.
function subcommands(command) {
  const parts = [''];
  for (const [piece] of command.matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'|&&|\|\||[;|\n]|[^"';|&\n]+|./gs)) {
    if (/^(?:&&|\|\||[;|\n])$/.test(piece)) parts.push('');
    else parts[parts.length - 1] += /^["']/.test(piece) ? piece : piece.replace(/\s*<(?![<(])\s*[^\s<>]+/g, '');
  }
  return parts.map((p) => p.trim().replace(/^(?:[A-Za-z_]\w*=\S*\s+)+/, '')).filter(Boolean);
}

function filterMatches(command, tool = 'Bash') {
  return FILTERS.some((f) => {
    const glob = new RegExp(`^${tool}\\((.*)\\)$`, 's').exec(f)?.[1];
    if (glob === undefined) return false;
    if (glob.endsWith(':*')) return subcommands(command).some((part) => part === glob.slice(0, -2) || part.startsWith(`${glob.slice(0, -2)} `));
    const re = new RegExp(`^${glob.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, tool === 'PowerShell' ? 'si' : 's');
    return subcommands(command).some((part) => re.test(part));
  });
}

// A JS project whose scripts and Makefile hide publishes, with a leaky build output.
const proj = write(join(root, 'proj'), {
  'package.json': JSON.stringify({
    name: 'probe', version: '1.0.0', private: true,
    scripts: {
      build: 'tsc -p .', test: 'node --test', lint: 'eslint .',
      release: 'npm publish', ship: 'npm run release', deploy: 'npm run build && wrangler pages deploy dist --project-name probe',
      'publish:all': 'lerna publish from-package', prepublishOnly: 'npm run build', postpublish: 'git push --tags',
      'deploy:s3': 'aws s3 sync dist s3://probe-bucket/site',
    },
  }),
  Makefile: [
    'DIST = dist',
    'BUCKET = s3://probe-bucket',
    '',
    'build:',
    '\tnpm run build',
    '',
    'test:',
    '\tnpm test',
    '',
    'publish: build',
    '\t@npm publish',
    '',
    'deploy: build',
    '\taws s3 sync $(DIST) $(BUCKET)/site --delete',
    '',
    'release:',
    '\t$(MAKE) publish',
    '',
    '.PHONY: build test publish deploy release',
    '',
  ].join('\n'),
  'dist/app.js': 'a();\n//# sourceMappingURL=app.js.map\n',
  'dist/app.js.map': '{"version":3}',
  'clean/index.html': '<html></html>\n',
  'src/app.ts': 'export const a = 1;\n',
  '.github/workflows/release.yml': "name: release\non:\n  push:\n    tags:\n      - 'v*'\njobs:\n  publish:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm publish\n",
  '.git/HEAD': 'ref: refs/heads/main\n',
  '.git/refs/tags/v1.2.3': '0000000000000000000000000000000000000000\n',
  '.claude/shipsafe.json': JSON.stringify({ askOnTagPush: true }),
});
// The same tree without the opt-in and without a tag-triggered workflow.
const plain = write(join(root, 'plain'), {
  'package.json': JSON.stringify({ name: 'plain', version: '1.0.0', scripts: { build: 'tsc', release: 'npm publish' } }),
  '.git/HEAD': 'ref: refs/heads/main\n',
  '.git/refs/tags/v1.2.3': '0000000000000000000000000000000000000000\n',
  'dist/index.html': '<html></html>\n',
  '.vercel/output/static/index.html': '<html></html>\n',
});
// JSR packages: one leaks a map next to its TypeScript source, the other only has gitignored files.
const jsrLeak = write(join(root, 'jsr-leak'), {
  'jsr.json': JSON.stringify({ name: '@probe/leak', version: '0.1.0', exports: './mod.ts' }),
  'mod.ts': 'export const a = 1;\n',
  'mod.js.map': '{"version":3}',
});
const jsrClean = write(join(root, 'jsr-clean'), {
  'deno.json': JSON.stringify({ name: '@probe/clean', version: '0.1.0', exports: './mod.ts', publish: { exclude: ['fixtures/'] } }),
  'mod.ts': 'export const a = 1;\n',
  '.gitignore': '.env\nbuild/\n',
  '.env': 'TOKEN=1\n',
  'build/out.js.map': '{}',
  'fixtures/app.js.map': '{}',
});
const shipCfg = write(join(root, 'ship-cfg'), {
  '.claude/shipsafe.json': JSON.stringify({ shipSteps: ['bun ctq-release.ts publish', 'scripts/go-ship.sh', 'just ship'], askOnDockerPush: true }),
  'scripts/go-ship.sh': '#!/bin/sh\necho hi\n',
});
write(proj, {
  'scripts/publish.sh': '#!/bin/sh\nnpm publish\n',
  'scripts/publish.ps1': '# npm publish later\nif ($env:CI) { npm publish }\n',
  'prereq.mk': 'ship: upload\n\techo done\nupload:\n\taws s3 sync dist s3://probe-bucket/site\nall: build | upload\nloop: loop\n\techo x\nbuild:\n\ttsc\n',
  'sub/package.json': '{}',
  'out/pkg.tgz': 'x',
});
const deployMerge = write(join(root, 'deploy-merge'), {
  '.git/HEAD': 'ref: refs/heads/main\n',
  '.claude/shipsafe.json': JSON.stringify({ askOnBranchPush: ['main'] }),
});
const empty = write(join(root, 'empty'), { 'README.md': 'nothing here\n' });
const prebuiltLeak = write(join(root, 'prebuilt-leak'), {
  'package.json': JSON.stringify({ name: 'prebuilt', version: '1.0.0' }),
  '.vercel/output/static/index.html': '<html></html>\n',
  '.vercel/output/static/app.js.map': '{"version":3}',
});
// Shell scripts: two named for a deploy, one run with a deploy verb, two that must stay silent.
write(proj, {
  'scripts/deploy-frontend.sh': '#!/bin/sh\n# aws s3 sync is the deploy\nset -e\naws s3 sync dist s3://probe-bucket/site\n',
  'scripts/cf.sh': '#!/usr/bin/env bash\ncase "$1" in\n  deploy) npx wrangler pages deploy dist --project-name probe ;;\n  status) echo ok ;;\nesac\n',
  'scripts/build.sh': '#!/bin/sh\nnpm publish\n',
  'scripts/release-mac.sh': '#!/bin/sh\nxcrun notarytool submit app.zip --wait\n',
});
// Release assets shipsafe cannot open, and workflows a dispatch would start.
const relOpaque = write(join(root, 'rel-opaque'), { 'app.dmg': 'dmg\n', 'app.pkg': 'xar\n', SHA256SUMS: 'x\n' });
write(proj, {
  '.github/workflows/ci.yml': 'name: CI\non: workflow_dispatch\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n      # - run: npm publish\n',
  '.github/workflows/build-and-push.yml': 'name: Images\non: workflow_dispatch\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: docker push ghcr.io/probe/app\n',
  '.github/workflows/preview-deploy.yml': 'name: preview-deploy\non: workflow_dispatch\njobs:\n  go:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n',
});

const notary = write(join(root, 'notary'), {
  'clean-src/Clean.app/Contents/Info.plist': '<plist/>\n',
  'clean-src/Clean.app/Contents/MacOS/Clean': 'bin\n',
  'leaky-src/Leaky.app/Contents/Info.plist': '<plist/>\n',
  'leaky-src/Leaky.app/Contents/Resources/app/main.js.map': '{"version":3}',
  'app.dmg': 'dmg\n',
  'Bare.app/Contents/Info.plist': '<plist/>\n',
});
for (const name of ['clean', 'leaky']) {
  const r = spawnSync('zip', ['-qr', join(notary, `${name}.zip`), name === 'clean' ? 'Clean.app' : 'Leaky.app'], { cwd: join(notary, `${name}-src`) });
  assert.equal(r.status, 0, r.stderr);
}

// Real git repositories with a bare remote, for the askOnBranchPush opt-in.
const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=probe', '-c', 'user.email=probe@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
};
const fakeToken = 'gh' + 'p_' + 'A'.repeat(36);
function gitRepo(name, files) {
  const dir = write(join(root, name), files);
  mkdirSync(join(root, `${name}.git`));
  git(join(root, `${name}.git`), 'init', '--bare', '-q');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  git(dir, 'remote', 'add', 'origin', join(root, `${name}.git`));
  git(dir, 'push', '-q', 'origin', 'main');
  return dir;
}
const branchy = gitRepo('branchy', {
  'README.md': 'hi\n',
  '.claude/shipsafe.json': JSON.stringify({ askOnBranchPush: ['main'] }),
  '.github/workflows/deploy.yml': "name: deploy\non:\n  push:\n    branches: [production]\njobs:\n  d:\n    runs-on: ubuntu-latest\n    steps:\n      - run: aws s3 sync dist s3://b\n",
});
write(branchy, { '.env': 'TOKEN=1\n', 'config.js': `export const t = '${fakeToken}';\n` });
git(branchy, 'add', '-A');
git(branchy, 'commit', '-q', '-m', 'leak');
write(branchy, { 'config.js': 'export const t = process.env.T;\n' });
git(branchy, 'add', '-A');
git(branchy, 'commit', '-q', '-m', 'remove the token, which history still holds');
git(branchy, 'branch', 'feature');
const clean = gitRepo('clean-push', {
  'README.md': 'hi\n',
  '.claude/shipsafe.json': JSON.stringify({ askOnBranchPush: ['main'] }),
});
write(clean, { 'docs.md': 'more\n' });
git(clean, 'add', '-A');
git(clean, 'commit', '-q', '-m', 'docs');
const bitbucket = gitRepo('bitbucket', {
  'README.md': 'hi\n',
  '.claude/shipsafe.json': JSON.stringify({ askOnBranchPush: true }),
  'bitbucket-pipelines.yml': "pipelines:\n  branches:\n    development:\n      - step:\n          script:\n            - aws s3 sync dist s3://b\n    '{uat-sat,production-sat}':\n      - step:\n          script:\n            - aws s3 sync dist s3://c\n",
});
write(bitbucket, { 'id_rsa': 'not really a key\n' });
git(bitbucket, 'add', '-A');
git(bitbucket, 'commit', '-q', '-m', 'oops');
const noOptIn = gitRepo('no-opt-in', { 'README.md': 'hi\n' });
write(noOptIn, { '.env': 'TOKEN=1\n' });
git(noOptIn, 'add', '-A');
git(noOptIn, 'commit', '-q', '-m', 'env');

const SEEN = 'SEEN';
const MISS = 'MISS';
const NOFILTER = 'NOFILTER';
const rows = [
  // 1. script wrappers
  [SEEN, 'npm run release', proj, /via npm run release/],
  [SEEN, 'pnpm run release', proj, /via pnpm run release/],
  [SEEN, 'yarn run release', proj, /via yarn run release/],
  [SEEN, 'bun run release', proj, /via bun run release/],
  [SEEN, 'npm run ship', proj, /via npm run ship > npm run release/],
  [SEEN, 'npm run deploy', proj, /source-map/],
  [SEEN, 'npm run publish:all', proj, /lerna publish/],
  [SEEN, 'npm run deploy:s3', proj, /source-map/],
  [SEEN, 'cd proj && npm run release', root, /via npm run release/],
  [SEEN, 'npm run-script release', proj],
  [SEEN, 'npm run release -- --otp 123456', proj],
  [SEEN, 'make publish', proj, /via make publish/],
  [SEEN, 'make deploy', proj, /source-map/],
  [SEEN, 'make release', proj, /via make release > make publish/],
  [SEEN, 'make -C proj publish', root],
  [SEEN, 'make -f Makefile publish', proj],
  [MISS, 'npm run build', proj],
  [MISS, 'npm run test', proj],
  [MISS, 'npm run lint', proj],
  [MISS, 'npm test', proj],
  [MISS, 'npm run release', empty],
  [MISS, 'npm run nonexistent', proj],
  [MISS, 'make test', proj],
  [MISS, 'make build', proj],
  [MISS, 'make', proj],
  [MISS, 'make publish', empty],
  // 2. bucket and server deploys
  [SEEN, 'aws s3 sync dist s3://probe-bucket/site', proj, /source-map/],
  [SEEN, 'aws s3 sync ./dist/ s3://probe-bucket --delete --cache-control max-age=60', proj, /source-map/],
  [SEEN, 'aws s3 cp dist s3://probe-bucket/ --recursive', proj, /source-map/],
  [SEEN, 'aws --profile prod s3 cp --recursive ./dist s3://probe-bucket', proj, /source-map/],
  [SEEN, 'aws s3 sync $BUILD_DIR s3://probe-bucket', proj, /shell expansion|cannot tell/],
  [SEEN, 'aws s3 sync missing s3://probe-bucket', proj, /not found/],
  [SEEN, 'gsutil -m rsync -r dist gs://probe-bucket', proj, /source-map/],
  [SEEN, 'gsutil cp -r dist gs://probe-bucket/', proj, /source-map/],
  [SEEN, 'gcloud storage rsync dist gs://probe-bucket --recursive', proj, /source-map/],
  [SEEN, 'gcloud storage cp -r dist gs://probe-bucket', proj, /source-map/],
  [SEEN, "az storage blob upload-batch -s dist -d '$web' --account-name probe", proj, /source-map/],
  [SEEN, 'az storage blob upload-batch --source ./dist --destination web --account-name probe --overwrite', proj, /source-map/],
  [SEEN, 'azcopy copy dist https://probe.blob.core.windows.net/web --recursive', proj, /source-map/],
  [SEEN, 'azcopy sync dist "https://probe.blob.core.windows.net/web?sv=1"', proj, /source-map/],
  [SEEN, 'rclone sync dist remote:probe-bucket/site', proj, /source-map/],
  [SEEN, 'rclone copy -P dist r2:probe-bucket', proj, /source-map/],
  [SEEN, 'rsync -avz dist/ deploy@host.example:/var/www/site', proj, /source-map/],
  [SEEN, 'rsync -a --delete -e "ssh -p 2222" dist/ host:/srv/www', proj, /source-map/],
  [SEEN, 'rsync -a dist rsync://host/module/site', proj, /source-map/],
  [SEEN, 'rsync -avze ssh dist/ host:/srv/www', proj, /source-map/],
  [SEEN, 'fly deploy -v -a probe', proj, /cannot see the artifact/],
  [SEEN, 'gcloud functions deploy fn --gen2 --runtime nodejs20 --trigger-http --source .', proj, /cannot see the artifact/],
  [SEEN, 'git push --signed origin v1.2.3', proj, /release\.yml/],
  [SEEN, 'scp -r dist user@host:/var/www', proj, /source-map/],
  [SEEN, 'scp -P 2222 -r ./dist host:/var/www', proj, /source-map/],
  [MISS, 'aws s3 ls', proj],
  [MISS, 'aws s3 ls s3://probe-bucket', proj],
  [MISS, 'aws s3 cp s3://probe-bucket/x .', proj],
  [MISS, 'aws s3 sync s3://probe-bucket/site dist', proj],
  [MISS, 'aws s3 cp dist/app.js s3://probe-bucket/', proj],
  [MISS, 'aws s3 sync clean s3://probe-bucket', proj],
  [MISS, 'gsutil ls gs://probe-bucket', proj],
  [MISS, 'gsutil cp gs://probe-bucket/x .', proj],
  [MISS, 'gcloud storage ls', proj],
  [MISS, 'az storage blob list -c web', proj],
  [MISS, 'azcopy list https://probe.blob.core.windows.net/web', proj],
  [MISS, 'rclone ls remote:', proj],
  [MISS, 'rclone copy remote:probe-bucket dist', proj],
  [MISS, 'rsync -a src/ backup/', proj],
  [MISS, 'rsync -avze ssh host:/srv/x ./local', proj],
  [MISS, 'rsync -a host:/srv/x ./local', proj],
  [MISS, 'rsync -avz clean/ host:/srv/www', proj],
  [MISS, 'scp host:file .', proj],
  [MISS, 'scp dist/app.js host:/tmp/', proj],
  // 3. more registries and platforms
  [SEEN, 'jsr publish', jsrLeak, /source-map/],
  [SEEN, 'deno publish', jsrLeak, /source-map/],
  [SEEN, 'npx jsr publish', jsrLeak, /source-map/],
  [SEEN, 'vsce publish', proj, /vsce package/],
  [SEEN, 'npx vsce publish -p $VSCE_PAT', proj, /vsce package/],
  [SEEN, 'vsce publish minor', proj, /vsce package/],
  [SEEN, 'ovsx publish', proj, /ovsx/],
  [SEEN, 'pnpm dlx ovsx publish -p token', proj, /ovsx/],
  [SEEN, 'vsce publish --packagePath missing.vsix', proj, /not found/],
  [SEEN, 'vsce publish -i missing.vsix', proj, /not found/],
  [SEEN, 'vercel --prod', proj, /cannot see the artifact/],
  [SEEN, 'vercel deploy --prod --yes', proj, /cannot see the artifact/],
  [SEEN, 'vercel', proj, /cannot see the artifact/],
  [SEEN, 'npx vercel --prod', proj, /cannot see the artifact/],
  [SEEN, 'fly deploy', proj, /cannot see the artifact/],
  [SEEN, 'flyctl deploy --remote-only', proj, /cannot see the artifact/],
  [SEEN, 'railway up', proj, /cannot see the artifact/],
  [SEEN, 'gcloud run deploy svc --source .', proj, /cannot see the artifact/],
  [SEEN, 'gcloud run deploy svc --source=. --region us-central1', proj, /cannot see the artifact/],
  [SEEN, 'gcloud app deploy', proj, /cannot see the artifact/],
  [SEEN, 'sam deploy --guided', proj, /cannot see the artifact/],
  [SEEN, 'cdk deploy', proj, /cannot see the artifact/],
  [SEEN, 'npx cdk deploy MyStack --require-approval never', proj, /cannot see the artifact/],
  [SEEN, 'serverless deploy --stage prod', proj, /cannot see the artifact/],
  [SEEN, 'sls deploy', proj, /cannot see the artifact/],
  [SEEN, 'goreleaser release --clean', proj, /names no artifact/],
  [SEEN, 'goreleaser release', proj, /names no artifact/],
  [SEEN, 'mvn deploy', proj, /names no artifact/],
  [SEEN, 'mvn clean deploy -DskipTests', proj, /names no artifact/],
  [SEEN, './mvnw deploy', proj, /names no artifact/],
  [SEEN, 'gradle publish', proj, /names no artifact/],
  [SEEN, './gradlew publishToMavenCentral', proj, /names no artifact/],
  [SEEN, './gradlew publishPlugins', proj, /names no artifact/],
  [SEEN, './gradlew clean publish --no-daemon', proj, /names no artifact/],
  [MISS, 'jsr publish --dry-run', jsrLeak],
  [MISS, 'deno publish --dry-run', jsrLeak],
  [MISS, 'jsr publish', jsrClean],
  [MISS, 'deno publish', jsrClean],
  [MISS, 'deno run main.ts', jsrLeak],
  [MISS, 'jsr add @std/path', jsrLeak],
  [MISS, 'vsce package', proj],
  [MISS, 'vsce ls', proj],
  [MISS, 'vercel dev', proj],
  [MISS, 'vercel build', proj],
  [MISS, 'vercel env ls', proj],
  [MISS, 'vercel deploy --prebuilt', plain],
  [SEEN, 'vercel deploy --prebuilt --prod', prebuiltLeak, /source-map/],
  [MISS, 'fly logs', proj],
  [MISS, 'fly status', proj],
  [MISS, 'railway logs', proj],
  [MISS, 'railway run npm start', proj],
  [MISS, 'gcloud run deploy svc --image gcr.io/p/svc', proj],
  [MISS, 'gcloud run deploy svc --image=us-docker.pkg.dev/p/r/svc:1 --region us-central1', proj],
  [MISS, 'gcloud run services list', proj],
  [MISS, 'gcloud app logs tail', proj],
  [MISS, 'sam build', proj],
  [MISS, 'cdk synth', proj],
  [MISS, 'cdk diff', proj],
  [MISS, 'serverless invoke -f hello', proj],
  [MISS, 'sls info', proj],
  [MISS, 'goreleaser release --snapshot --clean', proj],
  [MISS, 'goreleaser build', proj],
  [MISS, 'goreleaser release --skip=publish', proj],
  [MISS, 'mvn install', proj],
  [MISS, 'mvn package', proj],
  [MISS, 'gradle build', proj],
  [MISS, './gradlew publishToMavenLocal', proj],
  [MISS, './gradlew test', proj],
  // 4. release-tag pushes (opt-in)
  [SEEN, 'git push --tags', proj, /askOnTagPush/],
  [SEEN, 'git push origin --tags', proj, /askOnTagPush/],
  [SEEN, 'git push --follow-tags origin main', proj, /askOnTagPush/],
  [SEEN, 'git push origin v1.2.3', proj, /release\.yml/],
  [SEEN, 'git push origin refs/tags/v1.2.3', proj, /release\.yml/],
  [SEEN, 'git push origin tag v1.2.3', proj, /release\.yml/],
  [SEEN, 'git push origin main v1.2.3', proj, /release\.yml/],
  [SEEN, 'git -C proj push --tags', root, /askOnTagPush/],
  [MISS, 'git push', proj],
  [MISS, 'git push origin main', proj],
  [MISS, 'git push -u origin feature/x', proj],
  [MISS, 'git push --tags --dry-run', proj],
  [MISS, 'git push origin :refs/tags/v1.2.3', proj],
  [MISS, 'git push --delete origin v1.2.3', proj],
  [MISS, 'git push --tags', plain],
  [MISS, 'git push origin v1.2.3', plain],
  [MISS, 'git tag v1.2.3', proj],
  // 7. branch pushes and PR merges that deploy (opt-in askOnBranchPush)
  [SEEN, 'git push origin main', branchy, /lands on main, which \.claude\/shipsafe\.json[\s\S]*sensitive-file\s+\.env[\s\S]*secret-token\s+config\.js/],
  [SEEN, 'git push', branchy, /lands on main/],
  [SEEN, 'git push -u origin HEAD', branchy, /lands on main/],
  [SEEN, 'git push origin main:production', branchy, /lands on production, which \.github\/workflows\/deploy\.yml/],
  [SEEN, 'git push --all origin', branchy, /lands on main/],
  [SEEN, 'git push origin HEAD:uat-sat', bitbucket, /bitbucket-pipelines\.yml[\s\S]*sensitive-file\s+id_rsa/],
  [SEEN, 'git push origin main:development', bitbucket, /lands on development/],
  [SEEN, 'gh pr merge 12 --squash', branchy, /merges on the server.*main, production/],
  [MISS, 'git push origin feature', branchy],
  [MISS, 'git push origin main --dry-run', branchy],
  [MISS, 'git push origin main', clean],
  [MISS, 'git push origin main', bitbucket],
  [MISS, 'git push origin main', noOptIn],
  [MISS, 'gh pr merge 12', noOptIn],
  [MISS, 'gh pr view 12', branchy],
  // 8. shell scripts named for a release, or run with a release verb
  [SEEN, 'bash scripts/deploy-frontend.sh', proj, /via scripts\/deploy-frontend\.sh: .*source-map/s],
  [SEEN, './scripts/deploy-frontend.sh', proj, /source-map/],
  [SEEN, 'scripts/cf.sh deploy', proj, /via scripts\/cf\.sh deploy/],
  [SEEN, 'sh scripts/cf.sh deploy', proj, /source-map/],
  [MISS, 'bash scripts/cf.sh status', proj],
  [MISS, 'bash scripts/build.sh', proj],
  [SEEN, 'bash scripts/release-mac.sh', proj, /via scripts\/release-mac\.sh: .*not found: .*app\.zip/s],
  [MISS, 'bash scripts/deploy-frontend.sh', empty],
  // 9. release assets shipsafe cannot open, and workflow dispatches that ship
  [SEEN, 'gh release upload v1 app.dmg', relOpaque, /installer or disk image/],
  [SEEN, 'gh release create v1 app.pkg --notes x', relOpaque, /installer or disk image/],
  [MISS, 'gh release upload v1 SHA256SUMS', relOpaque],
  [SEEN, 'gh workflow run release.yml', proj, /release\.yml, which runs `npm publish`/],
  [SEEN, 'gh workflow run release.yml -f tag=v1 --ref main', proj, /release\.yml/],
  [SEEN, 'gh workflow run build-and-push.yml', proj, /docker push/],
  [SEEN, 'gh workflow run Images', proj, /build-and-push\.yml/],
  [SEEN, 'gh workflow run preview-deploy', proj, /named for a release or deploy/],
  [SEEN, 'gh workflow run deploy.yml -R probe/other', empty, /another repository/],
  [MISS, 'gh workflow run ci.yml', proj],
  [MISS, 'gh workflow run ci.yml', empty],
  [MISS, 'gh workflow list', proj],
  [MISS, 'gh workflow view release.yml', proj],
  [MISS, 'gh workflow run --help', proj],
  // 10. notarytool submit
  [SEEN, 'xcrun notarytool submit leaky.zip --keychain-profile ci --wait', notary, /source-map/],
  [SEEN, 'xcrun notarytool submit -p ci --wait leaky.zip', notary, /source-map/],
  [SEEN, 'notarytool submit leaky.zip --apple-id a@example.invalid --team-id T1 --password x', notary, /source-map/],
  [SEEN, 'xcrun -sdk macosx notarytool submit leaky.zip -p ci', notary, /source-map/],
  [SEEN, 'xcrun notarytool submit app.dmg -p ci --wait', notary, /installer or disk image/],
  [SEEN, 'xcrun notarytool submit missing.zip -p ci', notary, /not found/],
  [SEEN, 'xcrun notarytool submit -p ci', notary, /names no file/],
  [SEEN, 'xcrun notarytool submit Bare.app -p ci', notary, /ditto -c -k --keepParent/],
  [MISS, 'xcrun notarytool submit clean.zip -p ci --wait', notary],
  [MISS, 'xcrun notarytool submit --help', notary],
  [MISS, 'xcrun notarytool log 1234-abcd -p ci', notary],
  [MISS, 'xcrun notarytool info 1234-abcd -p ci', notary],
  [MISS, 'xcrun notarytool history -p ci', notary],
  [MISS, 'xcrun notarytool wait 1234-abcd -p ci', notary],
  [MISS, 'xcrun notarytool store-credentials ci --apple-id a@example.invalid', notary],
  [MISS, 'xcrun stapler staple App.app', notary],
  [MISS, 'xcrun altool --help', notary],
  // 11. configured ship steps
  [SEEN, 'bun ctq-release.ts publish', shipCfg, /listed in shipSteps/],
  [SEEN, 'scripts/go-ship.sh', shipCfg, /listed in shipSteps/],
  [SEEN, 'bash scripts/go-ship.sh --prod', shipCfg, /listed in shipSteps/],
  [NOFILTER, 'just ship', shipCfg, /listed in shipSteps/],
  [MISS, 'just ship', empty],
  [SEEN, 'docker save app:1 | ssh prod docker load', shipCfg, /docker save -o \/tmp\/image\.tar/],
  [SEEN, 'podman save app:1 | gzip | ssh prod "gunzip | podman load"', shipCfg, /shipsafe check/],
  [MISS, 'docker save -o /tmp/image.tar app:1', shipCfg],
  [MISS, 'docker save app:1 | ssh prod docker load', empty],
  // 12. image layer scan
  [SEEN, 'docker push probe/leaky:1', shipCfg, /fails shipsafe's scan of the local image[\s\S]*app\/\.env[\s\S]*\.local\//],
  [SEEN, 'podman push probe/clean:1', shipCfg, /local image scan passed/],
  [SEEN, 'docker image push probe/absent:1', shipCfg, /Local image scan skipped: probe\/absent:1 is not a local image/],
  [MISS, 'docker push probe/leaky:1', empty],
  // 13. shell structure around a publish
  ...['if true; then npm publish; fi', 'if npm publish; then echo ok; fi', 'for d in a b; do npm publish; done', 'while true; do npm publish; done', '{ npm publish; }', '! npm publish',
    'pub() { npm publish; }; pub', 'function pub { npm publish; }', '(npm publish)', 'echo "$(npm publish)"', 'V="$(npm publish 2>&1)"', 'echo "`npm publish`"', '# don\'t stop\nnpm publish',
    'nice -n 5 npm publish', 'timeout -s KILL 60 npm publish', 'timeout -k 5 60 npm publish', 'stdbuf -oL npm publish', 'stdbuf -o L npm publish', 'caffeinate -i npm publish', 'script -q /dev/null npm publish',
    'script -qc "npm publish" /dev/null', 'command npm publish', 'time -p npm publish', 'npm publish > out.log 2>&1', 'npm publish 2>&1 | tee log', 'echo $((1 << 3)); npm publish'].map((c) => [SEEN, c, proj, /without a tarball/]),
  [SEEN, 'if true; then vercel --prod; fi', proj, /vercel/],
  [SEEN, 'rsync -a dist/ web@host:/srv 2>&1', proj, /source-map/],
  [MISS, 'command -v vercel', proj],
  [MISS, 'git commit -m "$(cat <<\'EOF\'\nfix: don\'t run npm publish (yet)\n\nnpm publish\nEOF\n)"', proj],
  [MISS, 'cat > RELEASE.md <<EOF\nnpm publish\nEOF', proj],
  [SEEN, 'cat > NOTES.md <<EOF\nhi\nEOF\nnpm publish', proj, /without a tarball/],
  [MISS, 'echo hi # npm publish', proj],
  [SEEN, '(cd dist) && ./scripts/publish.sh', proj, /via \.\/scripts\/publish\.sh/],
  [SEEN, 'cd dist && ../scripts/publish.sh', proj, /via/],
  [MISS, '(cd sub && ls) && npm publish --dry-run', proj],
  // 14. publish text fed to a shell
  ...['source scripts/publish.sh', '. scripts/publish.sh', 'bash < scripts/publish.sh', 'cat scripts/publish.sh | bash', 'echo "npm publish" | sh', 'printf "npm publish\\n" | sh', 'fish -c "npm publish"',
    'bash <<EOF\nnpm publish\nEOF', 'cat <<EOF | bash\nnpm publish\nEOF', 'bash <<< "npm publish"', 'echo "npm publish" | bash -s', 'cat > /tmp/publish-x.sh <<EOF\nnpm publish\nEOF\nbash /tmp/publish-x.sh'].map((c) => [SEEN, c, proj, /without a tarball/]),
  [MISS, 'echo "npm publish" | tee notes.txt', proj],
  [MISS, 'cat scripts/publish.sh', proj],
  [MISS, 'cat scripts/publish.sh | grep npm', proj],
  // 15. npm abbreviations and tarball paths npm reads as a repository
  [SEEN, 'npm pub', proj, /without a tarball/],
  [SEEN, 'npm publi', proj, /without a tarball/],
  [SEEN, 'npm --tag next publ', proj, /without a tarball/],
  [MISS, 'npm run pub-docs', proj],
  [MISS, 'npm view pub', proj],
  [SEEN, 'npm publish out/pkg.tgz', proj, /GitHub repository out\/pkg\.tgz[\s\S]*\.\/out\/pkg\.tgz/],
  [SEEN, 'npm stage approve abc', proj, /makes a staged version public/],
  [MISS, 'npm stage list', proj],
  // 16. text handed to another executor
  [SEEN, 'node -e "require(\'child_process\').execSync(\'npm publish\')"', proj, /code passed to node/],
  [SEEN, 'python3 -c "import subprocess; subprocess.run([\'npm\', \'publish\'])"', proj, /code passed to python3/],
  [MISS, 'node -e "console.log(\'npm publish\')"', proj],
  [SEEN, 'ssh build "cd /srv/app && npm publish"', proj, /runs through ssh/],
  [SEEN, 'docker run --rm -v .:/app node:24 npm publish', proj, /runs through docker run/],
  [MISS, 'ssh build "npm publish --dry-run"', proj],
  [MISS, 'ssh web "vercel --prod"', proj],
  [MISS, 'ssh web uptime # publish', proj],
  [SEEN, 'tmux send-keys -t w "npm publish" Enter', proj, /without a tarball/],
  [SEEN, 'parallel npm publish ::: a.tgz b.tgz', proj, /xargs or find/],
  // 17. make prerequisites
  [SEEN, 'make -f prereq.mk ship', proj, /via make ship > upload: /],
  [MISS, 'make -f prereq.mk build', proj],
  [MISS, 'make -f prereq.mk loop # ship', proj],
  // 18. docker load over ssh from a file, and merges through the API
  [SEEN, 'ssh prod docker load < image.tar', shipCfg, /docker save/],
  [SEEN, 'gh api -X PUT repos/o/r/pulls/7/merge', deployMerge, /merges on the server/],
  [SEEN, 'gh api graphql -f query="mutation { mergePullRequest(input: {}) { clientMutationId } }"', deployMerge, /merges on the server/],
  [MISS, 'gh api repos/o/r/pulls/7/merge', deployMerge],
  [MISS, 'gh api -X PUT repos/o/r/pulls/7/merge', proj],
  // 19. PowerShell scripts started from Bash
  [SEEN, 'pwsh -File scripts/publish.ps1', proj, /via scripts\/publish\.ps1/],
  [SEEN, 'pwsh -NoProfile -Command "npm publish"', proj, /without a tarball/],
  // must stay silent
  [MISS, 'echo "npm publish"', proj],
  [MISS, 'grep publish README.md', proj],
  [MISS, 'git commit -m "release: npm publish later"', proj],
  [MISS, 'cat Makefile', proj],
];

for (const [expect, command, cwd, reason] of rows) {
  test(`${expect} ${command}`, () => {
    const out = hook(command, cwd);
    if (expect === MISS) {
      assert.equal(out, null, out?.permissionDecisionReason);
      return;
    }
    assert.equal(out?.permissionDecision, 'ask', 'the hook stayed silent');
    if (reason) assert.match(out.permissionDecisionReason, reason);
    if (expect === NOFILTER) {
      assert.ok(!filterMatches(command), `an if-filter now matches, so flip this row to SEEN: ${command}`);
      return;
    }
    assert.ok(filterMatches(command), `no hooks.json if-filter matches: ${command}`);
  });
}

const pwshRows = [
  ...['npm publish', 'npm.cmd publish', '& npm publish', '& "C:\\Program Files\\nodejs\\npm.cmd" publish', 'if ($LASTEXITCODE -eq 0) { npm publish }', 'foreach ($d in ls) { npm publish }', '$out = npm publish',
    '$env:NPM_CONFIG_TAG = "next"; npm publish', 'npm `\n  publish', 'npm publish 2>&1 | Tee-Object log.txt', 'npm publish *> log.txt', 'Invoke-Expression "npm publish"', 'iex \'npm publish\'', 'Start-Process npm -ArgumentList "publish" -Wait',
    'cmd /c "npm publish"', 'powershell -Command "npm publish"', 'npm pub', 'bash -c "npm publish"', '.\\scripts\\publish.ps1', '& .\\scripts\\publish.ps1', '. ./scripts/publish.ps1', 'pwsh -File .\\scripts\\publish.ps1',
    'npm run release'].map((c) => [SEEN, c, proj, /without a tarball/]),
  [SEEN, 'vercel --prod', proj, /vercel/],
  [SEEN, 'Set-Location out; npm publish .\\pkg.tgz', proj, /could not check .*out\/pkg\.tgz/],
  [SEEN, 'npm publish .\\out\\pkg.tgz', proj, /could not check .*out\/pkg\.tgz/],
  [SEEN, 'wrangler pages deploy .\\dist', proj, /source-map/],
  [MISS, 'Write-Host "npm publish"', proj],
  [MISS, 'npm publish --dry-run', proj],
  [MISS, 'git commit -m @\'\nnpm publish\n\'@', proj],
  [MISS, '# npm publish', proj],
  [MISS, 'Get-Content README.md | Select-String publish', proj],
];

for (const [expect, command, cwd, reason] of pwshRows) {
  test(`PowerShell ${expect} ${command}`, () => {
    const out = hook(command, cwd, 'PowerShell');
    if (expect === MISS) return assert.equal(out, null, out?.permissionDecisionReason);
    assert.equal(out?.permissionDecision, 'ask', 'the hook stayed silent');
    assert.match(out.permissionDecisionReason, reason);
    assert.ok(filterMatches(command.replace(/`\n/g, ''), 'PowerShell'), `no hooks.json if-filter matches: ${command}`);
  });
}

test('gh workflow run also judges the file last fetched from the remote default branch', () => {
  const quiet = 'name: CI\non: workflow_dispatch\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n';
  const repo = gitRepo('remote-differs', { '.github/workflows/ci.yml': quiet.replace('npm test', 'npm publish') });
  git(repo, 'remote', 'set-head', 'origin', 'main');
  assert.match(hook('gh workflow run ci.yml', repo).permissionDecisionReason, /npm publish/);
  write(repo, { '.github/workflows/ci.yml': quiet });
  assert.match(hook('gh workflow run ci.yml', repo).permissionDecisionReason, /as last fetched from origin/);
  assert.match(hook('gh workflow run CI', repo).permissionDecisionReason, /as last fetched from origin/);
  git(repo, 'remote', 'set-head', 'origin', '-d');
  assert.equal(hook('gh workflow run ci.yml', repo), null);
});

test('a command the hook cannot read to the end asks, and keeps the reasons it already has', () => {
  const deep = 'npx '.repeat(10);
  for (const c of ['npm publish', 'vercel --prod', 'wrangler deploy']) assert.match(hook(deep + c, proj).permissionDecisionReason, /could not read all of this command/);
  assert.match(hook(`npm publish; ${deep}vercel --prod`, proj).permissionDecisionReason, /without a tarball[\s\S]*could not read all/);
  assert.equal(hook(deep + 'eslint .', proj), null);
  assert.equal(hook(['npm', 'publish'], proj).permissionDecision, 'ask');
});
