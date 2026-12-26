#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, inflateRawSync } from 'node:zlib';

const VERSION = '0.4.0';
const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall'];
const CONFIG_FIELDS = ['maxFileBytes', 'growthFactor', 'allow'];
const DEFAULT_GROWTH_FACTOR = 2;
const NESTED_ARCHIVE = /\.(asar|zip|tgz|tar|tar\.gz|gz|jar|war|vsix|whl|7z|rar|xz|bz2|zst)$/i;
const MAX_UNPACKED_BYTES = 1024 * 1024 * 1024;
const MANAGERS = new Set(['npm', 'pnpm', 'bun', 'yarn']);
const WRAPPERS = new Set(['time', 'nice', 'nohup', 'command', 'builtin', 'noglob', 'exec', 'sudo', 'stdbuf', 'caffeinate', 'setsid', 'ionice', 'unbuffer']);
const WRAPPER_VALUE_OPTS = {
  time: new Set(['-f', '--format', '-o', '--output']),
  nice: new Set(['-n', '--adjustment']),
  exec: new Set(['-a']),
  stdbuf: new Set(['-i', '--input', '-o', '--output', '-e', '--error']),
  caffeinate: new Set(['-t', '-w']),
  ionice: new Set(['-c', '--class', '-n', '--classdata', '-p', '--pid']),
};
const TIMEOUT_VALUE_OPTS = new Set(['-s', '--signal', '-k', '--kill-after']);
const SHELL_KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', '}', 'coproc']);
const VALUE_OPTS = new Set([
  '-w', '--workspace', '--prefix', '-C', '--dir', '--filter', '-F', '--cwd', '--otp', '--tag',
  '--registry', '--userconfig', '--access', '--config', '--cache', '--auth-type', '--loglevel',
]);
const NON_PUBLISH_COMMANDS = new Set([
  'run', 'run-script', 'exec', 'x', 'dlx', 'install', 'i', 'add', 'ci', 'view', 'info', 'show', 'v',
  'help', 'pack', 'test', 't', 'init', 'create', 'link', 'remove', 'rm', 'uninstall', 'update', 'up',
  'why', 'ls', 'list', 'search', 'outdated', 'audit', 'config', 'set', 'get', 'cache', 'owner',
  'access', 'dist-tag', 'deprecate', 'unpublish', 'whoami', 'login', 'logout', 'adduser', 'version',
  'explain', 'fund', 'doctor', 'build', 'upgrade', 'patch', 'pm',
]);

const RULES = {
  'source-map': 'source map file',
  'sources-content': 'embedded original source (sourcesContent)',
  'inline-source-map': 'inline source map (sourceMappingURL=data:)',
  'remote-source-map': 'source map served from a URL',
  'typescript-source': 'TypeScript source file (only .d.ts is allowed)',
  'source-dir': 'path inside a src/ directory',
  'test-path': 'test file or test directory',
  'sensitive-file': 'credential or VCS file',
  'build-artifact': 'build metadata that lists source paths (tsbuildinfo, coverage, esbuild metafile)',
  'file-size': 'file over the size threshold',
  'bucket-url': 'URL to a storage bucket',
  'secret-token': 'credential string inside a shipped file',
  'lifecycle-script': 'install script that runs on every consumer machine',
  'publish-intent': 'package metadata that contradicts a public release',
  'entry-point': 'main, module, types, bin or exports target missing from the tarball',
  'native-debug-info': 'native debug symbols (.pdb, .dSYM) that map binaries back to source',
  'wheel-record': 'wheel RECORD does not match the files it ships',
  'vcs-dir': 'VCS, virtualenv, cache or node_modules directory swept into the package',
  'archive-integrity': 'link, device, duplicate or misnamed entry the scan cannot vouch for',
  'data-file': 'database file or data dump (sqlite, .db, .dump, a .sql file holding rows)',
};
const RULE_NAMES = Object.keys(RULES).join(', ');

const BUCKET_HOSTS = [
  /s3:\/\/[a-z0-9][a-z0-9.-]*/gi,
  /\b(?:[a-z0-9.-]+\.)?s3[a-z0-9.-]*\.amazonaws\.com(?:\.cn)?\b/gi,
  /\b[a-z0-9.-]+\.r2\.cloudflarestorage\.com\b/gi,
  /\b[a-z0-9-]+\.r2\.dev\b/gi,
  /gs:\/\/[a-z0-9][a-z0-9._-]*/gi,
  /\b(?:[a-z0-9.-]+\.)?storage\.googleapis\.com\b/gi,
  /\bstorage\.cloud\.google\.com\b/gi,
  /\b[a-z0-9-]+\.blob\.core\.windows\.net\b/gi,
  /\b(?:[a-z0-9.-]+\.)?digitaloceanspaces\.com\b/gi,
  /\b(?:[a-z0-9.-]+\.)?backblazeb2\.com\b/gi,
  /\b(?:[a-z0-9.-]+\.)?wasabisys\.com\b/gi,
];

const SECRET_PATTERNS = [
  ['AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, 4],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,255}\b/g, 4],
  ['GitHub token', /\bgithub_pat_[A-Za-z0-9_]{22,255}\b/g, 11],
  ['npm token', /\bnpm_[A-Za-z0-9]{36}\b/g, 4],
  ['Stripe live key', /\b[rs]k_live_[A-Za-z0-9]{20,247}\b/g, 8],
  ['Slack token', /\bxox[abpr]-[A-Za-z0-9-]{10,250}/g, 5],
  ['GitLab token', /(?<![\w-])glpat-[A-Za-z0-9_-]{20,400}(?![\w-])/g, 6, realKey],
  ['SendGrid API key', /(?<![\w.-])SG\.[\w-]{22}\.[\w-]{43}(?![\w-])/g, 3, realKey],
  ['Azure storage account key', /\bAccountKey=[A-Za-z0-9+/]{86}==/g, 11, realKey],
  ['private key block', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g, 10],
  ['Anthropic API key', /(?<![\w-])sk-ant-(?:api03|admin01)-[\w-]{93}AA(?![\w-])/g, 0, realKey],
  ['OpenAI API key', /(?<![\w-])sk-(?:proj|svcacct|admin)-(?:[\w-]{74}|[\w-]{58})T3BlbkFJ(?:[\w-]{74}|[\w-]{58})(?![\w-])/g, 0, realKey],
  ['OpenAI API key', /(?<![\w-])sk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}(?![\w-])/g, 0, realKey],
  ['URL with password', /\b(?:postgres(?:ql)?|mongodb(?:\+srv)?|rediss?|amqps?|mysql|mariadb|mssql|https?|ftps?):\/\/([^:\s\/?#@'"`\\<>{}]{0,128}):([^\s\/?#@'"`\\<>{}]{1,256})@(\[[0-9a-f:.]{2,64}\]|[a-z0-9.-]{1,253})/gi, 0, realUrlPassword],
  ['Basic auth header', /\bauthorization["']?[ \t]{0,8}:[ \t]{0,8}["']?Basic[ \t]{1,8}([A-Za-z0-9+/]{4,1024}={0,2})(?![A-Za-z0-9+/=])/gi, 0, realBasicAuth],
];

const PLACEHOLDER_SECRET = /^(?:pass(?:word|wd)?|pwd|secret|token|changeme|change[-_]?me|(?:your|my|the|some)[-_]?(?:pass(?:word)?|secret|token|key|pwd)|example|dummy|redacted|hunter2|\*+|x+|\.+|<.*>|\[.*\]|\$.*|%.*%)$/i;
const EXAMPLE_HOST = /(?:^|\.)(?:example\.(?:com|org|net)|example|test|invalid)$/i;

const PLACEHOLDER_WORD = /pass|pwd|secret|token|foobar|auth|change|example|dummy|sample|test|redact|xxx|qwerty|letmein|admin|hunter/;

function placeholderCredential(user, password) {
  const plain = password.toLowerCase().replace(/[@4]/g, 'a').replace(/0/g, 'o').replace(/[1!]/g, 'i').replace(/3/g, 'e').replace(/[5$]/g, 's');
  return !password || password === user || PLACEHOLDER_SECRET.test(password) || PLACEHOLDER_WORD.test(plain) || /(.)\1{5,}/.test(password);
}

function decodeUrlPart(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function realKey(m) {
  return !/(.)\1{9,}/.test(m[0]);
}

function realUrlPassword(m) {
  return !EXAMPLE_HOST.test(m[3].replace(/^\[|\]$/g, '')) && !placeholderCredential(decodeUrlPart(m[1]), decodeUrlPart(m[2]));
}

function realBasicAuth(m) {
  const b64 = m[1];
  if (b64.length % 4 !== 0) return false;
  const decoded = Buffer.from(b64, 'base64').toString('latin1');
  if (/[\x00-\x1f\x7f-\xff]/.test(decoded)) return false;
  const colon = decoded.indexOf(':');
  if (colon < 1) return false;
  const user = decoded.slice(0, colon);
  const password = decoded.slice(colon + 1);
  return decoded !== 'Aladdin:open sesame' && !placeholderCredential(user, password);
}

class GuardError extends Error {}

function cstr(buf, start, len) {
  const slice = buf.subarray(start, start + len);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8');
}

function parseNumeric(buf, start, len) {
  if (buf[start] & 0x80) {
    let n = 0;
    for (let i = start + 1; i < start + len; i++) n = n * 256 + buf[i];
    return n;
  }
  const s = cstr(buf, start, len).trim();
  return s ? parseInt(s, 8) : 0;
}

function headerChecksumOk(h) {
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
  return sum === parseNumeric(h, 148, 8);
}

function parsePax(data) {
  const out = {};
  let off = 0;
  const text = data.toString('utf8');
  while (off < text.length) {
    const sp = text.indexOf(' ', off);
    if (sp === -1) break;
    const len = parseInt(text.slice(off, sp), 10);
    if (!len) break;
    const record = text.slice(sp + 1, off + len - 1);
    const eq = record.indexOf('=');
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    off += len;
  }
  return out;
}

function readTar(buf) {
  const entries = [];
  let off = 0;
  let pax = {};
  let longName = null;
  let longLink = null;
  let ended = false;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) { ended = true; break; }
    if (!headerChecksumOk(h)) throw new GuardError(`not a valid tar archive (bad header checksum at byte ${off})`);
    const type = h[156] === 0 ? '0' : String.fromCharCode(h[156]);
    const size = pax.size !== undefined ? Number(pax.size) : parseNumeric(h, 124, 12);
    if (!Number.isSafeInteger(size) || size < 0) throw new GuardError(`malformed tar entry size at byte ${off}`);
    const name = cstr(h, 0, 100);
    const prefix = cstr(h, 257, 6).startsWith('ustar') ? cstr(h, 345, 155) : '';
    off += 512;
    if (off + size > buf.length) throw new GuardError(`the tar archive is truncated (entry at byte ${off - 512} needs ${size} bytes)`);
    const data = buf.subarray(off, off + size);
    off += Math.ceil(size / 512) * 512;
    if (type === 'x') { pax = parsePax(data); continue; }
    if (type === 'g') continue;
    if (type === 'L') { longName = cstr(data, 0, data.length); continue; }
    if (type === 'K') { longLink = cstr(data, 0, data.length); continue; }
    const path = pax.path ?? longName ?? (prefix ? `${prefix}/${name}` : name);
    const linkname = pax.linkpath ?? longLink ?? cstr(h, 157, 100);
    pax = {};
    longName = null;
    longLink = null;
    if (path.startsWith('/') || /^[A-Za-z]:/.test(path) || path.split(/[\\/]/).includes('..')) {
      throw new GuardError(`the tar archive has an entry that escapes the package root: ${path}`);
    }
    entries.push({ path, type, size, data, linkname });
  }
  if (!ended) throw new GuardError('the tar archive is truncated (no end-of-archive marker)');
  return entries;
}

function stripRoot(path) {
  const i = path.indexOf('/');
  return i === -1 ? path : path.slice(i + 1);
}

function globToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      re += '.*';
      i++;
      if (glob[i + 1] === '/') i++;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function loadConfig(files) {
  const pkg = files.findLast((f) => f.path === 'package.json');
  if (!pkg) throw new GuardError('package.json not found at the tarball root');
  let json;
  try {
    json = JSON.parse(pkg.data.toString('utf8'));
  } catch (e) {
    throw new GuardError(`package.json is not valid JSON: ${e.message}`);
  }
  return parseConfig(json);
}

function tomlValue(src, pos, where) {
  const ws = () => { while (pos.i < src.length && /[ \t\r\n]/.test(src[pos.i]) || src[pos.i] === '#') { if (src[pos.i] === '#') while (pos.i < src.length && src[pos.i] !== '\n') pos.i++; else pos.i++; } };
  ws();
  const c = src[pos.i];
  if (c === '"') {
    let out = '';
    pos.i++;
    while (pos.i < src.length && src[pos.i] !== '"') {
      if (src[pos.i] === '\\') {
        const n = src[pos.i + 1];
        out += { n: '\n', t: '\t', '"': '"', '\\': '\\' }[n] ?? n;
        pos.i += 2;
      } else out += src[pos.i++];
    }
    if (src[pos.i] !== '"') throw new GuardError(`${where}: unterminated string`);
    pos.i++;
    return out;
  }
  if (c === "'") {
    const end = src.indexOf("'", pos.i + 1);
    if (end === -1) throw new GuardError(`${where}: unterminated string`);
    const out = src.slice(pos.i + 1, end);
    pos.i = end + 1;
    return out;
  }
  if (c === '[') {
    pos.i++;
    const arr = [];
    for (;;) {
      ws();
      if (src[pos.i] === ']') { pos.i++; return arr; }
      arr.push(tomlValue(src, pos, where));
      ws();
      if (src[pos.i] === ',') pos.i++;
      else if (src[pos.i] !== ']') throw new GuardError(`${where}: expected , or ] in array`);
    }
  }
  if (c === '{') {
    pos.i++;
    const obj = {};
    for (;;) {
      ws();
      if (src[pos.i] === '}') { pos.i++; return obj; }
      const m = /^([A-Za-z0-9_-]+|"[^"]*")[ \t]*=/.exec(src.slice(pos.i));
      if (!m) throw new GuardError(`${where}: expected key = value in inline table`);
      pos.i += m[0].length;
      obj[m[1].replace(/^"|"$/g, '')] = tomlValue(src, pos, where);
      ws();
      if (src[pos.i] === ',') pos.i++;
      else if (src[pos.i] !== '}') throw new GuardError(`${where}: expected , or } in inline table`);
    }
  }
  const m = /^(true|false|[+-]?[0-9][0-9_]*(\.[0-9_]+)?)/.exec(src.slice(pos.i));
  if (!m) throw new GuardError(`${where}: unsupported TOML value (shipsafe reads strings, numbers, booleans, arrays and inline tables)`);
  pos.i += m[0].length;
  return m[1] === 'true' ? true : m[1] === 'false' ? false : Number(m[1].replace(/_/g, ''));
}

export function readTomlTable(text, table, where = 'TOML') {
  const out = {};
  const lines = text.split(/\r?\n/);
  let current = null;
  let target = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/^\s+/, '');
    const header = /^\[\[?\s*([A-Za-z0-9_.\-"]+)\s*\]\]?\s*(#.*)?$/.exec(line);
    if (header) {
      current = header[1].replace(/"/g, '');
      const arrayTable = line.startsWith('[[');
      target = null;
      if (current === table) target = out;
      else if (current.startsWith(`${table}.`)) {
        const key = current.slice(table.length + 1);
        if (arrayTable) { out[key] = out[key] ?? []; const t = {}; out[key].push(t); target = t; } else { out[key] = out[key] ?? {}; target = out[key]; }
      }
      continue;
    }
    if (!target || !line || line.startsWith('#')) continue;
    const kv = /^([A-Za-z0-9_-]+|"[^"]*")\s*=\s*/.exec(line);
    if (!kv) throw new GuardError(`${where}: cannot read line ${i + 1} of [${current}]`);
    const rest = [line.slice(kv[0].length), ...lines.slice(i + 1)].join('\n');
    const pos = { i: 0 };
    target[kv[1].replace(/^"|"$/g, '')] = tomlValue(rest, pos, `${where} [${current}]`);
    i += (rest.slice(0, pos.i).match(/\n/g) ?? []).length;
  }
  return out;
}

function parseConfig(json) {
  const raw = json.shipsafe ?? {};
  const configWarnings = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new GuardError('shipsafe config in package.json must be an object');
  for (const k of Object.keys(raw)) if (!CONFIG_FIELDS.includes(k)) configWarnings.push(`unknown config key shipsafe.${k} is ignored (known: ${CONFIG_FIELDS.join(', ')})`);
  const maxFileBytes = raw.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  if (!Number.isFinite(maxFileBytes) || maxFileBytes <= 0) throw new GuardError('shipsafe.maxFileBytes must be a positive number');
  const growthFactor = raw.growthFactor ?? DEFAULT_GROWTH_FACTOR;
  if (!Number.isFinite(growthFactor) || growthFactor <= 1) throw new GuardError('shipsafe.growthFactor must be a number above 1');
  const allow = (raw.allow ?? []).map((a, i) => {
    if (!a || !RULES[a.rule]) throw new GuardError(`shipsafe.allow[${i}].rule must be one of: ${RULE_NAMES}`);
    if (typeof a.path !== 'string' || !a.path) throw new GuardError(`shipsafe.allow[${i}].path is required`);
    if (typeof a.reason !== 'string' || a.reason.trim().length < 10) throw new GuardError(`shipsafe.allow[${i}].reason must explain the exception (10+ chars)`);
    for (const k of Object.keys(a)) if (!['rule', 'path', 'reason'].includes(k)) configWarnings.push(`unknown key shipsafe.allow[${i}].${k} is ignored`);
    return { ...a, re: globToRegex(a.path), used: false };
  });
  const scripts = json.scripts && typeof json.scripts === 'object' ? json.scripts : {};
  const publishConfig = json.publishConfig && typeof json.publishConfig === 'object' ? json.publishConfig : {};
  return { name: json.name, version: json.version, private: json.private === true, publishConfig, maxFileBytes, growthFactor, allow, scripts, pkg: json, warnings: configWarnings };
}

function isPrerelease(version) {
  return typeof version === 'string' && /^\d+\.\d+\.\d+-/.test(version);
}

function optionValue(args, name) {
  let value;
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    if (args[i] === name) value = args[i + 1];
    else if (args[i].startsWith(`${name}=`)) value = args[i].slice(name.length + 1);
  }
  return value;
}

function entryTargets(pkg) {
  const out = [];
  for (const field of ['main', 'module', 'types', 'typings']) if (typeof pkg[field] === 'string') out.push([field, pkg[field], field === 'main']);
  if (typeof pkg.browser === 'string') out.push(['browser', pkg.browser, true]);
  if (typeof pkg.bin === 'string') out.push(['bin', pkg.bin, false]);
  else if (pkg.bin && typeof pkg.bin === 'object') for (const [k, v] of Object.entries(pkg.bin)) if (typeof v === 'string') out.push([`bin.${k}`, v, false]);
  const walk = (node, where) => {
    if (typeof node === 'string') out.push([where, node, false]);
    else if (Array.isArray(node)) node.forEach((n, i) => walk(n, `${where}[${i}]`));
    else if (node && typeof node === 'object') for (const [k, v] of Object.entries(node)) walk(v, `${where}[${JSON.stringify(k)}]`);
  };
  walk(pkg.exports, 'exports');
  return out;
}

function missingEntryPoints(pkg, present) {
  const missing = [];
  for (const [key, target, legacy] of entryTargets(pkg)) {
    if (key.startsWith('exports') && !target.startsWith('./')) continue;
    const rel = target.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
    if (rel.includes('*')) {
      const re = new RegExp(`^${rel.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.+')}$`);
      if (![...present].some((f) => re.test(f))) missing.push([key, target]);
      continue;
    }
    const candidates = legacy ? [rel, `${rel}.js`, `${rel}.json`, `${rel}.node`, `${rel}/index.js`, `${rel}/index.json`] : [rel];
    if (!candidates.some((c) => present.has(c))) missing.push([key, target]);
  }
  return missing;
}

const DIR_RULES = new Set(['source-map', 'sources-content', 'inline-source-map', 'remote-source-map', 'sensitive-file', 'secret-token', 'bucket-url', 'build-artifact', 'archive-integrity', 'data-file']);
const SKIP_DIRS = new Set(['node_modules']);

function nearestPackageJson(dir) {
  for (let d = dir; ; d = dirname(d)) {
    const p = join(d, 'package.json');
    if (existsSync(p)) return p;
    if (dirname(d) === d) return null;
  }
}

export function checkDirectory(dir, { exclude } = {}) {
  const root = resolve(dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new GuardError(`not a directory: ${root}`);
  const pkgPath = nearestPackageJson(root);
  let json = {};
  if (pkgPath) {
    try {
      json = JSON.parse(readFileSync(pkgPath, 'utf8'));
    } catch (e) {
      throw new GuardError(`${pkgPath} is not valid JSON: ${e.message}`);
    }
  }
  const config = parseConfig(json);
  const findings = [];
  const warnings = [...config.warnings];
  const record = (path, hits) => {
    for (const [rule, detail] of hits) {
      if (!DIR_RULES.has(rule)) continue;
      const allow = config.allow.find((a) => a.rule === rule && a.re.test(path));
      if (allow) allow.used = true;
      findings.push({ rule, path, detail, allowed: !!allow, reason: allow?.reason });
    }
  };
  let count = 0;
  let bytes = 0;
  const walk = (abs) => {
    for (const name of readdirSync(abs).sort()) {
      const full = join(abs, name);
      const rel = relative(root, full).split('\\').join('/');
      const st = lstatSync(full);
      if (exclude && exclude(rel, st.isDirectory())) continue;
      if (st.isSymbolicLink()) { record(rel, [['archive-integrity', 'symlink; the deploy may upload what it points at, which was not scanned']]); continue; }
      if (st.isDirectory()) { if (!SKIP_DIRS.has(name)) walk(full); continue; }
      if (!st.isFile()) continue;
      count++;
      bytes += st.size;
      if (bytes > MAX_UNPACKED_BYTES) throw new GuardError(`${root} holds more than ${MAX_UNPACKED_BYTES} bytes; refusing to scan it`);
      const data = readFileSync(full);
      const hits = [...scanPath(rel), ...scanContent(data)];
      if (isMetafile(rel, data)) hits.push(['build-artifact', 'esbuild metafile']);
      if (isSqlDump(rel, data)) hits.push(['data-file', 'SQL file holding rows']);
      record(rel, hits);
    }
  };
  walk(root);
  for (const a of config.allow) if (!a.used) warnings.push(`unused allow entry: ${a.rule} ${a.path}`);
  return { version: VERSION, kind: 'directory', file: root, package: pkgPath ? `config ${pkgPath}` : 'no package.json config', files: count, unpackedBytes: bytes, pass: findings.every((f) => f.allowed), findings, warnings };
}

const SENSITIVE_NAMES = new Set(['.npmrc', '.git-credentials', '.netrc', '_netrc', '.pypirc', '.dev.vars', 'kubeconfig', '.mcp.json']);
const SQL_ROWS = /^\s*(INSERT\s+INTO|COPY\s+[\w."]+.*FROM\s+stdin)\b|^--\s*(PostgreSQL|MySQL|MariaDB)\s+(database\s+)?dump/im;

// A .sql file is data only when it carries rows: schema migrations ship legitimately.
function isSqlDump(path, data) {
  if (!/\.sql$/i.test(path)) return false;
  return SQL_ROWS.test(data.toString('utf8', 0, Math.min(data.length, 65536)));
}

function scanPath(path) {
  const found = [];
  const segments = path.split('/');
  const dirs = segments.slice(0, -1);
  const base = segments[segments.length - 1];
  if (/\.map$/i.test(base)) found.push(['source-map', '']);
  if (/\.(ts|tsx|mts|cts)$/i.test(base) && !/\.d\.(ts|mts|cts)$/i.test(base)) found.push(['typescript-source', '']);
  if (dirs.includes('src')) found.push(['source-dir', '']);
  if (dirs.some((d) => ['test', 'tests', '__tests__', '__mocks__', '__fixtures__'].includes(d)) || /\.(test|spec)\.[cm]?[jt]sx?$/i.test(base)) found.push(['test-path', '']);
  if ((/^\.env(\..+)?$/.test(base) && !/^\.env\.(example|sample|template)$/.test(base)) || SENSITIVE_NAMES.has(base) || /^\.dev\.vars\./.test(base) || (dirs.includes('.aws') && ['credentials', 'config'].includes(base)) || /\.(jks|keystore)$/i.test(base) || /\.(pem|key|p12|pfx)$/i.test(base) || /^id_(rsa|ed25519|ecdsa)/.test(base) || dirs.includes('.git')
    || /\.tfstate(\.backup)?$/i.test(base) || /\.tfvars$/i.test(base) || (dirs.includes('.kube') && base === 'config') || (dirs.includes('.docker') && base === 'config.json') || dirs.includes('.ssh') || (dirs[dirs.length - 1] === '.claude' && base === 'settings.local.json')) found.push(['sensitive-file', '']);
  if (/\.(sqlite3?|db|dump)$/i.test(base)) found.push(['data-file', '']);
  if (/\.tsbuildinfo$/i.test(base) || dirs.includes('coverage') || dirs.includes('.nyc_output')) found.push(['build-artifact', '']);
  return found;
}

function isMetafile(path, data) {
  if (!/(^|[.-])meta(file)?\.json$/i.test(path.split('/').pop())) return false;
  const text = data.toString('utf8', 0, Math.min(data.length, 4096));
  return /"inputs"\s*:/.test(text) && /"outputs"\s*:/.test(data.toString('utf8'));
}

function scanContent(data) {
  const found = [];
  const text = data.toString('latin1');
  if (/sourcesContent\\?["']?\s*:/.test(text)) found.push(['sources-content', '']);
  const inline = text.match(/sourceMappingURL=data:[a-z][^,;\s]{0,60}/i);
  if (inline) found.push(['inline-source-map', inline[0]]);
  const remote = text.match(/sourceMappingURL=https?:\/\/[^\s'"`)]{1,200}/);
  if (remote) found.push(['remote-source-map', remote[0]]);
  const leakHits = [];
  for (const [kind, re, keep, valid] of SECRET_PATTERNS) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      if (m[0].endsWith('EXAMPLE') || (valid && !valid(m))) continue;
      leakHits.push(keep ? `${kind} ${m[0].slice(0, keep)}... (${m[0].length} chars)` : `${kind} (${m[0].length} chars)`);
    }
  }
  if (leakHits.length) found.push(['secret-token', leakHits.slice(0, 5).join(', ') + (leakHits.length > 5 ? `, +${leakHits.length - 5} more` : '')]);
  const hosts = new Map();
  for (const re of BUCKET_HOSTS) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) hosts.set(m[0].toLowerCase(), (hosts.get(m[0].toLowerCase()) ?? 0) + 1);
  }
  if (hosts.size) {
    const list = [...hosts.entries()].slice(0, 5).map(([h, n]) => (n > 1 ? `${h} (x${n})` : h));
    found.push(['bucket-url', list.join(', ') + (hosts.size > 5 ? `, +${hosts.size - 5} more` : '')]);
  }
  return found;
}

function checkEntryPath(path) {
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path) || path.split(/[\\/]/).includes('..')) {
    throw new GuardError(`the archive has an entry that escapes its root: ${path}`);
  }
}

function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) throw new GuardError('not a valid zip archive (no end of central directory)');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new GuardError('zip64 archives are not supported');
  if (buf.readUInt16LE(eocd + 4) !== 0 || buf.readUInt16LE(eocd + 6) !== 0) throw new GuardError('multi-disk zip archives are not supported');
  if (cdOffset + cdSize > eocd) throw new GuardError('the zip archive is truncated (central directory out of range)');
  const entries = [];
  let off = cdOffset;
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) throw new GuardError(`malformed zip central directory at byte ${off}`);
    const flags = buf.readUInt16LE(off + 8);
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const size = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const mode = buf.readUInt32LE(off + 38) >>> 16;
    const local = buf.readUInt32LE(off + 42);
    const nameAt = off + 46;
    const path = buf.subarray(nameAt, nameAt + nameLen).toString('utf8');
    off += 46 + nameLen + extraLen + commentLen;
    checkEntryPath(path);
    if (flags & 1) throw new GuardError(`encrypted zip entry ${path} cannot be scanned`);
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw new GuardError(`malformed zip local header for ${path}`);
    const localName = buf.subarray(local + 30, local + 30 + buf.readUInt16LE(local + 26));
    const renamed = localName.equals(buf.subarray(nameAt, nameAt + nameLen)) ? undefined : localName.toString('utf8');
    if (path.endsWith('/')) { entries.push({ path, type: '5', size: 0, data: Buffer.alloc(0), linkname: '', renamed }); continue; }
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (start + compSize > buf.length) throw new GuardError(`the zip archive is truncated (${path})`);
    total += size;
    if (total > MAX_UNPACKED_BYTES) throw new GuardError(`the zip archive unpacks to more than ${MAX_UNPACKED_BYTES} bytes; refusing to scan it`);
    const comp = buf.subarray(start, start + compSize);
    let data;
    if (method === 0) data = comp;
    else if (method === 8) {
      try {
        data = inflateRawSync(comp, { maxOutputLength: Math.max(size, 1) });
      } catch (e) {
        throw new GuardError(`cannot inflate zip entry ${path}: ${e.message}`);
      }
    } else throw new GuardError(`zip entry ${path} uses unsupported compression method ${method}`);
    if (data.length !== size) throw new GuardError(`zip entry ${path} inflates to ${data.length} bytes, header says ${size}`);
    const link = (mode & 0o170000) === 0o120000;
    entries.push({ path, type: link ? '2' : '0', size, data: link ? Buffer.alloc(0) : data, linkname: link ? data.toString('utf8') : '', renamed });
  }
  return entries;
}

function isAsar(buf) {
  return buf.length >= 16 && buf.readUInt32LE(0) === 4 && buf.subarray(16, 26).toString('latin1') === '{"files":{';
}

function readAsar(buf, label = 'app.asar') {
  const headerSize = buf.readUInt32LE(4);
  const jsonLen = buf.readUInt32LE(12);
  if (16 + jsonLen > buf.length || 8 + headerSize > buf.length) throw new GuardError(`${label} is truncated (header out of range)`);
  let index;
  try {
    index = JSON.parse(buf.subarray(16, 16 + jsonLen).toString('utf8'));
  } catch (e) {
    throw new GuardError(`${label} has an unreadable index: ${e.message}`);
  }
  const base = 8 + headerSize;
  const entries = [];
  const unpacked = [];
  let total = 0;
  const walk = (node, prefix, depth) => {
    if (depth > 64) throw new GuardError(`${label} nests directories too deeply`);
    for (const [name, meta] of Object.entries(node.files ?? {})) {
      const path = prefix ? `${prefix}/${name}` : name;
      checkEntryPath(path);
      if (name.includes('/') || name.includes('\\')) throw new GuardError(`${label} has an entry name with a path separator: ${path}`);
      if (meta.files) { entries.push({ path, rel: path, type: '5', size: 0, data: Buffer.alloc(0), linkname: '' }); walk(meta, path, depth + 1); continue; }
      if (typeof meta.link === 'string') { entries.push({ path, rel: path, type: '2', size: 0, data: Buffer.alloc(0), linkname: meta.link }); continue; }
      if (meta.unpacked) { unpacked.push(path); continue; }
      const size = Number(meta.size);
      const offset = Number(meta.offset);
      if (!Number.isSafeInteger(size) || !Number.isSafeInteger(offset) || size < 0 || offset < 0) throw new GuardError(`${label} has a malformed entry: ${path}`);
      if (base + offset + size > buf.length) throw new GuardError(`${label} is truncated (${path})`);
      total += size;
      if (total > MAX_UNPACKED_BYTES) throw new GuardError(`${label} holds more than ${MAX_UNPACKED_BYTES} bytes; refusing to scan it`);
      entries.push({ path, rel: path, type: '0', size, data: buf.subarray(base + offset, base + offset + size), linkname: '' });
    }
  };
  walk(index, '', 0);
  return { entries, unpacked };
}

function expandNestedAsar(entries, warnings) {
  const out = [];
  for (const e of entries) {
    out.push(e);
    if (e.type !== '0' || !/\.asar$/i.test(e.rel) || !isAsar(e.data)) continue;
    const inner = readAsar(e.data, e.rel);
    for (const x of inner.entries) out.push({ ...x, path: `${e.rel}/${x.path}`, rel: `${e.rel}/${x.rel}` });
    for (const u of inner.unpacked) warnings.push(`${e.rel}: ${u} is unpacked (app.asar.unpacked) and scanned only if it ships beside the archive`);
  }
  return out;
}

const IMAGE_XDG_DIRS = new Set(['bin', 'lib', 'share', 'state', 'cache']);
const IMAGE_VENDOR_PATHS = /^(etc\/ssl|etc\/pki|usr\/share|usr\/lib|usr\/local\/lib|lib|usr\/local\/share\/ca-certificates)\/|(^|\/)(node_modules|site-packages|dist-packages|vendor)\//;

function readImage(outer) {
  const byPath = new Map(outer.map((e) => [e.path.replace(/^\.\//, ''), e]));
  const json = (path) => {
    const e = byPath.get(path);
    if (!e) throw new GuardError(`image archive is missing ${path}`);
    try {
      return JSON.parse(e.data.toString('utf8'));
    } catch (err) {
      throw new GuardError(`image archive has unreadable ${path}: ${err.message}`);
    }
  };
  let configPath;
  let layerPaths;
  if (byPath.has('manifest.json')) {
    const m = json('manifest.json');
    if (!Array.isArray(m) || !m.length) throw new GuardError('image manifest.json lists no image');
    if (m.length > 1) throw new GuardError('the archive holds several images; save one image per file');
    configPath = m[0].Config;
    layerPaths = m[0].Layers ?? [];
  } else {
    const index = json('index.json');
    const blob = (digest) => `blobs/${String(digest).replace(':', '/')}`;
    const manifests = index.manifests ?? [];
    if (manifests.length !== 1) throw new GuardError(`the OCI index lists ${manifests.length} manifests; export a single-platform image`);
    const manifest = json(blob(manifests[0].digest));
    if (manifest.manifests) throw new GuardError('the OCI index points at a multi-platform index; export a single-platform image');
    configPath = blob(manifest.config?.digest);
    layerPaths = (manifest.layers ?? []).map((l) => blob(l.digest));
  }
  const config = json(configPath);
  const files = [];
  const notes = [];
  const present = new Map();
  let total = 0;
  layerPaths.forEach((lp, i) => {
    const e = byPath.get(lp);
    if (!e) throw new GuardError(`image archive is missing layer ${lp}`);
    const tag = `layer${i + 1}`;
    let tar = e.data;
    if (tar[0] === 0x28 && tar[1] === 0xb5 && tar[2] === 0x2f && tar[3] === 0xfd) { notes.push(`${tag} is zstd-compressed and was not scanned`); return; }
    if (tar[0] === 0x1f && tar[1] === 0x8b) {
      try {
        tar = gunzipSync(tar, { maxOutputLength: Math.max(1, MAX_UNPACKED_BYTES - total) });
      } catch (err) {
        throw new GuardError(`cannot gunzip ${tag}: ${err.message}`);
      }
    }
    total += tar.length;
    if (total > MAX_UNPACKED_BYTES) throw new GuardError(`the image unpacks to more than ${MAX_UNPACKED_BYTES} bytes; refusing to scan it`);
    for (const x of readTar(tar)) {
      const path = x.path.replace(/^\.\//, '').replace(/\/$/, '');
      const base = path.split('/').pop();
      if (base === '.wh..wh..opq') continue;
      if (base.startsWith('.wh.')) {
        const gone = [...path.split('/').slice(0, -1), base.slice(4)].join('/');
        for (const [p, f] of present) if (p === gone || p.startsWith(`${gone}/`)) { f.deletedIn = tag; present.delete(p); }
        continue;
      }
      if (x.type !== '0' && x.type !== '7') continue;
      const f = { path: `${tag}/${path}`, inner: path, size: x.size, data: x.data, layer: tag };
      files.push(f);
      present.set(path, f);
    }
  });
  const envEntries = config.config?.Env ?? [];
  const history = (config.history ?? []).map((h) => h.created_by ?? '').filter(Boolean);
  if (envEntries.length) files.push({ path: 'config/Env', inner: 'config/Env', size: 0, data: Buffer.from(envEntries.join('\n')), layer: 'config' });
  if (history.length) files.push({ path: 'config/history', inner: 'config/history', size: 0, data: Buffer.from(history.join('\n')), layer: 'config' });
  const flaggedVars = envEntries.filter((kv) => /^[A-Z0-9_]*(SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY)[A-Z0-9_]*=.+/.test(kv)).map((kv) => kv.split('=')[0]);
  if (flaggedVars.length) notes.push(`image config sets credential-looking env vars: ${flaggedVars.join(', ')}; anyone who pulls the image can read their values`);
  return { files, notes, name: config.config?.Labels?.['org.opencontainers.image.title'] ?? 'container image' };
}

function isAppleDouble(e) {
  if (e.type !== '0' || !basename(e.path).startsWith('._')) return false;
  const data = e.data;
  if (data.length < 26 || data.readUInt32BE(0) !== 0x00051607 || data.readUInt32BE(4) !== 0x00020000) return false;
  const end = 26 + 12 * data.readUInt16BE(24);
  if (end === 26 || end > data.length) return false;
  for (let i = 26; i < end; i += 12) {
    const offset = data.readUInt32BE(i + 4);
    const size = data.readUInt32BE(i + 8);
    if (data.readUInt32BE(i) === 1 || (size && (offset < end || offset + size > data.length))) return false;
  }
  return !scanContent(data).length;
}

function openTarball(file) {
  const raw = Buffer.isBuffer(file) ? file : readFileSync(file);
  if (isAsar(raw)) {
    const { entries, unpacked } = readAsar(raw, Buffer.isBuffer(file) ? 'app.asar' : basename(file));
    const files = entries.filter((e) => e.type === '0').map((e) => ({ path: e.rel, size: e.size, data: e.data }));
    return { raw, entries, files, kind: 'asar', format: 'asar', notes: unpacked.map((u) => `${u} is unpacked (app.asar.unpacked) and not inside this archive; check that directory with check-dir`) };
  }
  if (raw.length >= 4 && raw.readUInt32LE(0) === 0x04034b50 || raw.length >= 22 && raw.readUInt32LE(raw.length - 22) === 0x06054b50) {
    const all = readZip(raw);
    if (!all.length) throw new GuardError('the zip archive is empty');
    const names = new Set(all.map((e) => e.path));
    const vsix = names.has('extension/package.json') && (names.has('extension.vsixmanifest') || names.has('[Content_Types].xml'));
    const notes = [];
    const appEntries = all.map((e) => ({ ...e, path: e.path.split('/').filter((part) => part && part !== '.').join('/') }));
    const plists = appEntries.filter((e) => e.type === '0').map((e) => e.path);
    const bareApp = plists.some((path) => /^Contents\/Info\.plist$/i.test(path));
    const appRoots = new Set(plists.filter((path) => !path.startsWith('__MACOSX/')).map((path) => /^((?:[^/]+\/)*[^/]+\.app)\/Contents\/Info\.plist$/i.exec(path)?.[1]).filter(Boolean));
    const macapp = bareApp || appRoots.size > 0;
    const appPrefix = (path) => {
      let root;
      for (let end = path.length; end > 0; end = path.lastIndexOf('/', end - 1)) {
        const prefix = path.slice(0, end);
        if (appRoots.has(prefix)) root = prefix;
      }
      return root;
    };
    const roots = macapp ? [...appRoots].filter((root) => appPrefix(root) === root) : [];
    let stripRoot = !bareApp && roots.length === 1 ? roots[0] : undefined;
    if (stripRoot) {
      const prefix = `${stripRoot}/`;
      const paths = new Set(appEntries.map((e) => e.path));
      if (appEntries.some((e) => e.path.startsWith(prefix) && paths.has(e.path.slice(prefix.length)))) stripRoot = undefined;
    }
    const entries = expandNestedAsar(macapp
      ? appEntries.filter((e) => e.renamed !== undefined || (!isAppleDouble(e) && !(e.type === '5' && e.path === stripRoot))).map((e) => ({
        ...e,
        rel: stripRoot && e.path.startsWith(`${stripRoot}/`) ? e.path.slice(stripRoot.length + 1) : e.path,
        bundleRoot: appPrefix(e.path) ?? (bareApp ? '' : undefined),
      }))
      : vsix
        ? all.filter((e) => e.path.startsWith('extension/') || e.renamed !== undefined).map((e) => ({ ...e, rel: e.path.startsWith('extension/') ? e.path.slice(10) : e.path })).filter((e) => e.rel)
        : all.map((e) => ({ ...e, rel: e.path.replace(/\/$/, '') })), notes);
    const files = entries.filter((e) => e.type === '0').map((e) => ({ path: e.rel, size: e.size, data: e.data }));
    const nupkg = [...names].some((n) => !n.includes('/') && n.endsWith('.nuspec'));
    const wheel = [...names].some((n) => /^[^/]+\.dist-info\/WHEEL$/.test(n));
    const kind = macapp ? 'macapp' : vsix ? 'vsix' : wheel ? 'wheel' : nupkg ? 'nupkg' : names.has('META-INF/MANIFEST.MF') ? 'jar' : names.has('manifest.json') ? 'webext' : 'generic';
    const symbols = !Buffer.isBuffer(file) && /\.(snupkg|symbols\.nupkg)$/i.test(file);
    if (nupkg && !symbols && [...names].some((n) => n.startsWith('src/'))) {
      notes.push('the package carries a src/ directory; that is normal only for a symbols package (.snupkg), check that sources were meant to ship');
    }
    return { raw, entries, files, kind, format: 'zip', notes };
  }
  let tar;
  try {
    tar = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw, { maxOutputLength: MAX_UNPACKED_BYTES }) : raw;
  } catch (e) {
    if (e.code === 'ERR_BUFFER_TOO_LARGE' || e instanceof RangeError) throw new GuardError(`${file} unpacks to more than ${MAX_UNPACKED_BYTES} bytes; refusing to scan it`);
    throw new GuardError(`cannot gunzip ${file}: ${e.message}`);
  }
  const outer = readTar(tar);
  const outerNames = new Set(outer.map((e) => e.path.replace(/^\.\//, '')));
  if ((outerNames.has('manifest.json') && [...outerNames].some((n) => /(^|\/)layer\.tar$|^blobs\//.test(n))) || (outerNames.has('oci-layout') && outerNames.has('index.json'))) {
    const img = readImage(outer);
    return { raw, entries: [], files: img.files, kind: 'image', format: 'image', notes: img.notes, imageName: img.name };
  }
  if (outer.some((e) => e.path === 'data.tar.gz') && outer.some((e) => e.path === 'metadata.gz')) {
    const data = outer.find((e) => e.path === 'data.tar.gz');
    let inner;
    try {
      inner = gunzipSync(data.data, { maxOutputLength: MAX_UNPACKED_BYTES });
    } catch (e) {
      throw new GuardError(`cannot gunzip the gem's data.tar.gz: ${e.message}`);
    }
    const entries = readTar(inner).map((e) => ({ ...e, rel: e.path.replace(/^\.\//, '') }));
    const files = entries.filter((e) => e.type === '0' || e.type === '7').map((e) => ({ path: e.rel, size: e.size, data: e.data }));
    return { raw, entries, files, kind: 'gem', format: 'gem' };
  }
  const entries = outer.map((e) => ({ ...e, rel: stripRoot(e.path) }));
  if (!entries.length) throw new GuardError('the tarball is empty');
  const files = entries
    .filter((e) => e.type === '0' || e.type === '7')
    .map((e) => ({ path: e.rel, size: e.size, data: e.data }));
  const has = (p) => files.some((f) => f.path === p);
  const kind = has('PKG-INFO') && (has('pyproject.toml') || has('setup.py') || has('setup.cfg')) ? 'sdist'
    : has('Cargo.toml') && (has('Cargo.toml.orig') || has('.cargo_vcs_info.json')) ? 'crate'
    : has('Chart.yaml') && !has('package.json') ? 'helm'
    : has('package.json') ? 'npm' : 'generic';
  if (kind === 'helm') return { raw, ...expandSubcharts(entries), kind, format: 'tar' };
  return { raw, entries, files, kind, format: 'tar' };
}

function expandSubcharts(entries, depth = 0) {
  const out = [];
  const expanded = new Set();
  const notes = [];
  for (const e of entries) {
    out.push(e);
    if (e.type !== '0' || !/(^|\/)charts\/[^/]+\.tgz$/.test(e.rel) || depth >= 4) continue;
    let inner;
    try {
      inner = readTar(gunzipSync(e.data, { maxOutputLength: MAX_UNPACKED_BYTES }));
    } catch (err) {
      notes.push(`subchart ${e.rel} could not be opened (${err.message}) and was not scanned; helm will refuse it too`);
      continue;
    }
    expanded.add(e.rel);
    const nested = expandSubcharts(inner.map((x) => ({ ...x, rel: stripRoot(x.path) })), depth + 1);
    for (const x of nested.entries) out.push({ ...x, rel: `${e.rel}/${x.rel}` });
    for (const p of nested.expanded) expanded.add(`${e.rel}/${p}`);
    notes.push(...nested.notes);
  }
  const files = out.filter((e) => e.type === '0' || e.type === '7').map((e) => ({ path: e.rel, size: e.size, data: e.data }));
  return { entries: out, files, expanded, notes };
}

const HELM_SECRET_KEY = /^[\w.-]*(password|passwd|secret|token|apikey|api_key|privatekey|private_key|accesskey|access_key|credentials)[\w.-]*$/i;
const HELM_REFERENCE_KEY = /^existing|(name|ref|file|path|mount|enabled|create|ttl|expiry|expiration|length|url|endpoint|key(ref)?|annotations|labels)$/i;

function chartField(files, field) {
  const text = files.findLast((f) => f.path === 'Chart.yaml')?.data.toString('utf8') ?? '';
  const m = new RegExp(`^${field}:\\s*["']?([^"'\\s#]+)`, 'm').exec(text);
  return m?.[1];
}

function valuesSecrets(data) {
  const hits = [];
  data.toString('utf8').split(/\r?\n/).forEach((line, i) => {
    const m = /^\s*(?:-\s+)?([\w.-]+)\s*:\s*(.*?)\s*$/.exec(line);
    if (!m || !HELM_SECRET_KEY.test(m[1])) return;
    const field = m[1];
    if (HELM_REFERENCE_KEY.test(field) && !/^(secret|access)_?key$/i.test(field) && !/^api_?key$/i.test(field)) return;
    const value = m[2].replace(/\s+#.*$/, '').replace(/^(["'])(.*)\1$/, '$2');
    if (!value || /^(~|null|true|false|yes|no|\{\}|\[\]|[|>][-+]?\d*)$/i.test(value) || /^[&*!{]/.test(value) || /^\d+(\.\d+)?$/.test(value) || value.includes('{{')) return;
    hits.push(`line ${i + 1}: ${field} has a literal value (${value.length} chars)`);
  });
  return hits;
}

const KIND_RULES = {
  vsix: new Set(Object.keys(RULES).filter((r) => r !== 'lifecycle-script' && r !== 'publish-intent')),
  webext: new Set([...DIR_RULES, 'typescript-source', 'source-dir', 'test-path', 'file-size']),
  asar: new Set([...DIR_RULES, 'typescript-source', 'test-path']),
  macapp: new Set([...DIR_RULES, 'typescript-source', 'native-debug-info']),
  generic: DIR_RULES,
  nupkg: DIR_RULES,
  jar: DIR_RULES,
  gem: DIR_RULES,
  image: new Set(['sensitive-file', 'secret-token']),
  helm: DIR_RULES,
  wheel: new Set([...DIR_RULES, 'file-size', 'entry-point', 'native-debug-info', 'wheel-record', 'vcs-dir', 'test-path']),
  sdist: new Set([...DIR_RULES, 'file-size', 'vcs-dir']),
  crate: new Set([...DIR_RULES, 'file-size', 'vcs-dir']),
};
const BROAD_HOSTS = new Set(['<all_urls>', '*://*/*', 'http://*/*', 'https://*/*', '*://*/', 'http://*/', 'https://*/']);

function webextWarnings(files) {
  const f = files.findLast((x) => x.path === 'manifest.json');
  let m;
  try {
    m = JSON.parse(f.data.toString('utf8'));
  } catch {
    return [{ name: undefined, version: undefined }, ['manifest.json is not valid JSON']];
  }
  const hosts = [...(m.host_permissions ?? []), ...(m.permissions ?? []), ...(m.optional_host_permissions ?? []), ...(m.content_scripts ?? []).flatMap((c) => c?.matches ?? [])];
  const broad = [...new Set(hosts.filter((h) => typeof h === 'string' && BROAD_HOSTS.has(h)))];
  return [m, broad.length ? [`manifest.json requests broad host access (${broad.join(', ')}); stores review this closely, narrow it if you can`] : []];
}

const SWEPT_DIRS = new Set(['.hg', '.svn', '.venv', 'venv', '.tox', '.nox', '.mypy_cache', '.pytest_cache', '.ruff_cache', 'node_modules', '__pypackages__']);
const normPyName = (n) => String(n ?? '').toLowerCase().replace(/[-_.]+/g, '_');

function pkgInfoField(text, field) {
  const m = new RegExp(`^${field}:\\s*(.+)$`, 'mi').exec(text);
  return m ? m[1].trim() : undefined;
}

function tomlConfig(text, table, where) {
  const raw = readTomlTable(text, table, where);
  return parseConfig(Object.keys(raw).length ? { shipsafe: raw } : {});
}

function wheelConfig(file, distName) {
  if (Buffer.isBuffer(file)) return { config: parseConfig({}), note: 'no pyproject.toml for a downloaded wheel; strict defaults apply' };
  for (let d = dirname(resolve(file)); ; d = dirname(d)) {
    const p = join(d, 'pyproject.toml');
    if (existsSync(p)) {
      const text = readFileSync(p, 'utf8');
      if (normPyName(readTomlTable(text, 'project', p).name) === distName) return { config: tomlConfig(text, 'tool.shipsafe', p), source: p };
    }
    if (dirname(d) === d) break;
  }
  return { config: parseConfig({}), note: `no pyproject.toml whose [project].name matches ${distName} was found at or above the wheel; strict defaults apply` };
}

function ecosystemSetup(kind, files, file) {
  const text = (p) => files.findLast((f) => f.path === p)?.data.toString('utf8') ?? '';
  if (kind === 'sdist') {
    const info = text('PKG-INFO');
    const config = files.some((f) => f.path === 'pyproject.toml') ? tomlConfig(text('pyproject.toml'), 'tool.shipsafe', 'pyproject.toml') : parseConfig({});
    return { config, name: pkgInfoField(info, 'Name'), version: pkgInfoField(info, 'Version'), notes: [] };
  }
  if (kind === 'crate') {
    const cargo = text('Cargo.toml');
    const pkg = readTomlTable(cargo, 'package', 'Cargo.toml');
    return { config: tomlConfig(cargo, 'package.metadata.shipsafe', 'Cargo.toml'), name: pkg.name, version: pkg.version, notes: [] };
  }
  const distInfo = files.map((f) => f.path.split('/')[0]).find((d) => d.endsWith('.dist-info'));
  const meta = text(`${distInfo}/METADATA`);
  const name = pkgInfoField(meta, 'Name');
  const { config, note, source } = wheelConfig(file, normPyName(name));
  return { config, name, version: pkgInfoField(meta, 'Version'), distInfo, notes: note ? [note] : [], source };
}

function wheelChecks(files, distInfo, record, warnings) {
  const present = new Map(files.map((f) => [f.path, f]));
  const recordPath = `${distInfo}/RECORD`;
  const recordFile = present.get(recordPath);
  const problems = [];
  if (!recordFile) problems.push('RECORD is missing');
  else {
    const listed = new Set();
    for (const line of recordFile.data.toString('utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      const cols = [];
      let cur = '';
      let quoted = false;
      for (const ch of line) {
        if (ch === '"') quoted = !quoted;
        else if (ch === ',' && !quoted) { cols.push(cur); cur = ''; } else cur += ch;
      }
      cols.push(cur);
      const [path, hash] = cols;
      listed.add(path);
      if (/(^|\/)RECORD(\.jws|\.p7s)?$/.test(path)) continue;
      const f = present.get(path);
      if (!f) { problems.push(`${path} is listed but not in the wheel`); continue; }
      if (hash?.startsWith('sha256=')) {
        const got = createHash('sha256').update(f.data).digest('base64url');
        if (got !== hash.slice(7)) problems.push(`${path} does not match its RECORD hash`);
      }
    }
    for (const p of present.keys()) if (!listed.has(p) && !/(^|\/)RECORD(\.jws|\.p7s)?$/.test(p)) problems.push(`${p} ships but is not in RECORD`);
  }
  for (const p of problems.slice(0, 10)) record(recordPath, [['wheel-record', p]]);
  const eps = present.get(`${distInfo}/entry_points.txt`)?.data.toString('utf8') ?? '';
  let section = '';
  const modPaths = (mod) => {
    const base = mod.replace(/\./g, '/');
    const roots = ['', ...[...new Set(files.map((f) => /^[^/]+\.data\/(purelib|platlib)\//.exec(f.path)?.[0]).filter(Boolean))]];
    return roots.some((r) => present.has(`${r}${base}.py`) || present.has(`${r}${base}/__init__.py`) || files.some((f) => f.path.startsWith(`${r}${base}.`) && /\.(so|pyd)$/.test(f.path)));
  };
  for (const line of eps.split(/\r?\n/)) {
    const h = /^\[(.+)\]$/.exec(line.trim());
    if (h) { section = h[1]; continue; }
    const m = /^\s*([^=\s]+)\s*=\s*([A-Za-z0-9_.]+)\s*(:|$)/.exec(line);
    if (m && (section === 'console_scripts' || section === 'gui_scripts') && !modPaths(m[2])) {
      record(`${distInfo}/entry_points.txt#${m[1]}`, [['entry-point', `module ${m[2]} is not in the wheel`]]);
    }
  }
  const pyc = files.filter((f) => /(^|\/)__pycache__\/|\.pyc$/.test(f.path)).length;
  if (pyc) warnings.push(`${pyc} compiled .pyc file(s) ship; they carry the builder's absolute source paths`);
  for (const f of files) {
    if (/\.(so|pyd|dylib)$/i.test(f.path) && (f.data.includes('.debug_info') || f.data.includes('__debug_info'))) warnings.push(`${f.path} carries debug sections (unstripped); strip it unless symbols are meant to ship`);
  }
}

const applePathKey = (path) => path.normalize('NFC').toLowerCase();
const MAC_DEBUG_PATH = /\.pdb$|\.dsym(?:\/|$)/i;

function linkStaysInBundle(e, links) {
  if (e.path === e.bundleRoot || links.get(applePathKey(e.path)) === null) return false;
  const resolved = e.bundleRoot ? e.bundleRoot.split('/') : [];
  const depth = resolved.length;
  const pending = [];
  const pushTarget = (target) => {
    if (!target || target.length > 4096 || /^(?:\/|[A-Za-z]:)|[\\\0]/.test(target)) return false;
    pending.push(...target.split('/').reverse());
    return true;
  };
  if (!pushTarget(e.linkname)) return false;
  pending.push(...e.path.split('/').slice(depth, -1).reverse());
  let followed = 0;
  while (pending.length) {
    const seg = pending.pop();
    if (seg === '..') {
      if (resolved.length <= depth) return false;
      resolved.pop();
    } else if (seg && seg !== '.') {
      resolved.push(seg);
      const target = links.get(applePathKey(resolved.join('/')));
      if (target === undefined) continue;
      if (++followed > 40 || !pushTarget(target)) return false;
      resolved.pop();
    }
  }
  return true;
}

export function checkTarball(file, label, { asset = false } = {}) {
  const { raw, entries, files, kind, format, notes = [], imageName, expanded } = openTarball(file);
  const sha256 = createHash('sha256').update(raw).digest('hex');
  if (kind === 'generic' && format === 'tar' && !asset) loadConfig(files);
  const allowed = KIND_RULES[kind];
  const eco = ['wheel', 'sdist', 'crate'].includes(kind) ? ecosystemSetup(kind, files, file) : null;
  const config = eco ? eco.config : kind === 'npm' || kind === 'vsix' ? loadConfig(files) : parseConfig({});
  const [webext, extWarnings] = kind === 'webext' ? webextWarnings(files) : [null, []];
  const findings = [];
  const warnings = [...config.warnings, ...extWarnings, ...notes, ...(eco?.notes ?? [])];
  const integrity = new Map();
  const note = (path, detail) => { if (!integrity.has(path)) integrity.set(path, detail); };
  const bundleLinks = new Map();
  if (kind === 'macapp') {
    for (const e of entries) {
      if (e.type !== '2' || e.bundleRoot === undefined) continue;
      const key = applePathKey(e.path);
      bundleLinks.set(key, bundleLinks.has(key) ? null : e.linkname);
    }
  }
  for (const e of entries) {
    const path = e.rel;
    if (e.renamed !== undefined) note(path, `the zip names this entry ${JSON.stringify(e.renamed)} in its local header; an unzip tool may write it under that name`);
    if (e.type === '2' && e.bundleRoot !== undefined && linkStaysInBundle(e, bundleLinks)) continue;
    if (e.type === '1' || e.type === '2') note(path, `${e.type === '2' ? 'symlink' : 'hardlink'} to ${e.linkname}; the gate cannot scan what it points at`);
    else if (e.type === '3' || e.type === '4' || e.type === '6') note(path, 'device or fifo entry');
    else if (!['0', '7', '5'].includes(e.type)) note(path, `unknown tar entry type ${JSON.stringify(e.type)}`);
  }
  const localDirs = new Set();
  const seen = new Set();
  for (const f of files) {
    if (seen.has(f.path)) note(f.path, 'duplicate path; the last copy wins on install, every copy was scanned');
    seen.add(f.path);
  }
  const record = (path, hits) => {
    for (const [rule, detail] of hits) {
      if (allowed && !allowed.has(rule)) continue;
      const allow = config.allow.find((a) => a.rule === rule && a.re.test(path));
      if (allow) allow.used = true;
      findings.push({ rule, path, detail, allowed: !!allow, reason: allow?.reason });
    }
  };
  for (const [path, detail] of integrity) record(path, [['archive-integrity', detail]]);
  if (kind === 'macapp') {
    for (const e of entries) {
      if (e.type !== '2' || e.bundleRoot === undefined) continue;
      record(e.rel, scanPath(e.rel));
      if (MAC_DEBUG_PATH.test(e.rel)) record(e.rel, [['native-debug-info', 'debug symbols map the binary back to source paths and sometimes source']]);
    }
  }
  for (const name of INSTALL_SCRIPTS) {
    if (typeof config.scripts[name] === 'string') record(`package.json#${name}`, [['lifecycle-script', config.scripts[name].slice(0, 120)]]);
  }
  if (config.private) record('package.json#private', [['publish-intent', '"private": true; npm refuses it, other managers may not']]);
  if (isPrerelease(config.version) && config.publishConfig.tag === 'latest') {
    record('package.json#publishConfig.tag', [['publish-intent', `prerelease ${config.version} pinned to the latest dist-tag`]]);
  } else if (isPrerelease(config.version) && !config.publishConfig.tag) {
    warnings.push(`prerelease ${config.version} goes to the latest dist-tag unless you publish with --tag <name>`);
  }
  if (kind === 'wheel') wheelChecks(files, eco.distInfo, record, warnings);
  if (eco) {
    const swept = new Set();
    for (const f of files) {
      const segs = f.path.split('/');
      const hit = segs.slice(0, -1).find((d) => SWEPT_DIRS.has(d)) ?? (kind === 'crate' && segs[0] === 'target' ? 'target' : null);
      if (hit) {
        const dir = segs.slice(0, segs.indexOf(hit) + 1).join('/');
        if (!swept.has(dir)) { swept.add(dir); record(`${dir}/`, [['vcs-dir', `${hit}/ ships (${files.filter((x) => x.path.startsWith(`${dir}/`)).length} files)`]]); }
      }
    }
  }
  const present = new Set(files.map((f) => f.path));
  for (const [field, target] of missingEntryPoints(config.pkg, present)) record(`package.json#${field}`, [['entry-point', `${target} is not in the tarball`]]);
  if (!config.scripts.install && !config.scripts.preinstall && files.some((f) => f.path === 'binding.gyp')) {
    record('package.json#install', [['lifecycle-script', 'implicit `node-gyp rebuild` because binding.gyp ships']]);
  }
  let unpackedBytes = 0;
  for (const f of files) {
    unpackedBytes += f.size;
    let hits = [...scanPath(f.inner ?? f.path), ...scanContent(f.data)];
    if (kind === 'wheel') {
      const top = f.path.split('/')[0];
      if (hits.some(([rule]) => rule === 'test-path') && top !== 'tests' && top !== 'test') warnings.push(`test module ${f.path} ships inside a package; fine if intended`);
      hits = hits.filter(([rule]) => rule !== 'test-path' || top === 'tests' || top === 'test');
      if (/\.pdb$/i.test(f.path) || f.path.split('/').some((seg) => /\.dSYM$/i.test(seg))) hits.push(['native-debug-info', 'debug symbols map the binary back to source paths and sometimes source']);
    }
    if (kind === 'macapp' && MAC_DEBUG_PATH.test(f.path)) hits.push(['native-debug-info', 'debug symbols map the binary back to source paths and sometimes source']);
    if (kind === 'image') {
      if (IMAGE_VENDOR_PATHS.test(f.inner)) hits = hits.filter(([rule]) => rule !== 'sensitive-file');
      const segs = f.inner.split('/');
      const localAt = segs.slice(0, -1).indexOf('.local');
      const xdgDir = localAt !== -1 && localAt + 2 < segs.length && IMAGE_XDG_DIRS.has(segs[localAt + 1]);
      const localDir = localAt === -1 || IMAGE_VENDOR_PATHS.test(f.inner) || xdgDir ? null : `${f.layer}/${segs.slice(0, localAt + 1).join('/')}`;
      if (localDir && !localDirs.has(localDir)) {
        localDirs.add(localDir);
        const count = files.filter((x) => x.layer === f.layer && x.inner.startsWith(`${segs.slice(0, localAt + 1).join('/')}/`)).length;
        hits.push(['sensitive-file', `.local/ holds local credentials and notes (${count} file${count === 1 ? '' : 's'} in this layer)`]);
      }
      if (f.deletedIn) hits = hits.map(([rule, detail]) => [rule, `${detail ? `${detail}; ` : ''}deleted in ${f.deletedIn} but still readable in ${f.layer}`]);
    }
    if (kind === 'helm' && /(^|\/)values[^/]*\.ya?ml$/i.test(f.path)) {
      const found = valuesSecrets(f.data);
      if (found.length) hits.push(['secret-token', `${found.slice(0, 5).join(', ')}${found.length > 5 ? `, +${found.length - 5} more` : ''}; pass credentials with --set or an existing Secret instead`]);
    }
    if (kind !== 'image' && !expanded?.has(f.path) && NESTED_ARCHIVE.test(f.path) && !(/\.asar$/i.test(f.path) && isAsar(f.data))) warnings.push(`nested archive ${f.path} was not scanned inside`);
    if (isMetafile(f.path, f.data)) hits.push(['build-artifact', 'esbuild metafile']);
    if (isSqlDump(f.path, f.data)) hits.push(['data-file', 'SQL file holding rows']);
    if (f.size > config.maxFileBytes) hits.push(['file-size', `${f.size} bytes > ${config.maxFileBytes}`]);
    record(f.path, hits);
  }
  for (const a of config.allow) if (!a.used) warnings.push(`unused allow entry: ${a.rule} ${a.path}`);
  const report = {
    version: VERSION,
    file: label ?? resolve(file),
    kind,
    package: eco ? `${eco.name}@${eco.version} (${kind})` : kind === 'image' ? imageName : kind === 'helm' ? `${chartField(files, 'name')}@${chartField(files, 'version')} (Helm chart)` : kind === 'asar' ? 'Electron asar archive' : kind === 'macapp' ? 'macOS app bundle' : kind === 'nupkg' ? 'NuGet package' : kind === 'jar' ? 'Java archive' : kind === 'gem' ? 'Ruby gem' : kind === 'webext' ? `${webext.name}@${webext.version} (browser extension)` : kind === 'generic' ? 'archive without a package manifest' : `${config.name}@${config.version}${kind === 'vsix' ? ' (vsix)' : ''}`,
    manifest: { name: config.name, version: config.version, private: config.private, publishConfig: config.publishConfig },
    sha256,
    files: files.length,
    unpackedBytes,
    pass: findings.every((f) => f.allowed),
    findings,
    warnings,
  };
  Object.defineProperty(report, 'inventory', { value: files.map((f) => ({ path: f.path, size: f.size })), enumerable: false });
  return report;
}

const FORMATS = ['text', 'json', 'sarif', 'markdown'];
const REPO_URL = 'https://github.com/cyberinecore/cc-release-guard';

const mdCell = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

function toSarif(reports) {
  const results = [];
  const used = new Set();
  for (const r of reports) {
    if (r.error) {
      used.add('tarball-error');
      results.push({ ruleId: 'tarball-error', level: 'error', message: { text: `${r.file}: ${r.error}` }, locations: [{ physicalLocation: { artifactLocation: { uri: basename(r.file) } } }] });
      continue;
    }
    for (const f of r.findings) {
      used.add(f.rule);
      const uri = f.path.split('#')[0];
      const text = `${f.rule} in ${r.package}: ${f.path}${f.detail ? ` (${f.detail})` : ''}. ${RULES[f.rule]}.`;
      const result = {
        ruleId: f.rule,
        level: 'error',
        message: { text },
        locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: 1 } } }],
        partialFingerprints: { shipsafeFinding: createHash('sha256').update(`${r.package.replace(/@[^@]*$/, '')}|${f.rule}|${f.path}`).digest('hex').slice(0, 32) },
        properties: { tarball: r.file, package: r.package, sha256: r.sha256 },
      };
      if (f.allowed) result.suppressions = [{ kind: 'external', justification: f.reason }];
      results.push(result);
    }
  }
  const descriptions = { ...RULES, 'tarball-error': 'the tarball could not be read or its config is invalid' };
  const rules = [...used].sort().map((id) => ({ id, name: id, shortDescription: { text: descriptions[id] }, defaultConfiguration: { level: 'error' }, helpUri: `${REPO_URL}#rules` }));
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{ tool: { driver: { name: 'shipsafe', version: VERSION, informationUri: REPO_URL, rules } }, results }],
  };
}

function checkMarkdown(r) {
  if (r.error) return `### shipsafe: ERROR \`${basename(r.file)}\`\n\n${mdCell(r.error)}`;
  const lines = [
    `### shipsafe: ${r.pass ? 'PASS' : 'FAIL'} \`${r.package}\``,
    '',
    r.kind === 'directory' ? `\`${r.file}\` · ${r.files} files · ${r.unpackedBytes} bytes` : `\`${basename(r.file)}\` · sha256 \`${r.sha256}\` · ${r.files} files · ${r.unpackedBytes} bytes unpacked`,
  ];
  if (r.findings.length) {
    lines.push('', '| result | rule | path | detail |', '|---|---|---|---|');
    for (const f of r.findings) lines.push(`| ${f.allowed ? 'allowed' : '**FAIL**'} | \`${f.rule}\` | \`${mdCell(f.path)}\` | ${mdCell(f.allowed ? `${f.detail ? `${f.detail}; ` : ''}exception: ${f.reason}` : f.detail)} |`);
  }
  if (r.warnings.length) lines.push('', ...r.warnings.map((w) => `- warning: ${mdCell(w)}`));
  if (r.inventory) {
    lines.push('', `<details><summary>File inventory (${r.inventory.length})</summary>`, '', '| path | bytes |', '|---|---|');
    for (const f of r.inventory) lines.push(`| \`${mdCell(f.path)}\` | ${f.size} |`);
    lines.push('', '</details>');
  }
  return lines.join('\n');
}

function diffMarkdown(d) {
  const lines = [`### shipsafe diff: \`${d.new}\` vs \`${d.old ?? 'nothing'}\``, ''];
  if (!d.old) return [...lines, `No baseline: nothing published to compare against (${mdCell(d.source)}).`].join('\n');
  lines.push(`${d.added.length} added · ${d.removed.length} removed · ${d.grown.length} grown · ${d.risks.length} risk label(s)`);
  if (d.risks.length) {
    lines.push('', '| risk | detail |', '|---|---|');
    for (const r of d.risks) lines.push(`| \`${r.label}\` | ${mdCell(r.detail)} |`);
  }
  const changes = [...d.added.map((f) => ['added', f.path, `${f.size}`]), ...d.removed.map((f) => ['removed', f.path, `${f.size}`]), ...d.grown.map((f) => ['grown', f.path, `${f.from} -> ${f.to}`])];
  if (changes.length) {
    lines.push('', `<details><summary>File changes (${changes.length})</summary>`, '', '| change | path | bytes |', '|---|---|---|');
    for (const [c, p, b] of changes) lines.push(`| ${c} | \`${mdCell(p)}\` | ${b} |`);
    lines.push('', '</details>');
  }
  return lines.join('\n');
}

const DEFAULT_REGISTRY = 'https://registry.npmjs.org';

async function fetchPackument(registry, name, full = false) {
  const url = `${registry}/${name.replace('/', '%2f')}`;
  const accept = full ? 'application/json' : 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8';
  let res;
  try {
    res = await fetch(url, { headers: { accept }, signal: AbortSignal.timeout(30000) });
  } catch (e) {
    throw new GuardError(`cannot reach ${registry}: ${e.cause?.code ?? e.message}`);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new GuardError(`${registry} answered HTTP ${res.status} for ${name}`);
  try {
    return await res.json();
  } catch {
    throw new GuardError(`${registry} returned a packument that is not JSON`);
  }
}

async function fetchJson(url, what) {
  let res;
  try {
    res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
  } catch (e) {
    throw new GuardError(`cannot reach ${new URL(url).origin}: ${e.cause?.code ?? e.message}`);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new GuardError(`${what} answered HTTP ${res.status}`);
  return res.text();
}

function crateIndexPath(name) {
  const n = name.toLowerCase();
  if (n.length <= 2) return `${n.length}/${n}`;
  if (n.length === 3) return `3/${n[0]}/${n}`;
  return `${n.slice(0, 2)}/${n.slice(2, 4)}/${n}`;
}

async function verifyEcosystem(file, opened, registryFlag) {
  const eco = ecosystemSetup(opened.kind, opened.files, file);
  if (!eco.name || !eco.version) throw new GuardError(`the ${opened.kind} carries no name and version`);
  const sha256 = createHash('sha256').update(opened.raw).digest('hex');
  const base = { version: VERSION, file: resolve(file), package: `${eco.name}@${eco.version}`, integrity: `sha256-${sha256}` };
  if (opened.kind === 'crate') {
    const registry = String(registryFlag ?? 'https://index.crates.io').replace(/\/+$/, '');
    const text = await fetchJson(`${registry}/${crateIndexPath(eco.name)}`, 'the crates index');
    const line = (text ?? '').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((e) => e?.vers === eco.version);
    if (!line) return { ...base, registry, published: null, match: false, reason: `${eco.name}@${eco.version} is not in the index at ${registry}` };
    const match = line.cksum === sha256;
    return { ...base, registry, published: `sha256-${line.cksum}`, match, reason: match ? 'the index checksum matches this file' : 'the index lists a different checksum; cargo publish re-packaged the tree, so a mismatch is expected unless this is the file cargo uploaded' };
  }
  const registry = String(registryFlag ?? 'https://pypi.org').replace(/\/+$/, '');
  const text = await fetchJson(`${registry}/pypi/${encodeURIComponent(eco.name)}/${encodeURIComponent(eco.version)}/json`, 'the PyPI JSON API');
  let doc = null;
  try {
    doc = text ? JSON.parse(text) : null;
  } catch {
    throw new GuardError('the PyPI JSON API returned something that is not JSON');
  }
  const entry = doc?.urls?.find((u) => u.filename === basename(file));
  if (!entry) return { ...base, registry, published: null, match: false, reason: `${basename(file)} is not among the files of ${eco.name} ${eco.version} on ${registry}` };
  const match = entry.digests?.sha256 === sha256;
  return { ...base, registry, published: `sha256-${entry.digests?.sha256}`, match, reason: match ? 'the registry holds exactly this file' : 'the registry holds a different file under this name' };
}

export async function verifyTarball(file, registryFlag) {
  const opened = openTarball(file);
  if (['wheel', 'sdist', 'crate'].includes(opened.kind)) return verifyEcosystem(file, opened, registryFlag);
  const { raw, files } = opened;
  const config = loadConfig(files);
  const { name, version } = config;
  if (typeof name !== 'string' || typeof version !== 'string') throw new GuardError('package.json needs a name and a version');
  const integrity = `sha512-${createHash('sha512').update(raw).digest('base64')}`;
  const registry = String(registryFlag ?? config.publishConfig.registry ?? DEFAULT_REGISTRY).replace(/\/+$/, '');
  const base = { version: VERSION, file: resolve(file), package: `${name}@${version}`, registry, integrity };
  const doc = await fetchPackument(registry, name);
  if (!doc) return { ...base, published: null, match: false, reason: `${name} is not on ${registry}` };
  const published = doc?.versions?.[version]?.dist?.integrity ?? null;
  if (!published) return { ...base, published: null, match: false, reason: `${name}@${version} is not published on ${registry}` };
  const match = published === integrity;
  return { ...base, published, match, reason: match ? 'the registry holds exactly this file' : 'the registry holds a different file for this version' };
}

function splitSpec(spec, fallbackName) {
  const at = spec.lastIndexOf('@');
  if (at > 0) return [spec.slice(0, at), spec.slice(at + 1)];
  if (at === 0) return [spec, 'latest'];
  return [fallbackName, spec];
}

function packageFacts(opened) {
  const config = loadConfig(opened.files);
  const pkg = config.pkg;
  const bin = typeof pkg.bin === 'string' ? { [String(pkg.name).split('/').pop()]: pkg.bin } : pkg.bin && typeof pkg.bin === 'object' ? pkg.bin : {};
  const deps = {};
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [k, v] of Object.entries(pkg[field] ?? {})) deps[k] = `${v}${field === 'dependencies' ? '' : ` (${field})`}`;
  }
  const exp = pkg.exports;
  const exportKeys = exp === undefined ? [] : typeof exp === 'object' && exp !== null && !Array.isArray(exp) && Object.keys(exp).some((k) => k.startsWith('.')) ? Object.keys(exp) : ['.'];
  const scripts = Object.fromEntries(INSTALL_SCRIPTS.filter((n) => typeof config.scripts[n] === 'string').map((n) => [n, config.scripts[n]]));
  const allow = config.allow.map((a) => `${a.rule} ${a.path}`);
  const files = new Map(opened.files.map((f) => [f.path, f.size]));
  return { config, package: `${config.name}@${config.version}`, bin, deps, exportKeys, scripts, allow, files };
}

export function diffPackages(next, prev) {
  const n = packageFacts(next);
  const out = { version: VERSION, new: n.package, old: null, added: [], removed: [], grown: [], risks: [] };
  if (!prev) return out;
  const o = packageFacts(prev);
  out.old = o.package;
  const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  for (const [path, size] of n.files) {
    if (!o.files.has(path)) out.added.push({ path, size });
    else if (size > o.files.get(path)) {
      const from = o.files.get(path);
      const ratio = from ? size / from : Infinity;
      out.grown.push({ path, from, to: size });
      if (ratio >= n.config.growthFactor && size - from > 1024) out.risks.push({ label: 'size-jump', detail: `${path} ${from} -> ${size} bytes (x${from ? ratio.toFixed(1) : 'inf'})` });
    }
  }
  for (const [path, size] of o.files) if (!n.files.has(path)) out.removed.push({ path, size });
  for (const [k, v] of Object.entries(n.scripts)) if (o.scripts[k] !== v) out.risks.push({ label: 'new-lifecycle-script', detail: `package.json#${k}: ${v.slice(0, 120)}` });
  for (const [k, v] of Object.entries(n.deps)) if (!(k in o.deps)) out.risks.push({ label: 'new-dependency', detail: `${k}@${v}` });
  for (const [k, v] of Object.entries(n.bin)) if (!(k in o.bin)) out.risks.push({ label: 'new-bin', detail: `${k} -> ${v}` });
  for (const k of n.exportKeys) if (!o.exportKeys.includes(k)) out.risks.push({ label: 'new-export', detail: k });
  for (const a of n.allow) if (!o.allow.includes(a)) out.risks.push({ label: 'new-exception', detail: a });
  out.added.sort(byPath);
  out.removed.sort(byPath);
  out.grown.sort(byPath);
  return out;
}

async function downloadTarball(url, label) {
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(120000) });
  } catch (e) {
    throw new GuardError(`cannot download ${label}: ${e.cause?.code ?? e.message}`);
  }
  if (!res.ok) throw new GuardError(`downloading ${label} answered HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

export async function auditPackage(name, count, registryFlag) {
  const registry = String(registryFlag ?? DEFAULT_REGISTRY).replace(/\/+$/, '');
  const doc = await fetchPackument(registry, name, true);
  if (!doc) throw new GuardError(`${name} is not on ${registry}`);
  const time = doc.time ?? {};
  const versions = Object.keys(doc.versions ?? {})
    .map((v, i) => ({ v, i, t: Date.parse(time[v] ?? '') || 0 }))
    .sort((a, b) => b.t - a.t || b.i - a.i)
    .slice(0, count)
    .map((x) => x.v);
  const results = [];
  for (const v of versions) {
    const label = `${name}@${v}`;
    const dist = doc.versions[v]?.dist ?? {};
    try {
      if (!dist.tarball) throw new GuardError('the packument has no dist.tarball');
      const buf = await downloadTarball(dist.tarball, label);
      if (dist.integrity?.startsWith('sha512-') && dist.integrity !== `sha512-${createHash('sha512').update(buf).digest('base64')}`) {
        throw new GuardError('the downloaded tarball does not match dist.integrity');
      }
      const r = checkTarball(buf, label);
      results.push({ version: v, published: time[v] ?? null, pass: r.pass, findings: r.findings.filter((f) => !f.allowed), warnings: r.warnings });
    } catch (e) {
      if (!(e instanceof GuardError)) throw e;
      results.push({ version: v, published: time[v] ?? null, pass: false, error: e.message });
    }
  }
  return { version: VERSION, package: name, registry, scanned: results.length, total: Object.keys(doc.versions ?? {}).length, results };
}

function formatAudit(a) {
  const lines = [`shipsafe ${a.version} audit  ${a.package}  last ${a.scanned} of ${a.total} version(s) on ${a.registry}`];
  for (const r of a.results) {
    const when = r.published ? `  (${r.published.slice(0, 10)})` : '';
    if (r.error) lines.push(`ERROR ${r.version}${when}: ${r.error}`);
    else if (r.pass) lines.push(`PASS  ${r.version}${when}`);
    else lines.push(`FAIL  ${r.version}${when}: ${[...new Set(r.findings.map((f) => f.rule))].join(', ')}`, ...r.findings.slice(0, 20).map((f) => `        ${f.rule.padEnd(18)} ${f.path}${f.detail ? `: ${f.detail}` : ''}`));
  }
  if (a.results.some((r) => !r.pass && !r.error)) lines.push('Leak found: follow /cyberine-releaseguard:incident. Rotate any exposed credential before anything else.');
  return lines.join('\n');
}

async function loadBaseline(nextOpened, against, oldFile, registryFlag) {
  if (oldFile) return { opened: openTarball(oldFile), source: resolve(oldFile) };
  const config = loadConfig(nextOpened.files);
  const [name, spec] = splitSpec(against ?? 'latest', config.name);
  const registry = String(registryFlag ?? config.publishConfig.registry ?? DEFAULT_REGISTRY).replace(/\/+$/, '');
  const doc = await fetchPackument(registry, name);
  const version = doc?.['dist-tags']?.[spec] ?? (doc?.versions?.[spec] ? spec : null);
  const url = version ? doc.versions[version]?.dist?.tarball : null;
  if (!url) return { opened: null, source: `${name}@${spec} on ${registry}` };
  return { opened: openTarball(await downloadTarball(url, `${name}@${version}`)), source: `${name}@${version} (${spec}) on ${registry}` };
}

function formatDiff(d, source) {
  const lines = [`shipsafe ${d.version} diff  ${d.new} vs ${d.old ?? 'nothing'}  ${source}`];
  if (!d.old) {
    lines.push('no baseline: nothing published to compare against');
    return lines.join('\n');
  }
  for (const r of d.risks) lines.push(`RISK  ${r.label.padEnd(20)} ${r.detail}`);
  for (const f of d.added) lines.push(`ADD   ${f.path}  (${f.size} bytes)`);
  for (const f of d.removed) lines.push(`DEL   ${f.path}`);
  for (const f of d.grown) lines.push(`GROW  ${f.path}  ${f.from} -> ${f.to} bytes`);
  lines.push(`${d.added.length} added, ${d.removed.length} removed, ${d.grown.length} grown, ${d.risks.length} risk label(s)`);
  return lines.join('\n');
}

function formatVerify(r) {
  return [
    `shipsafe ${r.version}  ${r.package}  ${r.file}`,
    `local     ${r.integrity}`,
    `registry  ${r.published ?? '(none)'}  ${r.registry}`,
    `${r.match ? 'MATCH' : 'FAIL '} ${r.reason}`,
  ].join('\n');
}

function formatReport(r) {
  const lines = [`shipsafe ${r.version}  ${r.package}  ${r.file}`, r.kind === 'directory' ? `files ${r.files}  ${r.unpackedBytes} bytes` : `sha256 ${r.sha256}  files ${r.files}  unpacked ${r.unpackedBytes} bytes`];
  for (const f of r.findings) {
    const tag = f.allowed ? 'ALLOW' : 'FAIL ';
    const detail = f.detail ? `: ${f.detail}` : '';
    lines.push(`${tag} ${f.rule.padEnd(18)} ${f.path}${detail}${f.allowed ? `  (${f.reason})` : ''}`);
  }
  for (const w of r.warnings) lines.push(`WARN  ${w}`);
  const blocking = r.findings.filter((f) => !f.allowed);
  if (blocking.length) {
    const rules = [...new Set(blocking.map((f) => f.rule))].map((k) => `${k} = ${RULES[k]}`);
    lines.push(`FAIL  ${blocking.length} finding(s). ${rules.join('; ')}`);
    const script = blocking.find((f) => f.rule === 'lifecycle-script');
    if (script) lines.push(`HINT  a native addon build such as \`node-gyp rebuild\` is a legitimate install script; allow it in the packed package.json with "shipsafe": { "allow": [{ "rule": "lifecycle-script", "path": "${script.path}", "reason": "<why consumers must run it>" }] }`);
  } else if (r.kind === 'directory') {
    lines.push(`PASS  deploy exactly this directory: ${r.file}`);
  } else if (r.kind === 'npm') {
    lines.push(`PASS  publish exactly this file: npm publish ${r.file}`);
  } else if (r.kind === 'wheel' || r.kind === 'sdist') {
    lines.push(`PASS  upload exactly this file: twine upload ${r.file}  (or uv publish ${r.file})`);
  } else if (r.kind === 'crate') {
    lines.push('PASS  cargo publish re-packages the tree instead of uploading this file; publish with --locked from the same tree');
  } else {
    lines.push(`PASS  ship exactly this file: ${r.file}`);
  }
  return lines.join('\n');
}

function tokenize(command) {
  const scopes = { next: 1 };
  return parseShell(command, 0, null, [0], scopes).segments;
}

function newSegment(scope, piped) {
  return Object.assign([], { scope, piped, redirs: [], stdin: null });
}

function parseShell(src, from, stop, scope, scopes) {
  const out = [];
  let stack = [scope];
  let seg = newSegment(scope, false);
  let cur = null;
  let quoted = false;
  let redir = null;
  let heredocs = [];
  const add = (text) => { cur = (cur ?? '') + text; };
  const push = () => {
    if (cur === null) return;
    if (redir === '<<') heredocs.push({ seg, delim: cur, stripTabs: false });
    else if (redir === '<<-') heredocs.push({ seg, delim: cur, stripTabs: true });
    else if (redir === '<<<') seg.stdin = { text: cur };
    else if (redir === '<') seg.stdin = { file: cur };
    else if (redir) seg.redirs.push({ op: redir, target: cur });
    else seg.push(cur);
    cur = null;
    quoted = false;
    redir = null;
  };
  const split = (piped = false) => {
    push();
    redir = null;
    if (seg.length) out.push(seg);
    seg = newSegment(stack[stack.length - 1], piped);
  };
  const substitution = (start, close) => {
    const inner = parseShell(src, start, close, [...stack[stack.length - 1], scopes.next++], scopes);
    out.push(...inner.segments);
    return inner.end;
  };
  let i = from;
  for (; i < src.length; i++) {
    const c = src[i];
    if (stop && c === stop && stack.length === 1) break;
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      add(src.slice(i + 1, end === -1 ? src.length : end));
      quoted = true;
      i = end === -1 ? src.length : end;
    } else if (c === '"') {
      let j = i + 1;
      add('');
      quoted = true;
      while (j < src.length && src[j] !== '"') {
        if (src[j] === '\\' && j + 1 < src.length) {
          if (src[j + 1] !== '\n') add('$`"\\'.includes(src[j + 1]) ? src[j + 1] : src.slice(j, j + 2));
          j += 2;
        } else if ((src[j] === '$' && src[j + 1] === '(' && src[j + 2] !== '(') || src[j] === '`') {
          const tick = src[j] === '`';
          const end = substitution(j + (tick ? 1 : 2), tick ? '`' : ')');
          add(src.slice(j, end + 1));
          j = end + 1;
        } else add(src[j++]);
      }
      i = j;
    } else if (c === '\\' && i + 1 < src.length) {
      if (src[i + 1] !== '\n') add(src[i + 1]);
      i++;
    } else if (c === '#' && cur === null) {
      while (i + 1 < src.length && src[i + 1] !== '\n') i++;
    } else if (c === '$' && src[i + 1] === '(' && src[i + 2] === '(' && src.indexOf('))', i) !== -1) {
      const end = src.indexOf('))', i) + 1;
      add(src.slice(i, end + 1));
      i = end;
    } else if (c === '$' && src[i + 1] === '(') {
      const end = substitution(i + 2, ')');
      add(src.slice(i, end + 1));
      i = end;
    } else if (c === '`') {
      const end = substitution(i + 1, '`');
      add(src.slice(i, end + 1));
      i = end;
    } else if ((c === '<' || c === '>') && src[i + 1] !== '(') {
      const fd = cur !== null && !quoted && /^\d+$/.test(cur);
      if (fd) cur = null;
      push();
      const op = /^(<<<|<<-|<<|<>|<&|<|>>|>&|>\||>)/.exec(src.slice(i, i + 3))[1];
      redir = op;
      i += op.length - 1;
      while (src[i + 1] === ' ' || src[i + 1] === '\t') i++;
    } else if (c === '&' && src[i + 1] === '>') {
      push();
      redir = '&>';
      i += src[i + 2] === '>' ? 2 : 1;
      while (src[i + 1] === ' ' || src[i + 1] === '\t') i++;
    } else if (c === '|') {
      const or = src[i + 1] === '|';
      split(!or);
      if (or || src[i + 1] === '&') i++;
    } else if (c === '(') {
      split(seg.piped && !seg.length);
      stack.push([...stack[stack.length - 1], scopes.next++]);
      seg.scope = stack[stack.length - 1];
    } else if (c === ')') {
      push();
      redir = null;
      if (seg.length) out.push(seg);
      if (stack.length > 1) stack.pop();
      seg = newSegment(stack[stack.length - 1], false);
    } else if (c === '\n') {
      split();
      const pending = heredocs;
      heredocs = [];
      for (const h of pending) {
        const lines = src.slice(i + 1).split('\n');
        const end = lines.findIndex((l) => (h.stripTabs ? l.replace(/^\t+/, '') : l) === h.delim);
        if (end === -1) break;
        h.seg.stdin = { text: lines.slice(0, end).join('\n') };
        i += lines.slice(0, end + 1).join('\n').length + 1;
      }
    } else if (c === ';' || c === '&') {
      split();
    } else if (c === ' ' || c === '\t' || c === '\r') {
      push();
    } else add(c);
  }
  split();
  return { segments: out, end: Math.min(i, src.length) };
}

// DECISION: PowerShell commands get their own tokenizer, not the POSIX one, because a backslash there is a path separator and the backtick is the escape character.
function tokenizePwsh(command) {
  const out = [];
  let seg = newSegment([0], false);
  let cur = null;
  const add = (text) => { cur = (cur ?? '') + text; };
  const push = () => {
    if (cur !== null) seg.push(/^(?:\.{1,2}|~|[A-Za-z]:)\\/.test(cur) ? cur.replace(/\\/g, '/') : cur);
    cur = null;
  };
  const split = (piped = false) => {
    push();
    if (seg.length) out.push(seg);
    seg = newSegment([0], piped);
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    const here = cur === null && c === '@' ? /^@(['"])\r?\n([\s\S]*?)\r?\n\1@/.exec(command.slice(i)) : null;
    if (here) {
      add(here[2]);
      i += here[0].length - 1;
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      add('');
      for (; j < command.length; j++) {
        if (command[j] === c && command[j + 1] === c) { add(c); j++; continue; }
        if (command[j] === c) break;
        if (c === '"' && command[j] === '`' && j + 1 < command.length) { add(command[++j]); continue; }
        add(command[j]);
      }
      i = j;
    } else if (c === '`' && i + 1 < command.length) {
      i++;
      if (command[i] === '\r' && command[i + 1] === '\n') i++;
      if (command[i] !== '\n') add(command[i]);
    } else if (c === '<' && command[i + 1] === '#') {
      const end = command.indexOf('#>', i);
      i = end === -1 ? command.length : end + 1;
    } else if (c === '#' && cur === null) {
      while (i + 1 < command.length && command[i + 1] !== '\n') i++;
    } else if (c === '$' && command[i + 1] === '{') {
      const end = command.indexOf('}', i);
      add(command.slice(i, end === -1 ? command.length : end + 1));
      i = end === -1 ? command.length : end;
    } else if (c === '>' || (c === '*' && command[i + 1] === '>')) {
      const m = /^\*?>{1,2}(?:&\d|\s*(?:"[^"]*"|'[^']*'|[^\s;|&(){}]+))?/.exec(command.slice(i));
      if (/^\d$/.test(cur ?? '')) cur = null;
      push();
      i += m[0].length - 1;
    } else if (c === '|') {
      const or = command[i + 1] === '|';
      split(!or);
      if (or) i++;
    } else if (';&(){}\n'.includes(c)) split();
    else if (/\s/.test(c)) push();
    else add(c);
  }
  split();
  return out.map((s) => {
    const t = /^\$[\w:]+$/.test(s[0]) && s[1] === '=' ? s.slice(2) : s.slice();
    if (t[0] === '.' && t.length > 1) t.splice(0, 1, 'source');
    else if (t.length) t[0] = t[0].replace(/\\/g, '/').replace(/[^/]+$/, (name) => name.toLowerCase());
    return Object.assign(t, { scope: s.scope, piped: s.piped, redirs: s.redirs, stdin: s.stdin });
  }).filter((s) => s.length);
}

function stripKeywords(seg) {
  let k = 0;
  while (k < seg.length && (SHELL_KEYWORDS.has(seg[k]) || (seg[k] === 'function' && seg.length > k + 1))) k += seg[k] === 'function' ? 2 : 1;
  return k ? Object.assign(seg.slice(k), { scope: seg.scope, piped: seg.piped, redirs: seg.redirs, stdin: seg.stdin }) : seg;
}

function unwrap(tokens, chdir) {
  let t = tokens;
  for (;;) {
    while (t.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0])) t = t.slice(1);
    if (!t.length) return t;
    const head = basename(t[0]);
    if (head === 'env') {
      t = t.slice(1);
      while (t.length && (t[0].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0]))) {
        if (t[0] === '--') { t = t.slice(1); break; }
        if (t[0] === '-C' || t[0] === '--chdir') chdir?.(t[1]);
        else if (t[0].startsWith('--chdir=')) chdir?.(t[0].slice(8));
        else if (t[0].startsWith('-C')) chdir?.(t[0].slice(2));
        t = t.slice(['-u', '--unset', '-C', '--chdir', '-P'].includes(t[0]) ? 2 : 1);
      }
    } else if (head === 'timeout') {
      t = t.slice(1);
      while (t.length && t[0].startsWith('-')) t = t.slice(TIMEOUT_VALUE_OPTS.has(t[0]) ? 2 : 1);
      t = t.slice(1);
    } else if (WRAPPERS.has(head)) {
      t = t.slice(1);
      if (head === 'command' && /^-[pvV]*[vV]/.test(t[0] ?? '')) return [];
      while (head !== 'sudo' && t[0]?.startsWith('-')) {
        const end = t[0] === '--';
        t = t.slice(WRAPPER_VALUE_OPTS[head]?.has(t[0]) ? 2 : 1);
        if (end) break;
      }
      if (head === 'sudo') {
        while (t[0]?.startsWith('-')) {
          const flag = t[0];
          if (flag === '--') { t = t.slice(1); break; }
          if (/^-[AbEHKknNPS]*[lVv]/.test(flag) || /^--(?:list|validate|version|help)$/.test(flag)) return [];
          t = t.slice(/^(?:-[AbEHKknNPS]*[CDghpRrTtUu]|--(?:chdir|close-from|group|host|prompt|role|type|user|other-user|chroot|command-timeout))$/.test(flag) ? 2 : 1);
        }
      }
    } else {
      return t;
    }
  }
}

function positionals(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { out.push(...args.slice(i + 1)); break; }
    if (a.startsWith('-')) {
      if (!a.includes('=') && VALUE_OPTS.has(a)) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

function expandPath(arg, cwd) {
  if (arg === '~') return homedir();
  if (arg.startsWith('~/')) return resolve(homedir(), arg.slice(2));
  return resolve(cwd, arg);
}

function resolveTarball(arg, cwd) {
  if (/[$`]/.test(arg)) return { error: `tarball path "${arg}" uses shell expansion; pass a literal path` };
  const full = expandPath(arg, cwd);
  if (/[*?]/.test(basename(full))) {
    const dir = dirname(full);
    const re = globToRegex(basename(full));
    const matches = existsSync(dir) ? readdirSync(dir).filter((n) => re.test(n)) : [];
    if (matches.length !== 1) return { error: `"${arg}" matches ${matches.length} files; name exactly one tarball` };
    return { path: resolve(dir, matches[0]) };
  }
  return { path: full };
}

const RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'corepack', 'uvx']);
const RUNNER_SUBCOMMANDS = new Set(['exec', 'x', 'dlx']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish']);
const PWSH_CD = new Set(['cd', 'chdir', 'sl', 'set-location', 'pushd', 'push-location']);
const RUNNER_VALUE_OPTS = new Set(['-p', '--package', '--shell-mode', '--from', '--with', '--python', '--spec', '--index', '--project', '--directory']);
const XARGS_VALUE_OPTS = new Set(['-I', '-J', '-L', '-n', '-P', '-s', '-E', '-d', '-a', '-R', '-S']);
const MAX_NESTING = 8;
const DEPLOY_VALUE_OPTS = {
  wrangler: new Set(['--project-name', '--branch', '--commit-hash', '--commit-message', '--env', '-e', '--config', '-c', '--cwd', '--assets', '--site', '--name',
    '--compatibility-date', '--compatibility-flags', '--var', '--define', '--alias', '--route', '--routes', '--outdir', '--outfile', '--tag', '--message', '--domain',
    '--dispatch-namespace', '--containers-rollout', '--site-include', '--site-exclude', '--jsx-factory', '--jsx-fragment', '--tsconfig', '--upload-source-maps', '--metafile']),
  vercel: new Set(['--cwd', '--scope', '-S', '--token', '-t', '--env', '-e', '--build-env', '-b', '--meta', '-m', '--target', '--archive', '--local-config', '-A', '--team', '-T']),
  netlify: new Set(['--dir', '-d', '--site', '-s', '--auth', '-a', '--message', '-m', '--alias', '--functions', '-f', '--filter', '--context', '--branch', '-b']),
  eas: new Set(['--input-dir', '--channel', '--branch', '--message', '-m', '-p', '--platform', '--environment', '--runtime-version', '--group']),
  firebase: new Set(['--only', '--except', '--project', '-P', '--config', '-c', '--message', '-m', '--token']),
};

const VERCEL_OTHER = new Set(['build', 'dev', 'env', 'ls', 'list', 'rm', 'remove', 'domains', 'dns', 'certs', 'logs', 'inspect', 'pull', 'link', 'alias', 'promote', 'rollback', 'redeploy', 'git', 'project', 'projects', 'switch', 'teams', 'whoami', 'login', 'logout', 'help', 'init']);

function deployPositionals(args, valueOpts) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { out.push(...args.slice(i + 1)); break; }
    if (a.startsWith('-')) { if (!a.includes('=') && valueOpts.has(a)) i++; continue; }
    out.push(a);
  }
  return out;
}

function tomlString(file, field) {
  if (!existsSync(file)) return null;
  const m = readFileSync(file, 'utf8').match(new RegExp(`^\\s*${field}\\s*=\\s*["']([^"']+)["']`, 'm'));
  return m ? m[1] : null;
}

function stripJsonc(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 1;
    } else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

function readJsonFile(file) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(stripJsonc(readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
}

function workerAssets(args, cwd) {
  const at = (base, rel) => resolve(base, rel);
  const flag = optionValue(args, '--assets') ?? optionValue(args, '--site');
  if (flag) return { dirs: [at(cwd, flag)] };
  const env = optionValue(args, '--env') ?? optionValue(args, '-e');
  let config = optionValue(args, '--config') ?? optionValue(args, '-c');
  if (config) config = at(cwd, config);
  else {
    const redirect = join(cwd, '.wrangler', 'deploy', 'config.json');
    const target = readJsonFile(redirect)?.configPath;
    config = typeof target === 'string' ? at(dirname(redirect), target) : ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml'].map((n) => join(cwd, n)).find((p) => existsSync(p));
  }
  if (!config || !existsSync(config)) return null;
  let dir;
  if (/\.toml$/i.test(config)) {
    try {
      const text = readFileSync(config, 'utf8');
      const pick = (table) => readTomlTable(text, table, config);
      dir = (env && pick(`env.${env}.assets`).directory) ?? pick('assets').directory ?? (env && pick(`env.${env}.site`).bucket) ?? pick('site').bucket;
    } catch (e) {
      return { error: `could not read ${config}: ${e.message}` };
    }
  } else {
    const json = readJsonFile(config);
    if (!json) return { error: `could not parse ${config}; shipsafe cannot tell which assets directory \`wrangler deploy\` uploads.` };
    const scoped = env ? json.env?.[env] : null;
    dir = scoped?.assets?.directory ?? json.assets?.directory ?? scoped?.site?.bucket ?? json.site?.bucket;
  }
  return typeof dir === 'string' ? { dirs: [at(dirname(config), dir)] } : null;
}

function findDeploy(prog, args, cwd) {
  const opts = DEPLOY_VALUE_OPTS[prog];
  const pos = deployPositionals(args, opts);
  const at = (base, rel) => resolve(base, rel);
  if (prog === 'wrangler') {
    if (pos[0] === 'deploy' || pos[0] === 'publish' || (pos[0] === 'versions' && pos[1] === 'upload')) {
      if (args.includes('--dry-run')) return null;
      const manager = pos[0] === 'versions' ? 'wrangler versions upload' : `wrangler ${pos[0]}`;
      const base = optionValue(args, '--cwd') ? at(cwd, optionValue(args, '--cwd')) : cwd;
      const found = workerAssets(args, base);
      return found ? { manager, ...found } : null;
    }
    if (pos[0] !== 'pages' || !['deploy', 'publish'].includes(pos[1])) return null;
    const manager = `wrangler pages ${pos[1]}`;
    const base = optionValue(args, '--cwd') ? at(cwd, optionValue(args, '--cwd')) : cwd;
    if (pos[2]) return { manager, dirs: [at(base, pos[2])] };
    const fromConfig = tomlString(join(base, 'wrangler.toml'), 'pages_build_output_dir')
      ?? readJsonFile(join(base, 'wrangler.json'))?.pages_build_output_dir ?? readJsonFile(join(base, 'wrangler.jsonc'))?.pages_build_output_dir;
    return fromConfig ? { manager, dirs: [at(base, fromConfig)] } : { manager, error: `\`${manager}\` names no output directory and no pages_build_output_dir was found. Name it: \`${manager} dist\`.` };
  }
  if (prog === 'vercel') {
    if (pos.length && VERCEL_OTHER.has(pos[0])) return null;
    if (args.some((a) => SAFE_FLAGS.has(a))) return null;
    if (!args.includes('--prebuilt')) {
      const r = remoteBuild(`vercel${args.includes('--prod') ? ' --prod' : pos[0] === 'deploy' ? ' deploy' : ''}`, cwd);
      return { ...r, error: `${r.error} Build locally with \`vercel build\`, run \`shipsafe check-dir .vercel/output/static\`, then deploy exactly that with \`vercel deploy --prebuilt\`.` };
    }
    const project = pos[0] === 'deploy' ? pos[1] : pos[0];
    const base = at(optionValue(args, '--cwd') ? at(cwd, optionValue(args, '--cwd')) : cwd, project ?? '.');
    return { manager: 'vercel deploy --prebuilt', dirs: [join(base, '.vercel/output/static')] };
  }
  if (prog === 'netlify' || prog === 'ntl') {
    if (pos[0] !== 'deploy') return null;
    const dir = optionValue(args, '--dir') ?? optionValue(args, '-d');
    if (dir) return { manager: 'netlify deploy', dirs: [at(cwd, dir)] };
    const fromConfig = tomlString(join(cwd, 'netlify.toml'), 'publish');
    return fromConfig ? { manager: 'netlify deploy', dirs: [at(cwd, fromConfig)] } : { manager: 'netlify deploy', error: '`netlify deploy` names no directory and netlify.toml has no publish setting. Name it: `netlify deploy --dir dist`.' };
  }
  if (prog === 'eas') {
    if (pos[0] !== 'update') return null;
    if (!args.includes('--skip-bundler')) {
      return { manager: 'eas update', error: '`eas update` bundles the app during the upload, so shipsafe never sees what ships. Export first with the Expo CLI (`expo export --output-dir dist`), run `shipsafe check-dir dist`, then publish that export with `eas update --skip-bundler --input-dir dist`.' };
    }
    return { manager: 'eas update --skip-bundler', dirs: [at(cwd, optionValue(args, '--input-dir') ?? 'dist')] };
  }
  if (prog === 'firebase') {
    if (pos[0] !== 'deploy') return null;
    const only = optionValue(args, '--only');
    if (only && !only.split(',').some((t) => t.trim().split(':')[0] === 'hosting')) return null;
    const configPath = at(cwd, optionValue(args, '--config') ?? optionValue(args, '-c') ?? 'firebase.json');
    const hosting = readJsonFile(configPath)?.hosting;
    const list = (Array.isArray(hosting) ? hosting : hosting ? [hosting] : []).map((h) => h?.public).filter((x) => typeof x === 'string');
    if (!list.length) return only ? { manager: 'firebase deploy', error: `no hosting.public directory found in ${configPath}; name it there before deploying hosting.` } : null;
    return { manager: 'firebase deploy', dirs: list.map((d) => at(dirname(configPath), d)) };
  }
  return null;
}
const GH_VALUE_OPTS = new Set(['-t', '--title', '-n', '--notes', '-F', '--notes-file', '--target', '--discussion-category', '-R', '--repo', '--notes-start-tag', '--notes-from-tag']);
const SCANNABLE_ASSET = /\.(tgz|tar\.gz|zip|vsix|asar|nupkg|snupkg|jar|gem|whl|crate)$/i;
const OPAQUE_PACKAGE = /\.(dmg|pkg|mpkg|exe|msi|(?:msix|appx)(?:bundle|upload)?|appinstaller|appimage|deb|rpm|apk|aab|ipa|snap|flatpak|iso|img|vhdx?|vmdk|qcow2?)$/i;
const GH_RUN_VALUE_OPTS = new Set(['-r', '--ref', '-f', '--raw-field', '-F', '--field', '-R', '--repo']);
const WORKFLOW_SHIP_STEP = /^(?:(?:npm|pnpm|yarn|bun)\s+(?:npm\s+)?publish|twine\s+upload|(?:uv|poetry|cargo|vsce|ovsx)\s+publish|gh\s+release\s+(?:create|upload)|wrangler\s+(?:pages\s+)?deploy|(?:gem|nuget)\s+push|goreleaser\s+release)(?=\s|$)/i;

function findReleaseAssets(args, cwd) {
  const pos = deployPositionals(args, GH_VALUE_OPTS);
  if (pos[0] !== 'release' || !['create', 'upload'].includes(pos[1])) return null;
  const files = pos.slice(3).map((a) => a.replace(/^([^#]+)#.*$/s, '$1'));
  if (files.some((a) => /\[[^\]]+\]|\{[^{}]*,[^{}]*\}/.test(a) && !existsSync(expandPath(a, cwd)))) {
    return { error: 'shipsafe cannot resolve the release asset glob; name each upload file literally.' };
  }
  try {
    return expandAssets(files, cwd);
  } catch {
    return { error: 'shipsafe could not read the release asset directory; check the upload files before continuing.' };
  }
}

function findWorkflowRun(args) {
  let group = false;
  let run = false;
  let workflow;
  let remote = false;
  let ref;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      if (run) workflow ??= args[i + 1];
      break;
    }
    if (arg === '--help' || arg === '-h') return null;
    if (/^\d*<{1,3}-?$/.test(arg)) { i++; continue; }
    if (/^\d*</.test(arg)) continue;
    if (arg.startsWith('-')) {
      const flag = arg.startsWith('--') ? arg.split('=', 1)[0] : arg.slice(0, 2);
      if (!GH_RUN_VALUE_OPTS.has(flag)) continue;
      const value = arg.length === flag.length ? args[++i] : arg.slice(flag.length).replace(/^=/, '');
      if (flag === '-R' || flag === '--repo') remote = true;
      if (flag === '-r' || flag === '--ref') ref = value;
    } else if (!group) {
      if (arg !== 'workflow') return null;
      group = true;
    } else if (!run) {
      if (arg !== 'run') return null;
      run = true;
    } else {
      workflow ??= arg;
    }
  }
  return run ? { workflow, remote, ref } : null;
}

const NOTARY_VALUE_OPTS = new Set(['-k', '--key', '-d', '--key-id', '-i', '--issuer', '--apple-id', '--password', '--team-id', '-p', '--keychain-profile', '--keychain', '-f', '--output-format', '--webhook', '--timeout']);
const XCRUN_VALUE_OPTS = new Set(['-sdk', '--sdk', '-toolchain', '--toolchain']);
const XCRUN_EXIT_OPTS = new Set(['-h', '--help', '--version', '--show-sdk-path', '--show-sdk-version', '--show-sdk-build-version', '--show-sdk-platform-path', '--show-sdk-platform-version', '--show-toolchain-path']);

function findNotarySubmit(args, cwd) {
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') { pos.push(...args.slice(i + 1)); break; }
    if (!arg.startsWith('-') || arg === '-') { pos.push(arg); continue; }
    const options = /^-[vkdipfh]{2,}$/.test(arg) ? [...arg.slice(1)].map((c) => `-${c}`) : [arg];
    for (const option of options) {
      if (['--help', '-h', '--version'].includes(option)) return null;
      if (NOTARY_VALUE_OPTS.has(option) && args[i + 1] !== '--') i++;
    }
  }
  const [command, fileArg] = pos;
  if (command !== 'submit') return null;
  const manager = 'notarytool submit';
  if (!fileArg) return { manager, error: '`notarytool submit` names no file; name the checked .zip (or the .dmg or .pkg) it uploads.' };
  try {
    const found = expandAssets([fileArg], cwd);
    if (found.error) return { manager, error: found.error };
    for (const file of found.assets) {
      const info = statSync(file, { throwIfNoEntry: false });
      if (info?.isDirectory()) {
        const path = relative(cwd, file) || '.';
        const arg = /^[\w./][\w./-]*$/.test(path) ? path : `'${(path.startsWith('-') ? `./${path}` : path).replace(/'/g, "'\\''")}'`;
        return { manager, error: `\`notarytool submit ${arg}\` names a directory, and notarytool uploads only a zip, dmg or pkg. Run \`shipsafe check-dir ${arg}\` on the app, zip it (\`ditto -c -k --keepParent ${arg} <name>.zip\`), run \`shipsafe check <name>.zip\`, then submit that zip.` };
      }
      if (!info?.isFile()) return { manager, error: `\`notarytool submit\` upload not found: ${file}` };
    }
    return { manager, ...found };
  } catch (e) {
    return { manager, error: `shipsafe could not resolve the \`notarytool submit\` upload: ${e.message}` };
  }
}

function expandAssets(args, cwd) {
  const assets = [];
  for (const arg of args) {
    if (/[$`]/.test(arg)) return { error: `upload path "${arg}" uses shell expansion; name each file literally` };
    const full = expandPath(arg, cwd);
    if (/[*?]/.test(basename(full))) {
      const dir = dirname(full);
      const re = globToRegex(basename(full));
      const matches = existsSync(dir) ? readdirSync(dir).filter((n) => re.test(n)).map((n) => resolve(dir, n)) : [];
      if (!matches.length) return { error: `"${arg}" matches no file; build first, then check and upload the files by name` };
      assets.push(...matches);
    } else {
      assets.push(full);
    }
  }
  return assets.length ? { assets } : null;
}

const PY_RS_PUBLISHERS = new Set(['twine', 'uv', 'poetry', 'hatch', 'pdm', 'flit', 'maturin', 'cargo']);
const PY_VALUE_OPTS = new Set(['-r', '--repository', '--repository-url', '-u', '--username', '-p', '--password', '--sign-with', '-i', '--identity', '-c', '--comment',
  '--config-file', '--cert', '--client-cert', '--index', '--publish-url', '--check-url', '-t', '--token', '--trusted-publishing', '--keyring-provider',
  '--directory', '--project', '--cache-dir', '--dist-dir', '-P', '-C', '--repo', '--user', '-a', '--auth', '--ca-cert', '--client-key', '--publisher', '-o', '--option',
  '-d', '--dest', '-k', '--skip', '--ca-certs', '--format', '--pypirc', '--manifest-path', '--registry', '--index', '--target-dir', '--package', '--features', '-F', '-j', '--jobs', '--target', '--token']);

function distArtifacts(dir) {
  return existsSync(dir) ? readdirSync(dir).filter((n) => /\.(whl|tar\.gz)$/.test(n)).sort().map((n) => join(dir, n)) : [];
}

function findPyRsPublish(prog, args, cwd) {
  const pos = deployPositionals(args, PY_VALUE_OPTS);
  const has = (...flags) => args.some((a) => flags.includes(a));
  const opt = (...names) => names.map((n) => optionValue(args, n)).find((v) => v !== undefined);
  const base = opt('--directory', '--project', '-C', '-P') ? resolve(cwd, opt('--directory', '--project', '-C', '-P')) : cwd;
  const fromDir = (manager, dir) => {
    const assets = distArtifacts(dir);
    return assets.length ? { manager, assets } : { manager, error: `\`${manager}\` would upload ${dir}, which holds no wheel or sdist. Build, run \`shipsafe check\` on each file, then upload them.` };
  };
  const hint = (manager, how) => ({ manager, error: `\`${manager}\` ${how}, so shipsafe never sees what ships. Build first (\`uv build\` or \`python -m build\`), run \`shipsafe check dist/*\`, then upload exactly those files with \`twine upload dist/*\` or \`uv publish dist/*\`.` });
  if (prog === 'twine') {
    if (pos[0] !== 'upload') return null;
    return pos.length > 1 ? { manager: 'twine upload', ...expandAssets(pos.slice(1), cwd) } : { manager: 'twine upload', error: '`twine upload` names no file; name the checked wheels and sdists.' };
  }
  if (prog === 'uv') {
    if (pos[0] !== 'publish' || has('--dry-run')) return null;
    return pos.length > 1 ? { manager: 'uv publish', ...expandAssets(pos.slice(1), base) } : fromDir('uv publish', join(base, 'dist'));
  }
  if (prog === 'poetry') {
    if (pos[0] !== 'publish' || has('--dry-run')) return null;
    if (has('--build')) return hint('poetry publish --build', 'builds during the upload');
    return fromDir('poetry publish', resolve(base, opt('--dist-dir') ?? 'dist'));
  }
  if (prog === 'hatch') {
    if (pos[0] !== 'publish') return null;
    return pos.length > 1 ? { manager: 'hatch publish', ...expandAssets(pos.slice(1), cwd) } : { manager: 'hatch publish', error: '`hatch publish` names no artifact, and which directory it then uploads is not confirmed. Name the checked files: `hatch publish dist/<file>.whl dist/<file>.tar.gz`.' };
  }
  if (prog === 'pdm') {
    if (pos[0] !== 'publish') return null;
    if (!has('--no-build')) return hint('pdm publish', 'builds during the upload unless --no-build is given');
    return fromDir('pdm publish --no-build', resolve(base, opt('-d', '--dest') ?? 'dist'));
  }
  if (prog === 'flit') return pos[0] === 'publish' ? hint('flit publish', 'always builds during the upload') : null;
  if (prog === 'maturin') {
    if (pos[0] === 'publish') return hint('maturin publish', 'builds during the upload');
    if (pos[0] === 'upload') return pos.length > 1 ? { manager: 'maturin upload', ...expandAssets(pos.slice(1), cwd) } : { manager: 'maturin upload', error: '`maturin upload` names no file.' };
    return null;
  }
  if (prog === 'cargo') {
    if (pos[0] !== 'publish' || has('--dry-run', '-n')) return null;
    const manifest = resolve(cwd, opt('--manifest-path') ?? 'Cargo.toml');
    return { manager: 'cargo publish', cargo: true, manifest, targetDir: opt('--target-dir'), packageFlag: opt('-p', '--package'), locked: has('--locked') };
  }
  return null;
}

function evaluateCargo(p) {
  const lines = ['`cargo publish` packages the working tree again and uploads that, not a file shipsafe checked, and two packaging runs are not guaranteed to be byte-identical.'];
  let crate = null;
  try {
    const pkg = !p.packageFlag && existsSync(p.manifest) ? readTomlTable(readFileSync(p.manifest, 'utf8'), 'package', p.manifest) : {};
    if (pkg.name && pkg.version) crate = join(p.targetDir ? resolve(p.cwd, p.targetDir) : join(dirname(p.manifest), 'target'), 'package', `${pkg.name}-${pkg.version}.crate`);
  } catch {
    crate = null;
  }
  if (!crate) lines.push('Could not locate the package from this command; check the .crate that `cargo package` writes under target/package/.');
  else if (!existsSync(crate)) lines.push(`No checked package yet: run \`cargo package --locked\`, then \`shipsafe check ${crate}\`.`);
  else {
    try {
      const r = checkTarball(crate);
      lines.push(`${crate} (sha256 ${r.sha256}) ${r.pass ? 'passes the gate' : 'FAILS the gate'}${r.pass ? '' : `:\n${formatReport(r)}`}`);
    } catch (e) {
      lines.push(`${crate} could not be checked: ${e.message}`);
    }
  }
  if (!p.locked) lines.push('Publish with --locked so dependency resolution matches the checked package.');
  lines.push('Allow only if the tree has not changed since that check.');
  return lines.join('\n');
}

const PUSH_VALUE_OPTS = new Set(['-s', '--source', '-k', '--api-key', '--symbol-source', '--symbol-api-key', '-t', '--timeout', '--host', '--otp', '--key',
  '-Source', '-ApiKey', '-SymbolSource', '-SymbolApiKey', '-Timeout', '-ConfigFile', '--configfile']);

const HELM_VALUE_OPTS = new Set(['--ca-file', '--cert-file', '--key-file', '--username', '--password', '--kubeconfig', '--kube-context', '--kube-apiserver', '--kube-token',
  '--kube-as-user', '--kube-as-group', '--kube-ca-file', '--kube-tls-server-name', '-n', '--namespace', '--registry-config', '--repository-cache', '--repository-config',
  '--burst-limit', '--qps', '--context-path', '--access-token', '--auth-header', '-u', '-p', '-v', '--version', '-a', '--app-version', '-t', '--timeout']);

function findPackageUpload(prog, args, cwd) {
  const pos = deployPositionals(args, prog === 'helm' ? HELM_VALUE_OPTS : PUSH_VALUE_OPTS);
  if (prog === 'dotnet' && pos[0] === 'nuget' && pos[1] === 'push') return pos[2] ? { manager: 'dotnet nuget push', ...expandAssets([pos[2]], cwd) } : { manager: 'dotnet nuget push', error: '`dotnet nuget push` names no package; name the checked .nupkg.' };
  if (prog === 'nuget' && pos[0] === 'push') return pos[1] ? { manager: 'nuget push', ...expandAssets([pos[1]], cwd) } : { manager: 'nuget push', error: '`nuget push` names no package; name the checked .nupkg.' };
  if (prog === 'helm' && (pos[0] === 'push' || pos[0] === 'cm-push')) {
    const manager = `helm ${pos[0]}`;
    if (!pos[1]) return { manager, error: `\`${manager}\` names no chart; name the packaged .tgz.` };
    if (!/\.tgz$/i.test(pos[1])) return { manager, error: `\`${manager} ${pos[1]}\` does not name a packaged chart. Run \`helm package ${pos[1]}\`, then \`shipsafe check <chart>-<version>.tgz\`, then push that file.` };
    return { manager, ...expandAssets([pos[1]], cwd) };
  }
  if (prog === 'gem' && pos[0] === 'push') return pos[1] ? { manager: 'gem push', ...expandAssets([pos[1]], cwd) } : { manager: 'gem push', error: '`gem push` names no gem; name the checked .gem.' };
  if ((prog === 'mvn' || prog === 'mvnw') && args.some((a) => /(^|:)deploy-file$/.test(a))) {
    const f = args.find((a) => a.startsWith('-Dfile='));
    return f ? { manager: 'mvn deploy:deploy-file', ...expandAssets([f.slice(7)], cwd) } : null;
  }
  return null;
}

const CONTAINER_GLOBAL_OPTS = new Set(['-H', '--host', '-c', '--context', '--config', '-l', '--log-level', '--tlscacert', '--tlscert', '--tlskey',
  '--connection', '--url', '--identity', '--root', '--runroot', '--storage-driver', '--storage-opt', '--cgroup-manager', '--events-backend', '--module']);
const IMAGE_PUSH_VALUE_OPTS = new Set(['--builder', '-t', '--tag', '--platform', '-f', '--file', '-p', '--project-name', '--project-directory', '--profile', '--env-file', '--creds', '--authfile',
  '--cert-dir', '--digestfile', '--format', '--compression-format', '--compression-level', '--sign-by', '--sign-by-sigstore', '--sign-passphrase-file', '--encryption-key', '--retry', '--retry-delay']);
const IMAGE_STORE_OPT = /^(?:-[Hcr]|--(?:host|context|config|connection|url|identity|root|runroot|storage-driver|storage-opt|module|remote|tls|tlsverify|tlscacert|tlscert|tlskey)(?:=|$))/;

function registryOutput(args) {
  return args.some((a, i) => a === '--push' || a === '--push=true'
    || ((a === '-o' || a === '--output') && /(^|,)type=(registry|image,.*push=true)/.test(args[i + 1] ?? ''))
    || /^--output=(.*,)?type=(registry|image,.*push=true)/.test(a) || /^--set=.*\.output=type=registry/.test(a));
}

function findImagePush(prog, args) {
  const compose = prog === 'docker-compose' || prog === 'podman-compose';
  const pos = deployPositionals(args, new Set([...CONTAINER_GLOBAL_OPTS, ...IMAGE_PUSH_VALUE_OPTS]));
  const [sub, next] = compose ? ['compose', pos[0]] : pos;
  if (sub === 'push' || (sub === 'image' && next === 'push')) {
    const end = args.indexOf('--');
    const options = end === -1 ? args : args.slice(0, end);
    if (options.includes('--help') || options.includes('-h')) return null;
    const skipScan = options.some((a) => IMAGE_STORE_OPT.test(a)) ? 'the push specifies an image store. Save from that same store'
      : options.some((a) => a === '-a' || a === '--all-tags' || a === '--all-tags=true') ? 'the push can upload more than one tag. Save and check each tag' : null;
    return { manager: `${prog} push`, prog, ref: pos[sub === 'push' ? 1 : 2] ?? null, skipScan };
  }
  if (sub === 'compose' && pos.includes('push')) return { manager: compose ? `${prog} push` : `${prog} compose push`, compose: true };
  if (sub === 'build' && registryOutput(args)) return { manager: `${prog} build --push`, builds: true };
  if (sub === 'buildx' && ['build', 'b', 'bake'].includes(next) && registryOutput(args)) return { manager: `${prog} buildx ${next} --push`, builds: true };
  return null;
}

function sshCommand(args) {
  let i = 0;
  for (; i < args.length && args[i].startsWith('-'); i++) {
    if (args[i] === '--') { i++; break; }
    const [, switches, valueOpt, attached] = /^-([46AaCfGgKkMNnqsTtVvXxYy]*)([BbcDEeFIiJLlmOoPpQRSWw]?)(.*)$/s.exec(args[i]);
    if (/[GNsV]/.test(switches) || /[OQW]/.test(valueOpt)) return '';
    if (valueOpt && !attached) i++;
  }
  return args.slice(i + 1).join(' ');
}

function sshLoadsImage(args) {
  return tokenize(sshCommand(args)).some((seg) => {
    const [head, ...rest] = unwrap(seg);
    if (!head || !['docker', 'podman'].includes(basename(head)) || rest.includes('--help') || rest.includes('-h')) return false;
    const [sub, next] = deployPositionals(rest, CONTAINER_GLOBAL_OPTS);
    return sub === 'load' || (sub === 'image' && next === 'load');
  });
}

// DECISION: the docker push opt-in is .claude/shipsafe.json at or above the cwd, not a package.json key, because image repos are often not JS and packed config must describe only the artifact.
function localOptIn(cwd, key) {
  for (let d = resolve(cwd); ; d = dirname(d)) {
    const p = join(d, '.claude', 'shipsafe.json');
    if (existsSync(p)) {
      let json;
      try {
        json = JSON.parse(readFileSync(p, 'utf8'));
      } catch (e) {
        return { error: `${p} is not valid JSON (${e.message}); fix it or remove ${key}.` };
      }
      return { on: json?.[key] === true, value: json?.[key], source: p };
    }
    if (dirname(d) === d) return { on: false };
  }
}

function shipStepsConfig(cwd, ctx) {
  const holder = ctx.shipCfg;
  const key = resolve(cwd);
  if (holder.cache.has(key)) return holder.cache.get(key);
  const opt = localOptIn(cwd, 'shipSteps');
  let cfg = null;
  if (!opt.error && opt.value !== undefined) {
    const list = opt.value;
    const bad = !Array.isArray(list) || list.some((e) => typeof e !== 'string' || !e.trim());
    const steps = bad ? [] : list.map((entry) => tokenize(entry)).filter((e) => e.length === 1 && e[0][0]).map(([words]) => words);
    if (bad || steps.length !== list.length) {
      if (!holder.errors.some((e) => e.source === opt.source)) holder.errors.push({ source: opt.source });
    } else {
      cfg = { steps, source: opt.source, root: dirname(dirname(opt.source)) };
    }
  }
  holder.cache.set(key, cfg);
  return cfg;
}

function matchShipStep(t, cwd, ctx, viaShell = false) {
  if (!t.length) return null;
  const cfg = shipStepsConfig(cwd, ctx);
  if (!cfg) return null;
  const hit = cfg.steps.findIndex((e) => {
    const pathLike = e[0].includes('/');
    const path = expandPath(t[0], cwd);
    const same = pathLike ? expandPath(e[0], cfg.root) === path && (t[0].includes('/') || (viaShell && existsSync(path))) : basename(t[0]) === e[0];
    return same && e.length <= t.length && e.slice(1).every((a, i) => t[i + 1] === a);
  });
  if (hit === -1) return null;
  return { manager: 'ship step', shipStep: true, step: cfg.steps[hit].join(' '), command: t.join(' '), source: cfg.source, cwd, dryRun: false, computed: ctx.computed };
}

function evaluateShipStep(p) {
  return `\`${p.step}\` is listed in shipSteps in ${p.source}. It ships something shipsafe cannot see from here. Gate what it ships (\`shipsafe check <file>\` or \`shipsafe check-dir <dir>\`), then run it.`;
}

const IMAGE_SCAN_MAX_BYTES = MAX_UNPACKED_BYTES;
const IMAGE_SAVE_TIMEOUT_MS = 120000;
const IMAGE_INSPECT_TIMEOUT_MS = 20000;

// DECISION: the image scan cap is 1 GiB (MAX_UNPACKED_BYTES), not 2 GiB, because docker save writes uncompressed layers, so the tar is about the inspect Size and the scanner refuses to unpack more than 1 GiB anyway.
function scanLocalImage(prog, ref) {
  try {
    return scanImageArchive(prog, ref);
  } catch (e) {
    return { skipped: `shipsafe could not prepare or clean up the temporary image archive: ${e.message}` };
  }
}

function scanImageArchive(prog, ref) {
  const bin = process.env.SHIPSAFE_DOCKER_BIN || prog;
  let size;
  try {
    const out = execFileSync(bin, ['image', 'inspect', ref], { encoding: 'utf8', timeout: IMAGE_INSPECT_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    size = JSON.parse(out)?.[0]?.Size;
  } catch (e) {
    if (e.code === 'ENOENT') return { skipped: `${prog} is not installed here` };
    if (e.code === 'ETIMEDOUT') return { skipped: `${prog} image inspect did not answer within ${IMAGE_INSPECT_TIMEOUT_MS / 1000}s` };
    if (e instanceof SyntaxError) return { skipped: `${prog} image inspect printed no JSON` };
    return { skipped: `${ref} is not a local image, or the ${prog} daemon is not reachable` };
  }
  if (!Number.isFinite(size)) return { skipped: `${prog} image inspect reported no image size` };
  if (size > IMAGE_SCAN_MAX_BYTES) return { skipped: `the image is ${size} bytes, above the ${IMAGE_SCAN_MAX_BYTES} byte scan cap` };
  const dir = mkdtempSync(join(tmpdir(), 'shipsafe-image-'));
  try {
    const tar = join(dir, 'image.tar');
    try {
      execFileSync(bin, ['save', '-o', tar, ref], { timeout: IMAGE_SAVE_TIMEOUT_MS, killSignal: 'SIGKILL', stdio: 'ignore' });
    } catch (e) {
      return { skipped: e.code === 'ETIMEDOUT' ? `${prog} save took longer than ${IMAGE_SAVE_TIMEOUT_MS / 1000}s` : `${prog} save failed` };
    }
    try {
      const savedBytes = statSync(tar).size;
      if (savedBytes > IMAGE_SCAN_MAX_BYTES) return { skipped: `the saved archive is ${savedBytes} bytes, above the ${IMAGE_SCAN_MAX_BYTES} byte scan cap` };
      const report = checkTarball(tar, `local image ${ref}`);
      if (report.kind !== 'image') return { skipped: `${prog} save did not produce a recognizable image archive` };
      const unscanned = report.warnings.filter((w) => /^layer\d+ is zstd-compressed and was not scanned$/.test(w));
      return { report, unscanned };
    } catch (e) {
      return { skipped: `shipsafe could not read the saved image: ${e.message}` };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
  }
}

const REPORT_LINE_CAP = 40;

function evaluateImagePush(p) {
  const opt = localOptIn(p.cwd, 'askOnDockerPush');
  if (opt.error) return opt.error;
  if (!opt.on) return null;
  if (p.loadOverSsh) return `\`docker save ... | ssh ... docker load\` ships an image to another host that shipsafe has not seen: every layer, deleted files, env and history go with it. First \`docker save -o /tmp/image.tar <image>\`, \`shipsafe check /tmp/image.tar\`, then load the checked file (\`ssh <host> docker load < /tmp/image.tar\`). (askOnDockerPush is on in ${opt.source})`;
  const ref = p.ref && /^(?:[a-z0-9]|\[[0-9a-f:.]+\])[a-z0-9._:/@-]*$/i.test(p.ref) ? p.ref : '<image>';
  const recipeRef = ref.startsWith('[') ? `'${ref}'` : ref;
  const recipe = (r) => `\`docker save -o /tmp/image.tar ${r}\` (add --platform <os/arch> for a multi-platform image), \`shipsafe check /tmp/image.tar\`, then push`;
  const how = p.builds ? `\`${p.manager}\` builds and pushes in one step, so no one checks the image. Build with --load instead, then ${recipe('<image>')} with \`docker push <image>\`.`
    : p.compose ? `\`${p.manager}\` pushes every service image unchecked. For each image: ${recipe('<image>')}.`
    : `\`${p.manager} ${ref}\` uploads an image shipsafe has not seen: every layer, deleted files, env and history ship with it. First ${recipe(recipeRef)}.`;
  const scan = p.skipScan ? { skipped: p.skipScan } : p.prog && ref !== '<image>' ? scanLocalImage(p.prog, ref) : null;
  const tail = `(askOnDockerPush is on in ${opt.source})`;
  if (scan?.report && !scan.report.pass) {
    const lines = formatReport(scan.report).split('\n');
    const shown = lines.length > REPORT_LINE_CAP ? [...lines.slice(0, REPORT_LINE_CAP - 1), `... ${lines.length - REPORT_LINE_CAP + 1} more lines; run \`${p.prog} save -o /tmp/image.tar ${recipeRef}\` and \`shipsafe check /tmp/image.tar\` for the full report`, lines[lines.length - 1]] : lines;
    const coverage = scan.unscanned.length ? 'some layers were skipped' : 'every layer';
    return `\`${p.manager} ${ref}\` would upload an image that fails shipsafe's scan of the local image (\`${p.prog} save\`, ${coverage}):\n${shown.join('\n')}\nDeleting a file in a later layer does not help: it stays readable in its earlier layer. Rebuild without these files (.dockerignore, a multi-stage build), then push. ${tail}`;
  }
  if (scan?.report && !scan.unscanned.length) {
    const warns = scan.report.warnings.map((w) => ` WARN ${w}.`).join('');
    return `\`${p.manager} ${ref}\` uploads an image that shipsafe scanned locally just now: the local image scan passed (${scan.report.files} files across all layers, sha256 ${scan.report.sha256.slice(0, 12)}).${warns} It still ships to a registry; confirm the push. ${tail}`;
  }
  const skipped = scan?.skipped ?? scan?.unscanned?.join(', ');
  return `${how}${skipped ? ` Local image scan skipped: ${skipped}.` : ''} ${tail}`;
}

const ORCHESTRATORS = new Set(['lerna', 'changeset', 'semantic-release', 'release-it', 'np']);
const ORCHESTRATOR_SAFE_FLAGS = new Set(['--help', '-h', '--version', '-v', '-V', '--dry-run', '-d', '--preview', '--no-publish', '--no-npm', '--no-npm.publish', '--npm.publish=false']);

function orchestratorPublishes(prog, args) {
  if (args.some((a) => ORCHESTRATOR_SAFE_FLAGS.has(a))) return false;
  if (prog === 'lerna' || prog === 'changeset') return args[firstPositional(args)] === 'publish';
  return true;
}

function firstPositional(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') return i + 1 < args.length ? i + 1 : -1;
    if (a.startsWith('-')) {
      if (!a.includes('=') && VALUE_OPTS.has(a)) i++;
      continue;
    }
    return i;
  }
  return -1;
}

function stripRunnerOpts(args, ctx) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const a = args[i];
    if (a === '--') return args.slice(i + 1);
    if (a === '-c' || a === '--call') {
      if (args[i + 1] !== undefined) scanCommand(args[i + 1], ctx.cwd, ctx);
      return [];
    }
    i += !a.includes('=') && RUNNER_VALUE_OPTS.has(a) ? 2 : 1;
  }
  return args.slice(i);
}


// --- Script wrappers: package.json scripts and Makefile recipes, one nested level (D: via-prefixed asks).
const MAX_SCRIPT_DEPTH = 2;
const PUBLISH_LIFECYCLE = ['prepublishOnly', 'prepublish', 'prepack', 'postpack', 'publish', 'postpublish'];
const MAKE_VALUE_OPTS = new Set(['-I', '--include-dir', '-o', '--old-file', '--assume-old', '-W', '--what-if', '--new-file', '--assume-new', '-E', '--eval', '-f', '--file', '--makefile', '-C', '--directory']);

function scanScript(body, dir, ctx, label, pwsh = false) {
  if ((ctx.scriptDepth ?? 0) >= MAX_SCRIPT_DEPTH || typeof body !== 'string' || !body.trim()) return;
  const n = ctx.out.length;
  scanCommand(body, dir, { ...ctx, pwsh, depth: ctx.depth + 1, scriptDepth: (ctx.scriptDepth ?? 0) + 1 });
  for (let i = n; i < ctx.out.length; i++) ctx.out[i].via = ctx.out[i].via ? `${label} > ${ctx.out[i].via}` : label;
}

function packageScripts(dir) {
  const pkgPath = nearestPackageJson(resolve(dir));
  const scripts = pkgPath ? readJsonFile(pkgPath)?.scripts : null;
  return scripts && typeof scripts === 'object' ? { scripts, dir: dirname(pkgPath) } : null;
}

function runScript(prog, args, cwd, ctx) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-') && args[i] !== '--') i += !args[i].includes('=') && VALUE_OPTS.has(args[i]) ? 2 : 1;
  const name = args[i];
  if (!name || name === '--' || /[$`]/.test(name)) return;
  const extra = args[i + 1] === '--' ? args.slice(i + 2) : [];
  const found = packageScripts(cwd);
  if (!found) return;
  const label = `${prog} run ${name}`;
  for (const key of [`pre${name}`, name, `post${name}`]) {
    const body = found.scripts[key];
    if (typeof body !== 'string') continue;
    scanScript(key === name && extra.length ? `${body} ${extra.join(' ')}` : body, found.dir, ctx, label);
  }
}

// `npm publish` of a working tree also runs the package's publish lifecycle scripts.
function publishLifecycle(prog, dir, ctx) {
  const found = packageScripts(dir);
  if (!found) return;
  for (const key of PUBLISH_LIFECYCLE) scanScript(found.scripts[key], found.dir, ctx, `${prog} publish ${key} script`);
}

function parseMakefile(text) {
  const vars = new Map();
  const targets = new Map();
  const needs = new Map();
  let first = null;
  let current = null;
  for (const raw of text.replace(/\\\r?\n[ \t]*/g, ' ').split(/\r?\n/)) {
    if (raw.startsWith('\t')) {
      if (current) for (const t of current) targets.set(t, `${targets.get(t) ?? ''}${raw.slice(1).replace(/^[ \t]*[@+-]+/, '')}\n`);
      continue;
    }
    const line = raw.replace(/(^|\s)#.*$/, '').trimEnd();
    if (!line.trim()) continue;
    current = null;
    if (/^\s*(ifeq|ifneq|ifdef|ifndef|else|endif|include|-include|sinclude|define|endef|export|unexport|override|vpath)\b/.test(line)) continue;
    const v = /^([A-Za-z_][\w.]*)\s*(?:[:?+!]|::)?=\s*(.*)$/.exec(line);
    if (v) { vars.set(v[1], v[2]); continue; }
    const rule = /^([^:=\t][^:=]*?)\s*::?\s*(.*)$/.exec(line);
    if (!rule) continue;
    const inline = rule[2].indexOf(';');
    const prerequisites = inline === -1 ? rule[2] : rule[2].slice(0, inline);
    if (prerequisites.includes('=')) continue;
    const names = rule[1].trim().split(/\s+/).filter((n) => n && !n.startsWith('.') && !/[%$]/.test(n));
    current = names;
    if (!first && names.length) first = names[0];
    for (const n of names) {
      if (!targets.has(n)) targets.set(n, '');
      needs.set(n, [...(needs.get(n) ?? []), prerequisites]);
    }
    if (inline !== -1) for (const n of names) targets.set(n, `${targets.get(n)}${rule[2].slice(inline + 1).trimStart().replace(/^[@+-]+/, '')}\n`);
  }
  const expand = (str, depth) => str.replace(/\$[({]([A-Za-z_][\w.]*)[)}]/g, (m, name) => {
    if (name === 'MAKE') return 'make';
    const value = vars.get(name);
    return value === undefined ? `$${name}` : depth < 4 ? expand(value, depth + 1) : value;
  }).replace(/\$\$/g, '$');
  for (const [k, v] of targets) targets.set(k, expand(v, 0));
  for (const [k, v] of needs) needs.set(k, expand(v.join(' '), 0).split(/[\s|]+/).filter(Boolean));
  return { targets, needs, first };
}

function runMake(args, cwd, ctx) {
  let dir = cwd;
  let file = null;
  const targets = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-C' || a === '--directory') { if (args[i + 1]) dir = expandPath(args[++i], dir); continue; }
    if (a.startsWith('--directory=')) { dir = expandPath(a.slice(12), dir); continue; }
    if (a.startsWith('-C') && a.length > 2) { dir = expandPath(a.slice(2), dir); continue; }
    if (a === '-f' || a === '--file' || a === '--makefile') { file = args[++i]; continue; }
    if (/^--(file|makefile)=/.test(a)) { file = a.slice(a.indexOf('=') + 1); continue; }
    if (a === '-j' || a === '--jobs' || a === '-l' || a === '--load-average') { if (/^\d+(\.\d+)?$/.test(args[i + 1] ?? '')) i++; continue; }
    if (a.startsWith('-')) { if (MAKE_VALUE_OPTS.has(a)) i++; continue; }
    if (/^[A-Za-z_][\w.]*\s*(?:[:?+!]|::)?=/.test(a)) continue;
    targets.push(a);
  }
  if (/[$`]/.test(dir) || (file && /[$`]/.test(file))) return;
  const mf = file ? expandPath(file, dir) : ['GNUmakefile', 'makefile', 'Makefile'].map((n) => join(dir, n)).find((f) => existsSync(f));
  if (!mf || !existsSync(mf) || !statSync(mf).isFile()) return;
  let parsed;
  try {
    parsed = parseMakefile(readFileSync(mf, 'utf8'));
  } catch {
    return;
  }
  const names = targets.length ? targets : parsed.first ? [parsed.first] : [];
  const ran = new Set();
  const run = (t, label) => {
    if (ran.has(t)) return;
    ran.add(t);
    for (const line of (parsed.targets.get(t) ?? '').split('\n')) scanScript(line, dir, ctx, label);
  };
  for (const t of names) {
    for (const need of parsed.needs.get(t) ?? []) run(need, `make ${t} > ${need}`);
    run(t, `make ${t}`);
  }
}

// --- Shell scripts named for a release, or run with a release verb: the body is scanned, one nested level.
const SCRIPT_NAME = /(release|publish|deploy|ship)/i;
const SCRIPT_VERBS = new Set(['release', 'publish', 'deploy', 'ship', 'redeploy']);
const MAX_SCRIPT_BYTES = 256 * 1024;

function runShellScript(path, args, cwd, ctx, viaShell = true) {
  if (/[$`*?]/.test(path)) return false;
  const name = basename(path);
  if (!SCRIPT_NAME.test(name) && !SCRIPT_VERBS.has(args.find((a) => !a.startsWith('-')) ?? '')) return false;
  const file = expandPath(path, cwd);
  const written = ctx.written.get(file);
  if (written === undefined && (!existsSync(file) || !statSync(file).isFile() || statSync(file).size > MAX_SCRIPT_BYTES)) return false;
  const text = written ?? readFileSync(file, 'utf8');
  if (text.includes('\0')) return false;
  const pwsh = /\.ps1$/i.test(name);
  if (!viaShell && !pwsh && !/\.(sh|bash|zsh)$/.test(name) && !/^#!\s*\S*\/(env\s+)?(sh|bash|zsh|dash|ksh)\b/.test(text)) return false;
  const body = text.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
  scanScript(body, cwd, ctx, `${path}${args.length ? ` ${args.join(' ')}` : ''}`, pwsh);
  return true;
}

// --- Bucket and server uploads: the local source directory is gated like `check-dir`.
const AWS_VALUE_OPTS = new Set(['--profile', '--region', '--output', '--endpoint-url', '--ca-bundle', '--cli-read-timeout', '--cli-connect-timeout', '--query', '--color', '--cli-binary-format',
  '--exclude', '--include', '--acl', '--cache-control', '--content-type', '--content-disposition', '--content-encoding', '--content-language', '--expires', '--metadata', '--metadata-directive',
  '--sse', '--sse-c', '--sse-c-key', '--sse-kms-key-id', '--sse-c-copy-source', '--sse-c-copy-source-key', '--storage-class', '--grants', '--website-redirect', '--source-region', '--expected-size',
  '--page-size', '--request-payer', '--checksum-mode', '--checksum-algorithm', '--delete-exclude']);
const GSUTIL_VALUE_OPTS = new Set(['-o', '-i', '-u', '-h', '-a', '-x', '-j', '-s', '-z', '-D']);
const GCLOUD_VALUE_OPTS = new Set(['--project', '--account', '--configuration', '--impersonate-service-account', '--billing-project', '--format', '--verbosity', '--flags-file', '--access-token-file',
  '--additional-headers', '--content-type', '--cache-control', '--content-disposition', '--content-encoding', '--content-language', '--custom-time', '--exclude', '--storage-class', '--canned-acl',
  '--predefined-acl', '--predefined-default-object-acl', '--region', '--platform', '--image', '--source', '--service-account', '--memory', '--cpu', '--port', '--timeout', '--concurrency',
  '--set-env-vars', '--update-env-vars', '--env-vars-file', '--set-secrets', '--ingress', '--tag', '--revision-suffix', '--vpc-connector', '--vpc-egress', '--min-instances', '--max-instances',
  '--execution-environment', '--version', '--bucket', '--runtime', '--entry-point', '--trigger-topic', '--trigger-bucket', '--trigger-event', '--trigger-event-filters']);
const AZCOPY_VALUE_OPTS = new Set(['--exclude-pattern', '--include-pattern', '--exclude-path', '--include-path', '--exclude-regex', '--include-regex', '--include-after', '--include-before',
  '--block-size-mb', '--log-level', '--cap-mbps', '--from-to', '--metadata', '--content-type', '--content-encoding', '--content-disposition', '--content-language', '--cache-control',
  '--blob-type', '--block-blob-tier', '--page-blob-tier', '--blob-tags', '--list-of-files', '--list-of-versions', '--output-type', '--output-level', '--trusted-microsoft-suffixes', '--delete-destination',
  '--put-md5', '--check-md5', '--cpk-by-name', '--cpk-by-value']);
const RCLONE_VALUE_OPTS = new Set(['--config', '--transfers', '--checkers', '--exclude', '--include', '--filter', '--exclude-from', '--include-from', '--filter-from', '--files-from', '--bwlimit',
  '--log-file', '--log-level', '--stats', '--max-age', '--min-age', '--max-size', '--min-size', '--max-depth', '--backup-dir', '--suffix', '--order-by', '--retries', '--low-level-retries',
  '--timeout', '--contimeout', '--buffer-size', '--cache-dir', '--header', '--header-upload', '--user-agent', '--compare-dest', '--copy-dest', '--metadata-set', '--track-renames-strategy', '--cutoff-mode']);
const RSYNC_VALUE_OPTS = new Set(['-e', '--rsh', '--exclude', '--include', '--filter', '-f', '--exclude-from', '--include-from', '--files-from', '--log-file', '--log-file-format', '--password-file',
  '--chmod', '--chown', '--timeout', '--contimeout', '--bwlimit', '--max-size', '--min-size', '--max-delete', '--max-alloc', '--backup-dir', '--suffix', '--temp-dir', '-T', '--partial-dir', '--link-dest',
  '--compare-dest', '--copy-dest', '--rsync-path', '--port', '--address', '--sockopts', '--out-format', '--block-size', '-B', '--modify-window', '--iconv', '--checksum-choice', '--cc', '--compress-choice',
  '--zc', '--compress-level', '--zl', '--skip-compress', '--info', '--debug', '--usermap', '--groupmap', '--protocol', '--remote-option', '-M', '--read-batch', '--write-batch', '--only-write-batch',
  '--outbuf', '--stop-after', '--stop-at', '--mkpath']);
const SCP_VALUE_OPTS = new Set(['-P', '-i', '-o', '-c', '-F', '-S', '-l', '-J', '-D', '-X']);
const AZ_VALUE_OPTS = new Set(['-s', '--source', '-d', '--destination', '--destination-path', '-c', '--container-name', '--account-name', '--account-key', '--connection-string', '--sas-token',
  '--auth-mode', '--pattern', '--exclude-pattern', '--include-pattern', '--exclude-path', '--include-path', '--type', '--tier', '--content-type', '--content-encoding', '--content-cache',
  '--content-disposition', '--content-language', '--content-md5', '--metadata', '--max-connections', '--lease-id', '--if-match', '--if-none-match', '--if-modified-since', '--if-unmodified-since',
  '--subscription', '--output', '-o', '--query', '--blob-endpoint', '--socket-timeout', '--timeout', '--tags', '--validate-content', '--delete-destination']);

const isRcloneRemote = (a) => /^:?[A-Za-z0-9_][\w.-]*:/.test(a) && !/^[A-Za-z]:[\\/]/.test(a);
const isRsyncRemote = (a) => /^rsync:\/\//.test(a) || (/^[^/]+:/.test(a) && !/^[A-Za-z]:[\\/]/.test(a));
const isScpRemote = (a) => /^scp:\/\//.test(a) || isRsyncRemote(a);

function uploadRecord(manager, source, cwd, { recursive = true } = {}) {
  if (/[$`]/.test(source)) return { manager, upload: true, error: `\`${manager}\` uploads a directory shipsafe cannot resolve from this command ("${source}" uses shell expansion). Run \`shipsafe check-dir <dir>\` on it first, then upload exactly that directory.` };
  const dir = expandPath(source.replace(/\/+$/, '') || source, cwd);
  if (existsSync(dir) && statSync(dir).isFile()) return null;
  if (!recursive && !(existsSync(dir) && statSync(dir).isDirectory())) return null;
  return { manager, upload: true, dirs: [dir] };
}

function findBucketUpload(prog, args, cwd) {
  const has = (...flags) => args.some((a) => flags.includes(a) || flags.some((f) => a.startsWith(`${f}=`)));
  if (prog === 'aws') {
    const pos = deployPositionals(args, AWS_VALUE_OPTS);
    if (pos[0] !== 's3' || !['sync', 'cp'].includes(pos[1]) || !pos[3]) return null;
    const [src, dst] = [pos[2], pos[3]];
    if (!/^s3:\/\//i.test(dst) || /^s3:\/\//i.test(src)) return null;
    return uploadRecord(`aws s3 ${pos[1]}`, src, cwd, { recursive: pos[1] === 'sync' || has('--recursive') });
  }
  if (prog === 'gsutil') {
    const pos = deployPositionals(args, GSUTIL_VALUE_OPTS);
    if (!['rsync', 'cp', 'mv'].includes(pos[0]) || pos.length < 3) return null;
    const [src, dst] = [pos[pos.length - 2], pos[pos.length - 1]];
    if (!/^gs:\/\//i.test(dst) || /^gs:\/\//i.test(src)) return null;
    return uploadRecord(`gsutil ${pos[0]}`, src, cwd, { recursive: pos[0] === 'rsync' || has('-r', '-R', '--recursive') });
  }
  if (prog === 'gcloud') {
    const pos = deployPositionals(args, GCLOUD_VALUE_OPTS);
    if (pos[0] !== 'storage' || !['rsync', 'cp', 'mv'].includes(pos[1]) || pos.length < 4) return null;
    const [src, dst] = [pos[pos.length - 2], pos[pos.length - 1]];
    if (!/^gs:\/\//i.test(dst) || /^gs:\/\//i.test(src)) return null;
    return uploadRecord(`gcloud storage ${pos[1]}`, src, cwd, { recursive: pos[1] === 'rsync' || has('-r', '-R', '--recursive') });
  }
  if (prog === 'az') {
    const pos = deployPositionals(args, AZ_VALUE_OPTS);
    if (pos[0] !== 'storage' || pos[1] !== 'blob' || !['upload-batch', 'sync'].includes(pos[2])) return null;
    const src = optionValue(args, '--source') ?? optionValue(args, '-s');
    const manager = `az storage blob ${pos[2]}`;
    return src ? uploadRecord(manager, src, cwd) : { manager, upload: true, error: `\`${manager}\` names no source directory shipsafe can check; pass \`--source <dir>\` after \`shipsafe check-dir <dir>\`.` };
  }
  if (prog === 'azcopy') {
    const pos = deployPositionals(args, AZCOPY_VALUE_OPTS);
    if (!['copy', 'cp', 'sync'].includes(pos[0]) || !pos[2]) return null;
    const [src, dst] = [pos[1], pos[2]];
    if (!/^https?:\/\//i.test(dst) || /^https?:\/\//i.test(src)) return null;
    return uploadRecord(`azcopy ${pos[0]}`, src, cwd, { recursive: pos[0] === 'sync' || has('--recursive') });
  }
  if (prog === 'rclone') {
    const pos = deployPositionals(args, RCLONE_VALUE_OPTS);
    if (!['sync', 'copy', 'move', 'copyto', 'moveto'].includes(pos[0]) || !pos[2]) return null;
    const [src, dst] = [pos[1], pos[2]];
    if (!isRcloneRemote(dst) || isRcloneRemote(src)) return null;
    return uploadRecord(`rclone ${pos[0]}`, src, cwd);
  }
  if (prog === 'rsync' || prog === 'scp') {
    const opts = new Set(prog === 'rsync' ? RSYNC_VALUE_OPTS : SCP_VALUE_OPTS);
    for (const a of args) if (prog === 'rsync' ? /^-[a-zA-Z]+[eBTMf]$/.test(a) : /^-[a-zA-Z]+[PiocFSlJD]$/.test(a)) opts.add(a);
    const pos = deployPositionals(args, opts);
    if (pos.length < 2) return null;
    const dst = pos[pos.length - 1];
    const remote = prog === 'rsync' ? isRsyncRemote : isScpRemote;
    if (!remote(dst)) return null;
    const sources = pos.slice(0, -1).filter((a) => !remote(a));
    if (!sources.length) return null;
    const recursive = prog === 'rsync' ? true : args.some((a) => /^-[a-zA-Z]*r/.test(a));
    const found = [];
    for (const src of sources) {
      const r = uploadRecord(prog === 'rsync' ? 'rsync' : 'scp -r', src, cwd, { recursive });
      if (r?.error) return r;
      if (r) found.push(...r.dirs);
    }
    return found.length ? { manager: prog === 'rsync' ? 'rsync' : 'scp -r', upload: true, dirs: found } : null;
  }
  return null;
}

// --- JSR: the published set is TypeScript source by design, so only the leak rules apply to the directory.
function gitignoreMatcher(lines) {
  const rules = [];
  for (let raw of lines) {
    raw = raw.replace(/\r$/, '').replace(/(?<!\\)\s+$/, '');
    if (!raw || raw.startsWith('#') || raw.startsWith('!')) continue;
    const dirOnly = raw.endsWith('/');
    const body = raw.replace(/\/+$/, '');
    const anchored = body.includes('/');
    const re = globToRegex(body.replace(/^\/+/, '').replace(/^\*\*\/?/, ''));
    rules.push({ re, dirOnly, anchored, leadingStar: body.startsWith('**') });
  }
  return (rel, isDir) => {
    const segs = rel.split('/');
    for (const r of rules) {
      for (let k = 1; k <= segs.length; k++) {
        const last = k === segs.length;
        if (r.dirOnly && last && !isDir) continue;
        const candidate = r.anchored && !r.leadingStar ? segs.slice(0, k).join('/') : segs[k - 1];
        if (r.re.test(candidate)) return true;
      }
    }
    return false;
  };
}

function jsrExclude(dir) {
  const ignore = existsSync(join(dir, '.gitignore')) ? readFileSync(join(dir, '.gitignore'), 'utf8').split('\n') : [];
  const config = ['jsr.json', 'jsr.jsonc', 'deno.json', 'deno.jsonc'].map((n) => join(dir, n)).find((p) => existsSync(p));
  const publish = config ? readJsonFile(config)?.publish : null;
  const exclude = gitignoreMatcher([...ignore, ...(Array.isArray(publish?.exclude) ? publish.exclude.filter((x) => typeof x === 'string') : [])]);
  const include = Array.isArray(publish?.include) && publish.include.length ? gitignoreMatcher(publish.include.filter((x) => typeof x === 'string')) : null;
  return (rel, isDir) => {
    const top = rel.split('/')[0];
    if (top === '.git' || top === 'node_modules') return true;
    if (exclude(rel, isDir)) return true;
    return include ? !isDir && !include(rel, isDir) : false;
  };
}

function findJsrPublish(prog, args, cwd) {
  const pos = deployPositionals(args, new Set(['--token', '--config', '-c', '--set-version']));
  if (pos[0] !== 'publish' || args.includes('--dry-run')) return null;
  const dir = pos[1] && !/[$`]/.test(pos[1]) ? expandPath(pos[1], cwd) : cwd;
  const manager = `${prog} publish`;
  return { manager, deploy: true, dirs: [dir], exclude: jsrExclude(dir), note: `\`${manager}\` uploads this directory as it is (minus gitignored and excluded paths); TypeScript source is expected on JSR, so only the leak rules apply.` };
}

// --- Extension marketplaces and remote builders.
const VSCE_VALUE_OPTS = new Set(['-p', '--pat', '-t', '--target', '--baseContentUrl', '--baseImagesUrl', '--githubBranch', '--gitlabBranch', '-m', '--message', '--readme-path', '--changelog-path',
  '-o', '--out', '-r', '--registryUrl', '--namespace', '--azure-credential', '--dependencies', '--yarn', '--no-yarn']);

function findExtensionPublish(prog, args, cwd) {
  const pos = deployPositionals(args, VSCE_VALUE_OPTS);
  if (pos[0] !== 'publish') return null;
  const manager = `${prog} publish`;
  const files = pos.slice(1).filter((a) => /\.vsix$/i.test(a));
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--packagePath' || args[i] === '-i') { for (i++; i < args.length && !args[i].startsWith('-'); i++) files.push(args[i]); i--; } else if (args[i].startsWith('--packagePath=')) files.push(args[i].slice(14));
  }
  if (files.length) return { manager, release: true, ...expandAssets(files, cwd) };
  return { manager, release: true, error: `\`${manager}\` packages the extension during the upload, so shipsafe never sees what ships. Run \`${prog} package\`, then \`shipsafe check <name>-<version>.vsix\`, then \`${manager} --packagePath <name>-<version>.vsix\`.` };
}

const BUILD_DIRS = ['.vercel/output/static', 'dist', 'build', 'out', '.output/public'];
const REMOTE_BUILDERS = new Set(['fly', 'flyctl', 'railway', 'sam', 'cdk', 'serverless', 'sls', 'goreleaser', 'gradle', 'gradlew']);
const SAFE_FLAGS = new Set(['--help', '-h', '--version', '--dry-run']);

function remoteBuild(manager, cwd, how = 'builds remotely from source') {
  const local = BUILD_DIRS.map((d) => join(cwd, d)).find((d) => existsSync(d) && statSync(d).isDirectory());
  const hint = local ? ` A local build output exists at ${local}: \`shipsafe check-dir ${local}\` shows what a build like it ships.` : '';
  return { manager, deploy: true, error: `\`${manager}\` ${how}; shipsafe cannot see the artifact.${hint}` };
}

function findRemoteBuild(prog, args, cwd) {
  if (args.some((a) => SAFE_FLAGS.has(a))) return null;
  const pos = deployPositionals(args, GCLOUD_VALUE_OPTS);
  if (prog === 'fly' || prog === 'flyctl') {
    if (pos[0] === 'deploy') return remoteBuild('fly deploy', cwd);
    if (pos[0] === 'launch' && !args.includes('--no-deploy')) return remoteBuild('fly launch', cwd);
    return null;
  }
  if (prog === 'railway') return pos[0] === 'up' ? remoteBuild('railway up', cwd) : null;
  if (prog === 'gcloud') {
    if (pos[0] === 'run' && pos[1] === 'deploy' && args.some((a) => a === '--source' || a.startsWith('--source='))) return remoteBuild('gcloud run deploy --source', cwd);
    if (pos[0] === 'app' && pos[1] === 'deploy') return remoteBuild('gcloud app deploy', cwd);
    if (pos[0] === 'functions' && pos[1] === 'deploy') return remoteBuild('gcloud functions deploy', cwd, 'uploads and builds the source directory');
    return null;
  }
  if (prog === 'sam') return pos[0] === 'deploy' ? remoteBuild('sam deploy', cwd, 'packages and uploads in one step') : null;
  if (prog === 'cdk') return pos[0] === 'deploy' ? remoteBuild('cdk deploy', cwd, 'bundles and uploads in one step') : null;
  if (prog === 'serverless' || prog === 'sls') return pos[0] === 'deploy' ? remoteBuild(`${prog} deploy`, cwd, 'packages and uploads in one step') : null;
  if (prog === 'goreleaser') {
    if (pos.length && pos[0] !== 'release') return null;
    if (args.some((a) => a === '--snapshot' || a === '--skip-publish' || /^--skip(=|$)/.test(a) && (a.split('=')[1] ?? args[args.indexOf(a) + 1] ?? '').split(',').includes('publish'))) return null;
    return { manager: 'goreleaser release', deploy: true, error: '`goreleaser release` builds, archives and uploads in one run and names no artifact shipsafe can check. Run `goreleaser release --snapshot --clean` first, gate the archives under dist/ (`shipsafe check dist/*.tar.gz`), then release from the same tree.' };
  }
  if (prog === 'gradle' || prog === 'gradlew') {
    if (args.some((a) => a === '-m' || a === '--dry-run')) return null;
    const tasks = deployPositionals(args, new Set(['-p', '--project-dir', '-b', '--build-file', '-c', '--settings-file', '-I', '--init-script', '--console', '--max-workers', '-x', '--exclude-task', '-g', '--gradle-user-home', '--project-cache-dir', '-D', '-P', '--priority', '--warning-mode'])).filter((t) => /(^|:)publish[A-Za-z]*$/.test(t) && !/ToMavenLocal$/.test(t));
    return tasks.length ? { manager: `${prog === 'gradlew' ? './gradlew' : 'gradle'} ${tasks[0]}`, deploy: true, error: `\`${prog === 'gradlew' ? './gradlew' : 'gradle'} ${tasks.join(' ')}\` names no artifact shipsafe can check. Build first, run \`shipsafe check build/libs/<name>-<version>.jar\`, then publish from the same tree.` } : null;
  }
  return null;
}

function findMavenDeploy(prog, args) {
  const goals = deployPositionals(args, new Set(['-f', '--file', '-s', '--settings', '-gs', '--global-settings', '-pl', '--projects', '-P', '--activate-profiles', '-T', '--threads', '-rf', '--resume-from', '-t', '--toolchains', '-l', '--log-file', '-b', '--builder', '-D', '-am', '-amd']));
  if (!goals.some((g) => g === 'deploy' || g === 'deploy:deploy')) return null;
  return { manager: `${prog} deploy`, deploy: true, error: `\`${prog} deploy\` uploads whatever the build produces and names no artifact shipsafe can check. Run \`${prog} package\`, \`shipsafe check target/<name>-<version>.jar\`, then deploy from the same tree.` };
}

// --- Release-tag pushes (opt-in: askOnTagPush in .claude/shipsafe.json).
const GIT_GLOBAL_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix', '--list-cmds', '--attr-source']);
const GIT_PUSH_VALUE_OPTS = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo']);

function findGitPush(args, cwd) {
  let i = 0;
  let dir = cwd;
  while (i < args.length && args[i].startsWith('-')) {
    const a = args[i];
    if (a === '-C' && args[i + 1] !== undefined) { if (!/[$`]/.test(args[i + 1])) dir = expandPath(args[i + 1], dir); i += 2; continue; }
    i += !a.includes('=') && GIT_GLOBAL_VALUE_OPTS.has(a) ? 2 : 1;
  }
  if (args[i] !== 'push') return null;
  const rest = args.slice(i + 1);
  if (rest.some((a) => a === '-n' || a === '--dry-run' || a === '-d' || a === '--delete' || a === '--mirror')) return null;
  const pos = deployPositionals(rest, GIT_PUSH_VALUE_OPTS);
  const allTags = rest.includes('--tags') || rest.includes('--follow-tags');
  const refs = [];
  for (let k = 1; k < pos.length; k++) {
    if (pos[k] === 'tag' && pos[k + 1]) { refs.push(`refs/tags/${pos[++k]}`); continue; }
    const src = pos[k].replace(/^\+/, '').split(':')[0];
    if (src) refs.push(src);
  }
  const allBranches = rest.includes('--all') || rest.includes('--branches');
  return { manager: 'git push', tagPush: true, cwd: dir, allTags, allBranches, refspecs: pos.slice(1), refs, command: `git push ${rest.join(' ')}`.trim() };
}

function gitCommonDir(start) {
  for (let d = resolve(start); ; d = dirname(d)) {
    const dot = join(d, '.git');
    if (existsSync(dot)) {
      if (statSync(dot).isDirectory()) return { root: d, common: dot };
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, 'utf8'));
      const gitDir = m ? resolve(d, m[1].trim()) : null;
      const common = gitDir && existsSync(join(gitDir, 'commondir')) ? resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim()) : gitDir;
      return { root: d, common };
    }
    if (dirname(d) === d) return null;
  }
}

function localTagExists(common, name) {
  if (!common || !/^[\w.\/-]+$/.test(name)) return false;
  if (existsSync(join(common, 'refs', 'tags', name))) return true;
  const packed = join(common, 'packed-refs');
  return existsSync(packed) && readFileSync(packed, 'utf8').includes(` refs/tags/${name}\n`);
}

const tagWorkflows = (root) => workflowPushFilters(root, 'tags');

// Workflows whose `on.push.<key>` filter (`tags` or `branches`) is set: [{ file, globs }].
function workflowPushFilters(root, key) {
  const dir = join(root, '.github', 'workflows');
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    if (!/\.ya?ml$/i.test(name)) continue;
    const lines = readFileSync(join(dir, name), 'utf8').split(/\r?\n/);
    const indentOf = (l) => l.length - l.trimStart().length;
    const block = (from, indent) => { const end = lines.findIndex((l, j) => j > from && l.trim() && !l.trimStart().startsWith('#') && indentOf(l) <= indent); return lines.slice(from + 1, end === -1 ? lines.length : end); };
    const onAt = lines.findIndex((l) => /^(["']?on["']?|true):\s*(#.*)?$/.test(l));
    if (onAt === -1) continue;
    const onBlock = block(onAt, indentOf(lines[onAt]));
    const pushAt = onBlock.findIndex((l) => /^\s*push:\s*(#.*)?$/.test(l));
    if (pushAt === -1) continue;
    const pushBlock = (() => { const indent = indentOf(onBlock[pushAt]); const end = onBlock.findIndex((l, j) => j > pushAt && l.trim() && indentOf(l) <= indent); return onBlock.slice(pushAt + 1, end === -1 ? onBlock.length : end); })();
    const tagsAt = pushBlock.findIndex((l) => new RegExp(`^\\s*${key}:`).test(l));
    if (tagsAt === -1) continue;
    const inline = new RegExp(`^\\s*${key}:\\s*\\[(.*)\\]`).exec(pushBlock[tagsAt]);
    const items = inline ? inline[1].split(',') : [];
    if (!inline) for (let j = tagsAt + 1; j < pushBlock.length && /^\s*-\s/.test(pushBlock[j]); j++) items.push(pushBlock[j].replace(/^\s*-\s*/, ''));
    const globs = items.map((x) => x.trim().replace(/^(["'])(.*)\1$/, '$2').replace(/\s+#.*$/, '')).filter(Boolean);
    out.push({ file: `.github/workflows/${name}`, globs });
  }
  return out;
}

const refGlob = (glob) => new RegExp(`^${glob.split('**').map((part) => part.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\\\?/g, '[^/]')).join('[^/]*')).join('.*')}$`);

function tagGlobMatches(glob, tag) {
  if (glob.startsWith('!')) return false;
  const re = refGlob(glob);
  return re.test(tag) || re.test(`refs/tags/${tag}`);
}

function branchGlobMatches(glob, branch) {
  if (glob.startsWith('!')) return false;
  const braces = /^(.*)\{([^{}]*)\}(.*)$/.exec(glob);
  if (braces) return braces[2].split(',').some((alt) => branchGlobMatches(`${braces[1]}${alt}${braces[3]}`, branch));
  return refGlob(glob).test(branch);
}

// Branch keys under `pipelines: branches:` in bitbucket-pipelines.yml: [{ file, globs }].
function bitbucketBranchFilters(root) {
  const file = join(root, 'bitbucket-pipelines.yml');
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  const indentOf = (l) => l.length - l.trimStart().length;
  const pipelinesAt = lines.findIndex((l) => /^pipelines:\s*(#.*)?$/.test(l));
  if (pipelinesAt === -1) return [];
  const branchesAt = lines.findIndex((l, j) => j > pipelinesAt && /^\s+branches:\s*(#.*)?$/.test(l));
  if (branchesAt === -1) return [];
  const base = indentOf(lines[branchesAt]);
  let keyIndent = -1;
  const globs = [];
  for (let j = branchesAt + 1; j < lines.length; j++) {
    const l = lines[j];
    if (!l.trim() || l.trimStart().startsWith('#')) continue;
    const ind = indentOf(l);
    if (ind <= base) break;
    if (keyIndent === -1) keyIndent = ind;
    if (ind !== keyIndent) continue;
    const m = /^\s*(["']?)(.+?)\1:\s*(#.*)?$/.exec(l);
    if (m) globs.push(m[2]);
  }
  return globs.length ? [{ file: 'bitbucket-pipelines.yml', globs }] : [];
}

const gitRun = (cwd, args, input, env) => execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd, input, env, ...(input === undefined && { encoding: 'utf8' }), maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'] });
const PUSH_RULES = new Set(['sensitive-file', 'secret-token']);
const MAX_PUSH_BLOBS = 5000;

// The refs a branch push sends: [{ src, branch }], resolved against the local repository.
function pushedBranches(p, root) {
  const local = (name) => { try { gitRun(root, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`]); return true; } catch { return false; } };
  const current = () => { try { return gitRun(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).trim(); } catch { return null; } };
  if (p.allBranches) return gitRun(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n').filter(Boolean).map((b) => ({ src: b, branch: b }));
  const refs = p.refspecs;
  if (!refs.length) { const b = current(); return b ? [{ src: b, branch: b }] : []; }
  const out = [];
  for (let k = 0; k < refs.length; k++) {
    const raw = refs[k];
    if (raw === 'tag') { k++; continue; }
    if (/^refs\/tags\//.test(raw)) continue;
    const [src, dst] = raw.replace(/^\+/, '').split(':');
    if (!src || /[$`]/.test(raw)) continue;
    const srcRef = src === 'HEAD' ? 'HEAD' : src.replace(/^refs\/heads\//, '');
    if (srcRef !== 'HEAD' && !local(srcRef)) continue;
    const branch = (dst ?? (srcRef === 'HEAD' ? current() : srcRef))?.replace(/^refs\/heads\//, '');
    if (branch) out.push({ src: srcRef, branch });
  }
  return out;
}

// Files added or changed by every commit the push sends that no remote-tracking ref holds yet.
function scanPushedCommits(root, src, config) {
  const commits = gitRun(root, ['rev-list', src, '--not', '--remotes']).split('\n').filter(Boolean);
  const blobs = new Map();
  for (const c of commits) {
    for (const line of gitRun(root, ['diff-tree', '-r', '--root', '--no-commit-id', '--diff-filter=AM', c]).split('\n')) {
      const m = /^:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) [AM]\t(.+)$/.exec(line);
      if (m && m[1] !== '160000' && !blobs.has(m[2])) blobs.set(m[2], m[3]);
    }
    if (blobs.size > MAX_PUSH_BLOBS) throw new GuardError(`the push sends more than ${MAX_PUSH_BLOBS} new files; check it with a secret scanner before pushing`);
  }
  const findings = [];
  const record = (path, hits) => {
    for (const [rule, detail] of hits) {
      if (!PUSH_RULES.has(rule) || findings.some((f) => f.rule === rule && f.path === path)) continue;
      const allow = config.allow.find((a) => a.rule === rule && a.re.test(path));
      if (allow) allow.used = true;
      findings.push({ rule, path, detail, allowed: !!allow, reason: allow?.reason });
    }
  };
  if (blobs.size) {
    const shas = [...blobs.keys()];
    const out = gitRun(root, ['cat-file', '--batch'], `${shas.join('\n')}\n`);
    let at = 0;
    for (const sha of shas) {
      const nl = out.indexOf(10, at);
      const header = out.toString('utf8', at, nl).split(' ');
      const size = Number(header[2]);
      const data = out.subarray(nl + 1, nl + 1 + size);
      at = nl + 1 + size + 1;
      record(blobs.get(sha), [...scanPath(blobs.get(sha)), ...scanContent(data)]);
    }
  }
  return { commits: commits.length, files: blobs.size, findings };
}

function branchPushConfig(root) {
  const pkg = join(root, 'package.json');
  if (!existsSync(pkg)) return parseConfig({});
  try {
    return parseConfig(JSON.parse(readFileSync(pkg, 'utf8')));
  } catch (e) {
    throw new GuardError(`${pkg} is not valid JSON: ${e.message}`);
  }
}

// Deploy branches: the opt-in's own list plus branches a CI file runs on push for: [{ glob, source }].
function deployBranches(opt, root) {
  const listed = Array.isArray(opt.value) ? opt.value.filter((b) => typeof b === 'string' && b) : [];
  const out = listed.map((glob) => ({ glob, source: relative(root, opt.source).split('\\').join('/') }));
  for (const w of [...workflowPushFilters(root, 'branches'), ...bitbucketBranchFilters(root)]) for (const glob of w.globs) out.push({ glob, source: w.file });
  return out;
}

function branchPushOptIn(cwd) {
  const opt = localOptIn(cwd, 'askOnBranchPush');
  if (opt.error) return opt;
  if (opt.value === undefined || opt.value === false) return { on: false };
  if (opt.value !== true && !(Array.isArray(opt.value) && opt.value.every((b) => typeof b === 'string'))) return { error: `askOnBranchPush in ${opt.source} must be true or a list of branch names.` };
  return { ...opt, on: true };
}

function evaluateBranchPush(p) {
  const opt = branchPushOptIn(p.cwd);
  if (opt.error) return opt.error;
  if (!opt.on) return null;
  const git = gitCommonDir(p.cwd);
  if (!git) return null;
  const targets = deployBranches(opt, git.root);
  if (!targets.length) return null;
  let pushed;
  try {
    pushed = pushedBranches(p, git.root);
  } catch {
    return null;
  }
  const hits = pushed.map((b) => ({ ...b, why: targets.filter((t) => branchGlobMatches(t.glob, b.branch)).map((t) => t.source) })).filter((b) => b.why.length);
  if (!hits.length) return null;
  const reasons = [];
  for (const b of hits) {
    const where = `\`${p.command}\` lands on ${b.branch}, which ${[...new Set(b.why)].join(' and ')} treats as a deploy branch`;
    let r;
    try {
      const config = branchPushConfig(git.root);
      r = scanPushedCommits(git.root, b.src, config);
    } catch (e) {
      reasons.push(`${where}, and shipsafe could not read the commits it sends (${e.message}). Check them with a secret scanner before pushing.`);
      continue;
    }
    const blocking = r.findings.filter((f) => !f.allowed);
    if (!blocking.length) continue;
    const lines = blocking.map((f) => `FAIL  ${f.rule.padEnd(18)} ${f.path}${f.detail ? `: ${f.detail}` : ''}`);
    const rules = [...new Set(blocking.map((f) => f.rule))].map((k) => `${k} = ${RULES[k]}`);
    reasons.push(`${where}. The ${r.commits} commit(s) it sends add:\n${lines.join('\n')}\nFAIL  ${blocking.length} finding(s). ${rules.join('; ')}\nA later commit that deletes a file still ships it in history: rewrite the commits before pushing, and rotate any real secret. A false positive takes an allow entry with a reason under "shipsafe" in ${join(git.root, 'package.json')}.`);
  }
  return reasons.length ? `${reasons.join('\n')}\n(askOnBranchPush is on in ${opt.source})` : null;
}

function evaluatePrMerge(p) {
  const opt = branchPushOptIn(p.cwd);
  if (opt.error) return opt.error;
  if (!opt.on) return null;
  const git = gitCommonDir(p.cwd);
  if (!git) return null;
  const targets = deployBranches(opt, git.root);
  if (!targets.length) return null;
  const list = [...new Set(targets.map((t) => t.glob))].join(', ');
  const sources = [...new Set(targets.map((t) => t.source))].join(' and ');
  return `\`${p.command}\` merges on the server, so shipsafe cannot see the base branch or scan the commits from here. If the base is ${list} (${sources}), this merge deploys. Check the pull request's commits for credential files and secrets before merging. (askOnBranchPush is on in ${opt.source})`;
}

function evaluateTagPush(p) {
  const opt = localOptIn(p.cwd, 'askOnTagPush');
  if (opt.error) return opt.error;
  if (!opt.on) return null;
  const git = gitCommonDir(p.cwd);
  const workflows = git ? tagWorkflows(git.root) : [];
  const triggered = workflows.map((w) => w.file).join(', ');
  if (p.allTags) {
    return `\`${p.command}\` pushes tags, and a tag push is a release when a workflow listens for it${triggered ? ` (${triggered} runs on tag pushes)` : ' (no workflow in .github/workflows was found to run on tag pushes)'}. Gate the artifact that workflow publishes before the tag goes out, then push the tag by name. (askOnTagPush is on in ${opt.source})`;
  }
  if (!workflows.length) return null;
  const tags = p.refs.map((ref) => ref.replace(/^refs\/tags\//, '')).filter((tag, k) => p.refs[k].startsWith('refs/tags/') || localTagExists(git?.common, tag) || workflows.some((w) => !w.globs.length || w.globs.some((g) => tagGlobMatches(g, tag))));
  if (!tags.length) return null;
  const hits = workflows.filter((w) => !w.globs.length || tags.some((t) => w.globs.some((g) => tagGlobMatches(g, t)))).map((w) => w.file);
  if (!hits.length) return null;
  return `\`${p.command}\` pushes tag ${tags.join(', ')}; ${hits.join(', ')} runs on tag pushes and would release from that commit. Gate the artifact it publishes first, then push the tag. (askOnTagPush is on in ${opt.source})`;
}

function scanSegment(raw, cwd, ctx) {
  if (ctx.depth > MAX_NESTING) throw new GuardError('the command nests shells or runners too deeply');
  const seg = stripKeywords(raw);
  let execCwd = cwd;
  const t = unwrap(seg, (dir) => { if (dir && !/[$`]/.test(dir)) execCwd = expandPath(dir, execCwd); });
  if (!t.length) return cwd;
  if (execCwd !== cwd) {
    scanSegment(Object.assign(t.slice(), { stdin: seg.stdin, redirs: seg.redirs, piped: seg.piped }), execCwd, { ...ctx, wrapped: true });
    return cwd;
  }
  const prog = basename(t[0]).replace(/\.(?:exe|cmd|bat)$/i, '').replace(/^(.+?)@.*$/, '$1').replace(/^eas-cli$/, 'eas');
  const inner = (text, extra = {}) => scanCommand(text, cwd, { ...ctx, pwsh: false, depth: ctx.depth + 1, ...extra });
  const nested = (tokens, computed = ctx.computed) => scanSegment(tokens, cwd, { ...ctx, depth: ctx.depth + 1, computed });
  if (ctx.pwsh && PWSH_CD.has(prog)) {
    const at = t.findIndex((a) => /^-(?:literal)?path$/i.test(a));
    const target = at === -1 ? t.slice(1).find((a) => !a.startsWith('-')) : t[at + 1];
    return target && !/[$`]/.test(target) ? expandPath(target, cwd) : cwd;
  }
  if (prog === 'cd' || prog === 'pushd') {
    let k = 1;
    while (/^-[LP]+$/.test(t[k] ?? '')) k++;
    if (t[k] === '--') k++;
    if (t !== seg && seg.slice(0, seg.length - t.length).some((token) => basename(token) === 'env')) return cwd;
    const target = t[k];
    if (target === undefined) return homedir();
    if (target && target !== '-' && (!target.startsWith('-') || t[k - 1] === '--') && !/[$`]/.test(target)) return expandPath(target, cwd);
    return cwd;
  }
  const step = matchShipStep(t, cwd, ctx);
  if (step) {
    ctx.out.push(step);
    return cwd;
  }
  if (SHELLS.has(prog)) {
    let k = 1;
    for (; /^[-+]./.test(t[k] ?? ''); k++) {
      const flag = t[k];
      if (flag === '--') { k++; break; }
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(flag)) {
        if (t[k + 1] !== undefined) inner(t[k + 1]);
        return cwd;
      }
      if (flag === '--help' || flag === '--version') return cwd;
      if (flag === '-s') { k = t.length; break; }
      if (['-o', '+o', '-O', '+O', '--rcfile', '--init-file'].includes(flag)) k++;
    }
    const wrapped = t[k] && t[k] !== '-' ? matchShipStep(t.slice(k), cwd, ctx, true) : null;
    if (wrapped) ctx.out.push(wrapped);
    else if (t[k] && t[k] !== '-') runShellScript(t[k], t.slice(k + 1), cwd, ctx);
    else scanStdin(seg, cwd, ctx, inner);
    return cwd;
  }
  if (prog === 'source' || prog === '.') {
    if (t[1]) runShellScript(t[1], t.slice(2), cwd, ctx);
    return cwd;
  }
  if (prog === 'pwsh' || prog === 'powershell') {
    const at = t.findIndex((a, k) => k > 0 && /^[-/](?:c|command|f|file)$/i.test(a));
    const bare = t.findIndex((a, k) => k > 0 && !/^[-/]/.test(a) && !/^[-/](?:ex|ep|executionpolicy|v|version|wd|workingdirectory|w|windowstyle|o|of|outputformat|if|inputformat|config|configurationname|settingsfile)$/i.test(t[k - 1]));
    const file = at === -1 ? prog === 'pwsh' || /\.ps1$/i.test(t[bare] ?? '') : /^.f/i.test(t[at]);
    const rest = at === -1 ? (bare === -1 ? [] : t.slice(bare)) : t.slice(at + 1);
    if (!rest.length) return cwd;
    if (file) runShellScript(rest[0].replace(/\\/g, '/'), rest.slice(1), cwd, ctx);
    else inner(rest.join(' '), { pwsh: true });
    return cwd;
  }
  if (prog === 'cmd') {
    const at = t.findIndex((a) => /^\/[ck]$/i.test(a));
    if (at !== -1) inner(t.slice(at + 1).join(' '));
    return cwd;
  }
  if (ctx.pwsh && (prog === 'invoke-expression' || prog === 'iex')) {
    inner(t.slice(1).filter((a) => !/^-command$/i.test(a)).join(' '), { pwsh: true });
    return cwd;
  }
  if (ctx.pwsh && (prog === 'start-process' || prog === 'saps' || prog === 'start')) {
    const list = t.findIndex((a) => /^-arg/i.test(a));
    const name = t.findIndex((a) => /^-filepath$/i.test(a));
    const file = name === -1 ? t[1] : t[name + 1];
    let end = list + 1;
    while (list !== -1 && end < t.length && !/^-(?:wait|nonewwindow|passthru|workingdirectory|verb|windowstyle|redirect\w+)$/i.test(t[end])) end++;
    if (file) nested([file, ...(list === -1 ? [] : t.slice(list + 1, end).join(' ').split(/[\s,]+/).filter(Boolean))]);
    return cwd;
  }
  if (prog === 'script') {
    const at = t.findIndex((a) => /^-[a-zA-Z]*c$/.test(a) || a === '--command');
    if (at !== -1) { if (t[at + 1]) inner(t[at + 1]); return cwd; }
    let k = 1;
    while (t[k]?.startsWith('-')) k += t[k] === '-t' ? 2 : 1;
    nested(t.slice(k + 1));
    return cwd;
  }
  if (INLINE_CODE[prog] && scanInlineCode(prog, t, cwd, ctx)) return cwd;
  if (prog === 'tmux' || prog === 'screen') {
    for (const arg of t.slice(1)) if (/\s/.test(arg)) inner(arg);
    return cwd;
  }
  if (prog === 'parallel') {
    const stop = t.findIndex((a) => /^:::/.test(a));
    let k = 1;
    while (t[k]?.startsWith('-')) k += /^-[jNnaIS]$|^--(?:jobs|joblog|results|delay|retries|timeout|arg-file|colsep|max-args)$/.test(t[k]) ? 2 : 1;
    const words = t.slice(k, stop === -1 ? t.length : stop);
    if (words.length === 1) inner(words[0], { computed: true });
    else nested(words, true);
    return cwd;
  }
  if (t[0].includes('/') || /\.(sh|bash|zsh|ps1)$/i.test(t[0])) {
    if (runShellScript(t[0], t.slice(1), cwd, ctx, false)) return cwd;
  }
  if (prog === 'eval') {
    inner(t.slice(1).join(' '));
    return cwd;
  }
  if (prog === 'xargs') {
    let i = 1;
    while (i < t.length && t[i].startsWith('-')) i += XARGS_VALUE_OPTS.has(t[i]) ? 2 : 1;
    nested(t.slice(i), true);
    return cwd;
  }
  if (prog === 'find') {
    const i = t.findIndex((a) => a === '-exec' || a === '-execdir' || a === '-ok' || a === '-okdir');
    if (i !== -1) {
      const rest = t.slice(i + 1);
      const stop = rest.findIndex((a) => a === ';' || a === '+');
      nested(stop === -1 ? rest : rest.slice(0, stop), true);
    }
    return cwd;
  }
  if (RUNNERS.has(prog)) {
    nested(stripRunnerOpts(t.slice(1), { ...ctx, cwd, depth: ctx.depth + 1 }));
    return cwd;
  }
  if (prog === 'make' || prog === 'gmake') {
    runMake(t.slice(1), cwd, ctx);
    return cwd;
  }
  if (prog === 'git') {
    const r = findGitPush(t.slice(1), cwd);
    if (r) ctx.out.push({ ...r, dryRun: false, computed: ctx.computed });
    return cwd;
  }
  if (['aws', 'gsutil', 'az', 'azcopy', 'rclone', 'rsync', 'scp'].includes(prog) || (prog === 'gcloud' && t[1] === 'storage')) {
    const r = findBucketUpload(prog, t.slice(1), cwd);
    if (r) ctx.out.push({ ...r, cwd, dryRun: false, computed: ctx.computed, deploy: true });
    return cwd;
  }
  if (prog === 'jsr' || prog === 'deno') {
    const r = findJsrPublish(prog, t.slice(1), cwd);
    if (r) ctx.out.push({ ...r, cwd, dryRun: false, computed: ctx.computed });
    return cwd;
  }
  if (prog === 'vsce' || prog === 'ovsx') {
    const r = findExtensionPublish(prog, t.slice(1), cwd);
    if (r) ctx.out.push({ ...r, cwd, dryRun: false, computed: ctx.computed });
    return cwd;
  }
  if (REMOTE_BUILDERS.has(prog) || prog === 'gcloud') {
    const r = findRemoteBuild(prog, t.slice(1), cwd);
    if (r) ctx.out.push({ ...r, cwd, dryRun: false, computed: ctx.computed });
    return cwd;
  }
  if (/^python(\d(\.\d+)?)?$/.test(prog) && t[1] === '-m' && t[2]) return nested(t.slice(2));
  if (prog === 'pipx' && t[1] === 'run') { nested(stripRunnerOpts(t.slice(2), { ...ctx, cwd, depth: ctx.depth + 1 })); return cwd; }
  if (prog === 'uv' && (t[1] === 'run' || (t[1] === 'tool' && t[2] === 'run'))) { nested(stripRunnerOpts(t.slice(t[1] === 'run' ? 2 : 3), { ...ctx, cwd, depth: ctx.depth + 1 })); return cwd; }
  if (PY_RS_PUBLISHERS.has(prog)) {
    const r = findPyRsPublish(prog, t.slice(1), cwd);
    if (r) ctx.out.push({ ...r, cwd, dryRun: false, computed: ctx.computed, release: !r.cargo });
    return cwd;
  }
  if (['dotnet', 'nuget', 'gem', 'mvn', 'mvnw', 'helm'].includes(prog)) {
    const r = findPackageUpload(prog, t.slice(1), cwd);
    if (r && (r.assets || r.error)) ctx.out.push({ ...r, cwd, dryRun: false, computed: ctx.computed, release: true });
    else if (prog === 'mvn' || prog === 'mvnw') { const m = findMavenDeploy(prog, t.slice(1)); if (m) ctx.out.push({ ...m, cwd, dryRun: false, computed: ctx.computed }); }
    return cwd;
  }
  if (['docker', 'podman', 'docker-compose', 'podman-compose'].includes(prog)) {
    const run = t.findIndex((a, k) => k > 0 && (a === 'run' || a === 'exec'));
    const program = run === -1 ? -1 : t.findIndex((a, k) => k > run && (MANAGERS.has(basename(a)) || SHELLS.has(basename(a)) || RUNNERS.has(basename(a))));
    if (program !== -1) { scanElsewhere(`${prog} ${t[run]}`, cwd, ctx, (there) => scanSegment(t.slice(program), cwd, there)); return cwd; }
    const r = findImagePush(prog, t.slice(1));
    if (r?.prog && !r.skipScan && (t[0] !== prog || t !== seg || ctx.wrapped)) r.skipScan = 'the push uses a wrapped or explicitly selected executable. Save from the same image store';
    if (r) ctx.out.push({ ...r, cwd, dryRun: false, computed: ctx.computed, image: true });
    return cwd;
  }
  if (prog === 'xcrun' || prog === 'notarytool') {
    let k = 1;
    if (prog === 'xcrun') {
      let find = false;
      for (; k < t.length && t[k].startsWith('-'); k++) {
        if (t[k] === '--') { k++; break; }
        if (XCRUN_EXIT_OPTS.has(t[k])) return cwd;
        if (t[k] === '-f' || t[k] === '--find') find = true;
        if (t[k] === '-r' || t[k] === '--run') find = false;
        if (XCRUN_VALUE_OPTS.has(t[k])) k++;
      }
      if (find || basename(t[k] ?? '') !== 'notarytool') return cwd;
      k++;
    }
    const r = findNotarySubmit(t.slice(k), cwd);
    if (r) ctx.out.push({ ...r, cwd, dryRun: false, computed: ctx.computed, release: true });
    return cwd;
  }
  if (prog === 'ssh') {
    if (sshLoadsImage(t.slice(1))) ctx.out.push({ manager: `${prog} docker load`, cwd, dryRun: false, computed: ctx.computed, image: true, loadOverSsh: true });
    else scanElsewhere(prog, cwd, ctx, (there) => {
      if (sshCommand(t.slice(1))) scanCommand(sshCommand(t.slice(1)), cwd, there);
      else if (seg.stdin?.text) scanCommand(seg.stdin.text, cwd, there);
    });
    return cwd;
  }
  if (prog === 'gh') {
    if (t[1] === 'pr' && t[2] === 'merge' && !t.includes('--help')) {
      ctx.out.push({ manager: 'gh pr merge', prMerge: true, cwd, dryRun: false, computed: ctx.computed, command: t.join(' ') });
      return cwd;
    }
    const merge = findApiMerge(t.slice(1));
    if (merge) {
      ctx.out.push({ manager: 'gh api', prMerge: true, cwd, dryRun: false, computed: ctx.computed, command: merge });
      return cwd;
    }
    const workflow = findWorkflowRun(t.slice(1));
    if (workflow) {
      ctx.out.push({ ...workflow, manager: 'gh workflow run', workflowRun: true, cwd, dryRun: false, computed: ctx.computed });
      return cwd;
    }
    const r = findReleaseAssets(t.slice(1), cwd);
    if (r) ctx.out.push({ ...r, manager: 'gh release', cwd, dryRun: false, computed: ctx.computed, release: true });
    return cwd;
  }
  if (prog in DEPLOY_VALUE_OPTS || prog === 'ntl') {
    const d = findDeploy(prog, t.slice(1), cwd);
    if (d) ctx.out.push({ ...d, cwd, dryRun: false, computed: ctx.computed, deploy: true });
    return cwd;
  }
  if (ORCHESTRATORS.has(prog)) {
    if (orchestratorPublishes(prog, t.slice(1))) ctx.out.push({ cwd, dryRun: false, computed: false, manager: prog === 'lerna' || prog === 'changeset' ? `${prog} publish` : prog, orchestrator: true });
    return cwd;
  }
  if (!MANAGERS.has(prog)) return cwd;
  const args = t.slice(1);
  const first = firstPositional(args);
  if (first !== -1 && ORCHESTRATORS.has(args[first])) return nested(args.slice(first));
  if (first !== -1 && (args[first] === 'run' || args[first] === 'run-script')) {
    const prefix = prog === 'npm' ? optionValue(args, '--prefix') : undefined;
    if (!prefix || !/[$`]/.test(prefix)) runScript(prog, args.slice(first + 1), prefix ? expandPath(prefix, cwd) : cwd, ctx);
    return cwd;
  }
  if (first !== -1 && RUNNER_SUBCOMMANDS.has(args[first]) && !(prog === 'yarn' && args[first] === 'x')) {
    nested(stripRunnerOpts(args.slice(first + 1), { ...ctx, cwd, depth: ctx.depth + 1 }));
    return cwd;
  }
  const pos = positionals(args);
  const dryRun = args.some((a) => a === '--dry-run' || a === '--dry-run=true');
  const base = { cwd, dryRun, computed: ctx.computed, tag: optionValue(args, '--tag'), access: optionValue(args, '--access'), registry: optionValue(args, '--registry') };
  if (prog === 'yarn' && pos[0] === 'npm' && pos[1] === 'publish') {
    ctx.out.push({ ...base, manager: 'yarn npm', tarballArg: null, unsupported: true });
    return cwd;
  }
  if (prog === 'npm' && pos[0] === 'stage' && pos[1] === 'approve') {
    ctx.out.push({ ...base, manager: 'npm stage approve', stageApprove: true });
    return cwd;
  }
  const idx = prog === 'npm' && /^publ?i?s?$/.test(pos[0] ?? '') && 'publish'.startsWith(pos[0]) ? 0 : pos.indexOf('publish');
  if (idx === -1) return cwd;
  if (prog === 'npm' && idx === 1 && pos[0] === 'stage') {
    ctx.out.push({ ...base, manager: 'npm stage', tarballArg: pos[2] ?? null, unsupported: false });
    return cwd;
  }
  if (idx > 0 && NON_PUBLISH_COMMANDS.has(pos[0])) return cwd;
  ctx.out.push({ ...base, manager: prog, tarballArg: pos[idx + 1] ?? null, unsupported: false });
  if (!dryRun && !/\.(tgz|tar\.gz)$/i.test(pos[idx + 1] ?? '')) publishLifecycle(prog, pos[idx + 1] && !/[$`]/.test(pos[idx + 1]) ? expandPath(pos[idx + 1], cwd) : cwd, ctx);
  return cwd;
}

function scanCommand(command, cwd, ctx) {
  const at = new Map([[0, cwd]]);
  let prev = null;
  for (const seg of ctx.pwsh ? tokenizePwsh(command) : tokenize(command)) {
    const known = seg.scope.findLastIndex((id) => at.has(id));
    const here = at.get(seg.scope[known]);
    const id = seg.scope[seg.scope.length - 1];
    seg.from = seg.piped ? prev : null;
    if (seg.stdin?.text !== undefined && ['cat', 'tee'].includes(basename(seg[0]))) {
      const target = seg.redirs.find((r) => r.op === '>' || r.op === '>|')?.target ?? (basename(seg[0]) === 'tee' ? seg[1] : undefined);
      if (target && !/[$`]/.test(target)) ctx.written.set(expandPath(target, here), seg.stdin.text);
    }
    at.set(id, scanSegment(seg, here, ctx));
    prev = seg;
  }
}

function scanStdin(seg, cwd, ctx, inner) {
  const { stdin, from } = seg;
  if (stdin?.text !== undefined) return inner(stdin.text);
  if (stdin?.file) return runShellScript(stdin.file, [], cwd, ctx);
  if (!from) return;
  const [head, ...args] = unwrap(stripKeywords(from));
  const prog = basename(head ?? '');
  if (prog === 'cat' && from.stdin?.text !== undefined) return inner(from.stdin.text);
  if (prog === 'cat') { for (const file of args.filter((a) => !a.startsWith('-'))) runShellScript(file, [], cwd, ctx); return; }
  if (prog === 'echo' || prog === 'printf') inner(args.filter((a) => !/^-[neE]+$/.test(a)).join(' ').replace(/\\n/g, '\n'));
}

const INLINE_CODE = { node: /^(?:-e|-p|-pe|--eval|--print)$/, bun: /^(?:-e|--eval)$/, python: /^-c$/, python3: /^-c$/, perl: /^-[a-zA-Z]*e$/, ruby: /^-e$/ };
const SPAWN_CALL = /\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|system|popen|Popen|run|call|check_call|check_output)\s*\(|\bBun\.\$|\bsystem\b/;
const INLINE_PUBLISH = /\b(npm|pnpm|yarn|bun|twine|cargo|uv|poetry)\b[\s"',[\]()]+(publish|upload)\b/;

// DECISION: a publish inside node -e or python -c is matched as text next to a process-spawning call, not parsed as that language, because the hook must stay small and a printed or searched "npm publish" must stay silent.
function scanInlineCode(prog, t, cwd, ctx) {
  const at = t.findIndex((a, k) => k > 0 && INLINE_CODE[prog].test(a));
  if (at === -1 || t[at + 1] === undefined) return false;
  const hit = SPAWN_CALL.test(t[at + 1]) && !t[at + 1].includes('--dry-run') && INLINE_PUBLISH.exec(t[at + 1]);
  if (hit) ctx.out.push({ manager: `${hit[1]} ${hit[2]}`, elsewhere: `code passed to ${prog} ${t[at]}`, cwd, dryRun: false, computed: ctx.computed });
  return true;
}

function isRegistryPublish(p) {
  return !p.dryRun && (p.tarballArg !== undefined || p.orchestrator || p.cargo || p.elsewhere || (p.release && !/^(?:gh release|notarytool submit)$/.test(p.manager)));
}

// DECISION: only registry publishes are reported from a command that runs on another host or in a container, not deploys or uploads, because their files are not on this machine and every other family would only ask about paths that do not exist here.
function scanElsewhere(label, cwd, ctx, scan) {
  const out = [];
  scan({ ...ctx, out, pwsh: false, depth: ctx.depth + 1, written: new Map() });
  const hit = out.find(isRegistryPublish);
  if (hit) ctx.out.push({ manager: hit.tarballArg !== undefined ? `${hit.manager} publish` : hit.manager, elsewhere: label, cwd, dryRun: false, computed: ctx.computed });
}

function findApiMerge(args) {
  if (args[0] !== 'api') return null;
  const text = args.join(' ');
  if (args.includes('graphql')) return /\b(?:mergePullRequest|enablePullRequestAutoMerge|mergeBranch)\b/.test(text) ? 'gh api graphql merge' : null;
  const path = args.find((a) => /(?:^|\/)repos\/[^/]+\/[^/]+\/(?:pulls\/[^/]+\/merge|merges)$/.test(a));
  if (!path) return null;
  const method = (optionValue(args, '--method') ?? optionValue(args, '-X') ?? args.find((a) => /^-X./.test(a))?.slice(2) ?? (args.some((a) => /^(?:-f|-F|--field|--raw-field|--input)(?:=|$)/.test(a)) ? 'POST' : 'GET')).toUpperCase();
  return method === (path.endsWith('/merges') ? 'POST' : 'PUT') ? `gh api ${path}` : null;
}

export function findPublishes(command, startCwd, { pwsh = false, out = [] } = {}) {
  const shipCfg = { cache: new Map(), errors: [] };
  scanCommand(command, startCwd, { out, depth: 0, computed: false, shipCfg, pwsh, written: new Map() });
  if (out.length) for (const e of shipCfg.errors) out.push({ manager: 'ship step', shipConfigError: e.source, cwd: startCwd, dryRun: false, computed: false });
  return out;
}

function evaluateDeploy(p) {
  if (p.error) return p.error;
  for (const dir of p.dirs) {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return `\`${p.manager}\` ${p.upload ? 'source' : 'output'} directory not found: ${dir}. Build first, then run \`shipsafe check-dir ${dir}\`.`;
    let r;
    try {
      r = checkDirectory(dir, { exclude: p.exclude });
    } catch (e) {
      return `shipsafe could not check ${dir}: ${e.message}`;
    }
    if (!r.pass) return `${p.note ? `${p.note}\n` : ''}shipsafe check-dir failed for ${dir}:\n${formatReport(r)}`;
  }
  return null;
}

function evaluateRelease(p) {
  if (p.error) return p.error;
  for (const file of p.assets) {
    if (OPAQUE_PACKAGE.test(file)) return `${p.manager === 'gh release' ? 'release asset' : `\`${p.manager}\` upload`} ${file} is an installer or disk image shipsafe cannot read. It usually wraps an app bundle or a build directory: run \`shipsafe check-dir <that directory>\` (or \`shipsafe check\` on a zip of it) before you package it, then upload.`;
    if (p.manager !== 'notarytool submit' && !SCANNABLE_ASSET.test(file)) {
      if (NESTED_ARCHIVE.test(file)) return `release asset ${file} is an archive shipsafe cannot scan yet. Check its contents yourself, or attach a .tgz that passes \`shipsafe check\`.`;
      continue;
    }
    if (!existsSync(file) || !statSync(file).isFile()) return `${p.manager === 'gh release' ? 'release asset' : `\`${p.manager}\` upload`} not found: ${file}`;
    let r;
    try {
      r = checkTarball(file, undefined, { asset: true });
    } catch (e) {
      return `shipsafe could not check ${file}: ${e.message}`;
    }
    if (!r.pass) return `shipsafe check failed for ${p.manager === 'gh release' ? 'release asset' : 'upload'} ${file}:\n${formatReport(r)}`;
  }
  return null;
}

function workflowScalar(value) {
  const single = /^'((?:''|[^'])*)'[ \t]*(?:#.*)?$/.exec(value);
  if (single) return single[1].replace(/''/g, "'");
  const double = /^("(?:\\.|[^"\\])*")[ \t]*(?:#.*)?$/.exec(value);
  if (double) {
    try { return JSON.parse(double[1]); } catch { return double[1].slice(1, -1); }
  }
  return value.replace(/(?:^|[ \t]+)#.*$/, '').trimEnd();
}

function workflowTitle(body) {
  return workflowScalar(/^\uFEFF?(?:name|"name"|'name')[ \t]*:[ \t]+([^\r\n]*)/m.exec(body)?.[1] ?? '');
}

function workflowShipStep(body) {
  const lines = body.split(/\r?\n/).filter((line) => !/^[ \t]*#/.test(line));
  const indent = (line) => line.length - line.trimStart().length;
  for (let i = 0; i < lines.length; i++) {
    const field = /^( *)(-[ \t]+)?(run|uses):[ \t]+(.+)$/.exec(lines[i]);
    if (!field) continue;
    const [, spaces, dash, key, raw] = field;
    const value = workflowScalar(raw);
    const depth = spaces.length + (dash?.length ?? 0);
    if (key === 'uses') {
      const action = /^(docker\/build-push-action|softprops\/action-gh-release|pypa\/gh-action-pypi-publish|goreleaser\/goreleaser-action)@/i.exec(value)?.[1];
      if (!action) continue;
      if (/^(?:softprops|pypa)\//i.test(action)) return action;
      let start = i;
      let end = i + 1;
      while (!dash && start > 0 && indent(lines[start - 1]) >= depth && lines[start - 1].trim()) start--;
      while (end < lines.length && (!lines[end].trim() || indent(lines[end]) >= depth)) end++;
      const inputs = lines.slice(start, end).join('\n');
      if (/^goreleaser\//i.test(action)) {
        const args = workflowScalar(/^ *args:[ \t]+(.+)$/m.exec(inputs)?.[1] ?? '');
        if (/^ *install-only:[ \t]*["']?true\b/im.test(inputs) || /^(build|check|healthcheck|init)\b|(?:^|\s)--(?:snapshot|skip=publish)\b/.test(args)) continue;
        return action;
      }
      if (/^ *push:[ \t]*["']?(?:true\b|\$\{\{)/im.test(inputs) || /type=registry\b|type=image,[^\n]*\bpush=true\b/i.test(inputs)) return action;
      continue;
    }
    let script = value;
    if (/^[|>][1-9+-]{0,2}$/.test(value)) {
      let end = i + 1;
      while (end < lines.length && (!lines[end].trim() || indent(lines[end]) > depth)) end++;
      script = lines.slice(i + 1, end).map((line) => line.trimStart()).join(value.startsWith('>') ? ' ' : '\n');
      i = end - 1;
    }
    const segments = tokenize(script);
    for (const segment of segments) {
      let tokens = unwrap(stripKeywords(segment));
      if (RUNNERS.has(tokens[0])) tokens = deployPositionals(tokens.slice(1), RUNNER_VALUE_OPTS);
      if (/^python(?:\d(?:\.\d+)?)?$/.test(tokens[0]) && tokens[1] === '-m') tokens = tokens.slice(2);
      if (!tokens.length) continue;
      const prog = basename(tokens[0]);
      const args = tokens.slice(1);
      if (SHELLS.has(prog)) {
        const at = args.findIndex((arg) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg));
        if (at !== -1 && args[at + 1]) segments.push(...tokenize(args[at + 1]));
        continue;
      }
      if (/^(npm|pnpm|yarn|bun|cargo|wrangler)$/.test(prog) && args.some((arg) => /^--dry-run(?:=true)?$/.test(arg))) continue;
      if (['docker', 'podman'].includes(prog)) {
        const image = findImagePush(prog, args);
        if (image) return image.manager;
      }
      if (prog === 'aws') {
        const [service, operation, src, dst] = deployPositionals(args, AWS_VALUE_OPTS);
        if (service === 's3' && operation === 'sync' && !args.includes('--dryrun') && !/^s3:\/\//i.test(src) && /^s3:\/\//i.test(dst)) return 'aws s3 sync';
      }
      if (prog === 'goreleaser' && (args.includes('--snapshot') || args.includes('--skip=publish'))) continue;
      let commandArgs = args;
      if (MANAGERS.has(prog)) commandArgs = positionals(args);
      if (prog === 'wrangler') commandArgs = deployPositionals(args, DEPLOY_VALUE_OPTS.wrangler);
      const step = WORKFLOW_SHIP_STEP.exec([prog, ...commandArgs].join(' '))?.[0];
      if (step) return step;
    }
  }
  return null;
}

// DECISION: a dispatch without --ref is judged on the working tree and on the last fetched refs/remotes/origin/HEAD, not on the working tree alone, because GitHub runs the file from the remote default branch and the hook must stay offline.
function evaluateWorkflowRun(p) {
  if (!p.workflow) return null;
  const local = judgeWorkflow(p);
  if (local || p.ref || p.remote) return local;
  const git = gitCommonDir(p.cwd);
  const ref = 'refs/remotes/origin/HEAD';
  try {
    if (!git || /^[+-]?\d+$/.test(p.workflow)) return null;
    const files = gitRun(git.root, ['ls-tree', '--name-only', '--end-of-options', ref, '.github/workflows/'], undefined, OFFLINE_GIT()).toString().split('\n').map((f) => basename(f)).filter((f) => /\.ya?ml$/i.test(f));
    for (const file of files) {
      if (/\.ya?ml$/i.test(p.workflow) && file !== p.workflow) continue;
      const body = gitRun(git.root, ['show', '--no-textconv', '--end-of-options', `${ref}:.github/workflows/${file}`], undefined, OFFLINE_GIT()).toString();
      if (file !== p.workflow && workflowTitle(body).toLowerCase() !== p.workflow.toLowerCase()) continue;
      const step = workflowShipStep(body);
      if (step) return `\`gh workflow run ${p.workflow}\` runs the file on the remote default branch, and .github/workflows/${file} there (as last fetched from origin) runs \`${step}\`, unlike your local copy. It ships from the CI runner, so gate the same artifact locally first (\`shipsafe check <file>\`), or review the workflow before you dispatch it.`;
    }
  } catch {
    return null;
  }
  return null;
}

const OFFLINE_GIT = () => ({ ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' });

function judgeWorkflow(p) {
  const arg = p.workflow;
  let unreadable = false;
  try {
    const git = p.remote ? null : gitCommonDir(p.cwd);
    if (git && !/^[+-]?\d+$/.test(arg)) {
      const dir = join(git.root, '.github', 'workflows');
      const byFile = /\.ya?ml$/i.test(arg);
      const names = byFile && p.ref && basename(arg) === arg ? [arg] : readdirSync(dir).filter((n) => byFile ? n === arg : /\.ya?ml$/i.test(n)).sort();
      for (const file of names) {
        let body;
        let title = '';
        try {
          if (!p.ref || !byFile) {
            const path = join(dir, file);
            if (!statSync(path).isFile()) continue;
            body = readFileSync(path, 'utf8');
            title = workflowTitle(body);
            if (!byFile && title.toLowerCase() !== arg.toLowerCase()) continue;
          }
          if (p.ref) {
            body = gitRun(git.root, ['show', '--no-textconv', '--end-of-options', `${p.ref}:.github/workflows/${file}`], undefined, OFFLINE_GIT());
          }
        } catch (e) {
          if (p.ref || !['ENOENT', 'ENOTDIR'].includes(e.code)) unreadable = true;
          continue;
        }
        const step = workflowShipStep(body);
        const named = SCRIPT_NAME.test(file) || SCRIPT_NAME.test(title) || SCRIPT_NAME.test(workflowTitle(body));
        if (!step && !named) continue;
        const why = step ? `runs \`${step}\`` : 'is named for a release or deploy';
        return `\`gh workflow run ${arg}\` starts .github/workflows/${file}, which ${why}. It builds and ships on the CI runner, so shipsafe cannot check what it publishes from here. Gate the same artifact locally first (build it, then \`shipsafe check <file>\` or \`shipsafe check-dir <dir>\`), or review the workflow before you dispatch it.`;
      }
    }
  } catch (e) {
    unreadable = !['ENOENT', 'ENOTDIR'].includes(e.code);
  }
  if (unreadable) return `shipsafe could not read the local workflow for \`gh workflow run ${arg}\`${p.ref ? ' at the requested ref' : ''}. Review the workflow before you dispatch it.`;
  if (!SCRIPT_NAME.test(arg)) return null;
  return `\`gh workflow run ${arg}\` dispatches a workflow named for a release or deploy${p.remote ? ' in another repository' : ''}, which shipsafe cannot read from here. It ships from the CI runner, so gate the same artifact locally first (\`shipsafe check <file>\`), or review the workflow before you dispatch it.`;
}

function evaluatePublish(p) {
  const reason = evaluateOne(p);
  return reason && p.via ? `via ${p.via}: ${reason}` : reason;
}

function evaluateOne(p) {
  if (p.shipConfigError) return `shipSteps in ${p.shipConfigError} must be an array of non-empty strings with one command per entry, so no ship step could be matched. Fix it.`;
  if (p.shipStep) return evaluateShipStep(p);
  if (p.elsewhere) return `\`${p.manager}\` runs through ${p.elsewhere}, where shipsafe cannot see what ships. Pack, run \`shipsafe check <file>.tgz\` and publish that file with a plain command here, or gate it where it runs.`;
  if (p.stageApprove) return p.dryRun ? null : '`npm stage approve` makes a staged version public, and shipsafe cannot see the staged file from here. Approve it only if the exact tarball that was staged passed `shipsafe check`; afterwards run `shipsafe verify <file>.tgz`.';
  if (p.tagPush) return [evaluateTagPush(p), evaluateBranchPush(p)].filter(Boolean).join('\n') || null;
  if (p.prMerge) return evaluatePrMerge(p);
  if (p.workflowRun) return evaluateWorkflowRun(p);
  if (p.image) return evaluateImagePush(p);
  if (p.cargo) return evaluateCargo(p);
  if (p.release) return evaluateRelease(p);
  if (p.deploy) return evaluateDeploy(p);
  const cmd = `${p.manager} publish`;
  if (p.dryRun) return null;
  if (p.orchestrator) return `\`${p.manager}\` packs and publishes on its own, so shipsafe never sees what ships. Pack each package (\`npm pack --workspaces --pack-destination out\`), gate them with \`shipsafe check out/*.tgz\`, then publish each checked file with \`npm publish ./out/<file>.tgz\`. Dry runs (\`--dry-run\`) pass.`;
  if (p.computed) return `\`${cmd}\` gets its tarball from xargs or find, so shipsafe cannot see which file ships. Name the checked .tgz literally: \`${cmd} <file>.tgz\`.`;
  if (p.unsupported) return `\`${cmd}\` cannot publish a prebuilt tarball. Pack, run \`shipsafe check <file>.tgz\`, then publish that file with \`npm publish <file>.tgz\`.`;
  if (!p.tarballArg) return `\`${cmd}\` without a tarball publishes the working tree, which nothing has checked. Build, pack (\`npm pack\`), run \`shipsafe check <file>.tgz\`, then \`${cmd} <file>.tgz\`.`;
  if (!/\.(tgz|tar\.gz)$/i.test(p.tarballArg)) return `\`${cmd} ${p.tarballArg}\` does not name a .tgz tarball. Publish only a packed tarball that passed \`shipsafe check\`.`;
  if (p.manager.startsWith('npm') && /^[^\s.~/\\@:$`]+\/[^\s/\\]+$/.test(p.tarballArg)) return `npm reads \`${p.tarballArg}\` as the GitHub repository ${p.tarballArg}, not as the local file. Name the file with a leading ./: \`${cmd} ./${p.tarballArg}\`.`;
  const t = resolveTarball(p.tarballArg, p.cwd);
  if (t.error) return t.error;
  if (!existsSync(t.path) || !statSync(t.path).isFile()) return `tarball not found: ${t.path}`;
  let r;
  try {
    r = checkTarball(t.path);
  } catch (e) {
    return `shipsafe could not check ${t.path}: ${e.message}`;
  }
  if (!r.pass) return `shipsafe check failed for ${t.path}:\n${formatReport(r)}`;
  return intentProblem(p, r.manifest, t.path);
}

function intentProblem(p, m, file) {
  const cmd = `${p.manager} publish ${file}`;
  const pc = m.publishConfig;
  if (typeof m.name === 'string' && m.name.startsWith('@') && !p.access && !pc.access) {
    return `${m.name} is scoped and neither --access nor publishConfig.access says who may see it. State it: \`${cmd} --access public\` (or --access restricted).`;
  }
  const norm = (u) => String(u).replace(/\/+$/, '');
  if (p.registry && pc.registry && norm(p.registry) !== norm(pc.registry)) {
    return `--registry ${p.registry} contradicts publishConfig.registry ${pc.registry} in the packed package.json. Drop one so the target is unambiguous.`;
  }
  const tag = p.tag ?? pc.tag ?? 'latest';
  if (isPrerelease(m.version) && tag === 'latest') {
    return `${m.name}@${m.version} is a prerelease and would become the latest dist-tag for every installer. Publish it with \`${cmd} --tag next\`.`;
  }
  return null;
}

// DECISION: overlapping hook if-filters are deduplicated by a per-tool_use_id claim file, not by one filterless hook, because Claude Code runs every matching entry in parallel and a filterless hook would spawn node for every Bash command.
function claimToolUse(id) {
  if (typeof id !== 'string' || !/^[\w-]{1,200}$/.test(id)) return true;
  const dir = tmpdir();
  try {
    writeFileSync(join(dir, `shipsafe-hook-${id}`), '', { flag: 'wx' });
  } catch (e) {
    return e.code !== 'EEXIST';
  }
  try {
    const cutoff = Date.now() - 24 * 3600 * 1000;
    for (const name of readdirSync(dir)) {
      if (!name.startsWith('shipsafe-hook-')) continue;
      const p = join(dir, name);
      if (statSync(p).mtimeMs < cutoff) unlinkSync(p);
    }
  } catch {
    return true;
  }
  return true;
}

const SHIP_TEXT = /publish|deploy|release|push|upload|ship|sync|submit|merge|vercel|railway|rclone|azcopy|rsync|scp|\bnpm\b.*\bpub/i;

function runHook() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return 0;
  }
  if (input?.tool_name !== 'Bash' && input?.tool_name !== 'PowerShell') return 0;
  if (!claimToolUse(input.tool_use_id)) return 0;
  const command = input.tool_input?.command;
  const reasons = [];
  if (typeof command !== 'string') reasons.push(`the ${input.tool_name} call carries no command text, so shipsafe cannot tell whether it publishes something.`);
  else {
    const found = [];
    let unread = null;
    try {
      findPublishes(command, input.cwd || process.cwd(), { pwsh: input.tool_name === 'PowerShell', out: found });
    } catch (e) {
      if (found.length || SHIP_TEXT.test(command)) unread = `shipsafe could not read all of this command (${e.message}); run the publish or deploy as a plain command of its own.`;
    }
    for (const p of found) {
      try {
        const reason = evaluatePublish(p);
        if (reason) reasons.push(reason);
      } catch (e) {
        reasons.push(`shipsafe could not judge \`${p.command ?? p.manager}\` (${e.message}); check what it ships before you allow it.`);
      }
    }
    if (unread) reasons.push(unread);
  }
  if (!reasons.length) return 0;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: `shipsafe: this publish or deploy may ship something it should not. Review before allowing it.\n${reasons.join('\n')}`,
    },
  }));
  return 0;
}

const USAGE = `shipsafe ${VERSION}

Usage:
  shipsafe check <file.tgz>... [--json | --format text|json|sarif|markdown]
                                       scan npm, .vsix, .asar, .nupkg, .jar, .gem, Helm chart .tgz, extension .zip and docker save .tar; exit 1 on any finding, 2 on any error
  shipsafe check-dir <dir>... [--json | --format ...]
                                       scan a static build output (maps, sourcesContent, credentials, secrets, buckets)
  shipsafe verify <file.tgz> [--registry <url>] [--json]
                                       exit 0 only if the registry holds this exact file (npm, PyPI, crates.io)
  shipsafe diff <new.tgz> [<old.tgz> | --against <name@version|dist-tag>] [--registry <url>] [--json | --format markdown]
                                       list added, removed and grown files and label risk-raising changes (default: against latest)
  shipsafe audit <name> [--versions <n>] [--registry <url>] [--json]
                                       incident tool: download and gate the last n published versions (default 5)
  shipsafe hook                        Claude Code PreToolUse hook (reads JSON on stdin; asks the user, never blocks)
  shipsafe --version

Rules: ${RULE_NAMES}
Config: "shipsafe": { "maxFileBytes": <n>, "allow": [{ "rule", "path", "reason" }] } in the packed package.json`;

async function runVerify(rest) {
  const json = rest.includes('--json');
  const args = rest.filter((a) => a !== '--json');
  let registry;
  const files = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--registry') registry = args[++i];
    else if (args[i].startsWith('--registry=')) registry = args[i].slice(11);
    else files.push(args[i]);
  }
  if (files.length !== 1 || files[0].startsWith('-') || (registry !== undefined && !/^https?:\/\//.test(registry))) { console.error(USAGE); return 2; }
  try {
    const r = await verifyTarball(files[0], registry);
    console.log(json ? JSON.stringify(r, null, 2) : formatVerify(r));
    return r.match ? 0 : 1;
  } catch (e) {
    if (!(e instanceof GuardError) && e.code !== 'ENOENT' && e.code !== 'EISDIR') throw e;
    console.error(`shipsafe: ${e.message}`);
    return 2;
  }
}

async function runDiff(rest) {
  const { format, args } = takeFormat(rest);
  let registry;
  let against;
  const files = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--registry') registry = args[++i];
    else if (a.startsWith('--registry=')) registry = a.slice(11);
    else if (a === '--against') against = args[++i];
    else if (a.startsWith('--against=')) against = a.slice(10);
    else files.push(a);
  }
  const bad = !files.length || files.length > 2 || files.some((f) => !f || f.startsWith('-')) || (files.length === 2 && against !== undefined)
    || (registry !== undefined && !/^https?:\/\//.test(registry)) || against === '';
  if (bad || !format || format === 'sarif') { console.error(USAGE); return 2; }
  try {
    const next = openTarball(files[0]);
    const base = await loadBaseline(next, against, files[1], registry);
    const d = diffPackages(next, base.opened);
    d.source = base.source;
    console.log(format === 'json' ? JSON.stringify(d, null, 2) : format === 'markdown' ? diffMarkdown(d) : formatDiff(d, base.source));
    return 0;
  } catch (e) {
    if (!(e instanceof GuardError) && e.code !== 'ENOENT' && e.code !== 'EISDIR') throw e;
    console.error(`shipsafe: ${e.message}`);
    return 2;
  }
}

function takeFormat(rest) {
  let format = 'text';
  const args = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--json') format = 'json';
    else if (a === '--format') format = rest[++i];
    else if (a.startsWith('--format=')) format = a.slice(9);
    else args.push(a);
  }
  return { format: FORMATS.includes(format) ? format : null, args };
}

function runCheck(rest, dirMode = false) {
  const { format, args: files } = takeFormat(rest);
  if (!format || !files.length || files.some((f) => f.startsWith('-'))) { console.error(USAGE); return 2; }
  const reports = [];
  let code = 0;
  for (const [i, file] of files.entries()) {
    if (format === 'text' && i > 0) console.log('');
    try {
      if (!dirMode && existsSync(file) && statSync(file).isDirectory()) throw new GuardError(`${file} is a directory; gate a build output with \`shipsafe check-dir ${file}\`, or pack a package first`);
      const r = dirMode ? checkDirectory(file) : checkTarball(file);
      reports.push(r);
      if (format === 'text') console.log(formatReport(r));
      if (!r.pass) code = Math.max(code, 1);
    } catch (e) {
      if (!(e instanceof GuardError) && e.code !== 'ENOENT' && e.code !== 'EISDIR') throw e;
      console.error(`shipsafe: ${files.length > 1 ? `${file}: ` : ''}${e.message}`);
      reports.push({ version: VERSION, file: resolve(file), pass: false, error: e.message });
      code = 2;
    }
  }
  if (format === 'json') {
    const out = files.length === 1 ? reports[0] : reports;
    if (!out.error) console.log(JSON.stringify(out, null, 2));
  } else if (format === 'sarif') {
    console.log(JSON.stringify(toSarif(reports), null, 2));
  } else if (format === 'markdown') {
    console.log(reports.map(checkMarkdown).join('\n\n'));
  } else if (files.length > 1) {
    console.log(`\n${reports.filter((r) => r.pass).length}/${files.length} tarball(s) passed`);
  }
  return code;
}

async function runAudit(rest) {
  const { format, args } = takeFormat(rest);
  let registry;
  let count = 5;
  const names = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--registry') registry = args[++i];
    else if (a.startsWith('--registry=')) registry = a.slice(11);
    else if (a === '--versions') count = Number(args[++i]);
    else if (a.startsWith('--versions=')) count = Number(a.slice(11));
    else names.push(a);
  }
  const bad = names.length !== 1 || names[0].startsWith('-') || !Number.isInteger(count) || count < 1 || (registry !== undefined && !/^https?:\/\//.test(registry));
  if (bad || (format !== 'text' && format !== 'json')) { console.error(USAGE); return 2; }
  try {
    const a = await auditPackage(names[0], count, registry);
    console.log(format === 'json' ? JSON.stringify(a, null, 2) : formatAudit(a));
    if (a.results.some((r) => r.error)) return 2;
    return a.results.every((r) => r.pass) ? 0 : 1;
  } catch (e) {
    if (!(e instanceof GuardError)) throw e;
    console.error(`shipsafe: ${e.message}`);
    return 2;
  }
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === '--version' || cmd === '-v') { console.log(VERSION); return 0; }
  if (cmd === 'hook') return runHook();
  if (cmd === 'verify') return runVerify(rest);
  if (cmd === 'diff') return runDiff(rest);
  if (cmd === 'audit') return runAudit(rest);
  if (cmd === 'check') return runCheck(rest);
  if (cmd === 'check-dir') return runCheck(rest, true);
  console.error(USAGE);
  return cmd === undefined || cmd === '--help' || cmd === '-h' ? 0 : 2;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  Promise.resolve(main(process.argv.slice(2))).then((code) => { process.exitCode = code; });
}
