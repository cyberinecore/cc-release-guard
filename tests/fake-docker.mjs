import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

function tarOf(files) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-docker-'));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  const out = `${dir}.tar`;
  execFileSync('tar', ['-cf', out, '-C', dir, ...Object.keys(files)], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const buf = readFileSync(out);
  rmSync(dir, { recursive: true, force: true });
  rmSync(out, { force: true });
  return buf;
}

export function imageArchive(files, env = []) {
  return tarOf({
    'manifest.json': JSON.stringify([{ Config: 'config.json', Layers: ['layer1/layer.tar'] }]),
    'config.json': JSON.stringify({ config: { Env: env }, history: [{ created_by: 'COPY app /app' }] }),
    'layer1/layer.tar': tarOf(files),
  });
}

const SCRIPT = `#!/bin/sh
d="$(dirname "$0")/images"
case "$1" in
  image)
    key=$(printf %s "$3" | tr ':/' '__')
    [ -f "$d/$key.size" ] || exit 1
    printf '[{"Size":%s}]' "$(cat "$d/$key.size")"
    ;;
  save)
    key=$(printf %s "$4" | tr ':/' '__')
    printf '%s\\n' "$3" >> "$d/saves.log"
    [ -f "$d/$key.tar" ] || exit 1
    cp "$d/$key.tar" "$3"
    ;;
  *) exit 2 ;;
esac
`;

export function fakeDocker(dir) {
  mkdirSync(join(dir, 'images'), { recursive: true });
  const bin = join(dir, 'docker');
  writeFileSync(bin, SCRIPT);
  chmodSync(bin, 0o755);
  const key = (ref) => ref.replace(/[:/]/g, '_');
  return {
    bin,
    addImage(ref, { files, env, size = 1024 }) {
      writeFileSync(join(dir, 'images', `${key(ref)}.tar`), imageArchive(files, env));
      writeFileSync(join(dir, 'images', `${key(ref)}.size`), String(size));
    },
    addSizeOnly(ref, size) {
      writeFileSync(join(dir, 'images', `${key(ref)}.size`), String(size));
    },
    savedPaths() {
      const log = join(dir, 'images', 'saves.log');
      return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
    },
  };
}
