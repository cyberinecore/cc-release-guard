import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function tarEntry(name, body = '') {
  const data = Buffer.from(body);
  const h = Buffer.alloc(512);
  h.write(name, 0, 100);
  h.write('0000644\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
  h.write('00000000000\0', 136);
  h.write('        ', 148);
  h.write('0', 156);
  h.write('ustar\0' + '00', 257);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return Buffer.concat([h, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

const tar = (entries) => Buffer.concat([...entries.map(([n, b]) => tarEntry(n, b)), Buffer.alloc(1024)]);

export function imageArchive(files, env = []) {
  return tar([
    ['manifest.json', JSON.stringify([{ Config: 'config.json', Layers: ['layer1/layer.tar'] }])],
    ['config.json', JSON.stringify({ config: { Env: env }, history: [{ created_by: 'COPY app /app' }] })],
    ['layer1/layer.tar', tar(Object.entries(files))],
  ]);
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
