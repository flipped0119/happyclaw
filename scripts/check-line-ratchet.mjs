/**
 * Keep large source files from growing.
 *
 * A file may have up to `limit` lines. A file over it may keep only the lines
 * it already had: its size in the upstream commit this branch is based on,
 * plus the growth recorded for it in `line-ratchet-baseline.json`. Measuring
 * against upstream means that merging upstream never needs a new baseline.
 *
 *   node scripts/check-line-ratchet.mjs            check the working tree
 *   node scripts/check-line-ratchet.mjs --tighten  lower the baseline to the
 *                                                  current sizes (never raises)
 *
 * LINE_RATCHET_UPSTREAM_REF overrides the upstream ref.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const UPSTREAM_REPO = /[:/]riba2534\/happyclaw(\.git)?$/;
const SOURCE = /^(src|shared|web\/src|container\/agent-runner\/src)\/.+\.tsx?$/;
const TEST = /\.(test|spec)\.tsx?$/;

function git(...args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

function upstreamBase() {
  let ref = process.env.LINE_RATCHET_UPSTREAM_REF?.trim();
  if (!ref) {
    const remote = git('remote')
      .split('\n')
      .filter(Boolean)
      .find((name) =>
        UPSTREAM_REPO.test(git('remote', 'get-url', name).trim()),
      );
    if (remote) ref = `${remote}/main`;
  }
  try {
    if (ref) return git('merge-base', 'HEAD', ref).trim();
  } catch {
    // Reported below: without the upstream commit there is nothing to compare.
  }
  return fail(
    'Line ratchet: no upstream commit to compare with. Add and fetch the upstream remote:\n' +
      '  git remote add upstream https://github.com/riba2534/happyclaw.git && git fetch upstream',
  );
}

const countLines = (text) => text.split('\n').length - 1;

process.chdir(git('rev-parse', '--show-toplevel').trim());
const baselinePath = path.join('scripts', 'line-ratchet-baseline.json');
const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
const { limit, growth } = baseline;
const base = upstreamBase();
const upstreamFiles = new Set(
  git('ls-tree', '-r', '--name-only', '-z', base).split('\0'),
);

/** A synced copy of a shared file is counted once, in `shared/`. */
function isSharedCopy(file, text) {
  if (file.startsWith('shared/')) return false;
  const source = path.join('shared', path.basename(file));
  return fs.existsSync(source) && fs.readFileSync(source, 'utf8') === text;
}

const files = git(
  'ls-files',
  '-z',
  '--cached',
  '--others',
  '--exclude-standard',
)
  .split('\0')
  .filter((file) => SOURCE.test(file) && !TEST.test(file));

const violations = [];
const current = {};
for (const file of new Set(files)) {
  if (!fs.existsSync(file)) continue;
  const text = fs.readFileSync(file, 'utf8');
  const lines = countLines(text);
  if (lines <= limit || isSharedCopy(file, text)) continue;
  const upstream = upstreamFiles.has(file)
    ? countLines(git('show', `${base}:${file}`))
    : 0;
  const allowed = Math.max(limit, upstream + (growth[file] ?? 0));
  if (lines > allowed) violations.push({ file, lines, allowed });
  if (lines > upstream) current[file] = lines - upstream;
}

if (violations.length > 0) {
  fail(
    [
      'Line ratchet: these files grew past what they may have:',
      ...violations.map(
        ({ file, lines, allowed }) =>
          `  ${file}: ${lines} lines, at most ${allowed} (+${lines - allowed})`,
      ),
      'Put new logic in its own module, or move code out of the file first.',
    ].join('\n'),
  );
}

const tightened = Object.fromEntries(
  Object.entries(growth)
    .filter(([file]) => current[file] !== undefined)
    .map(([file, lines]) => [file, Math.min(lines, current[file])]),
);
const slack = Object.keys(growth).filter(
  (file) => growth[file] !== tightened[file],
);
if (process.argv.includes('--tighten')) {
  fs.writeFileSync(
    baselinePath,
    `${JSON.stringify({ ...baseline, growth: tightened }, null, 2)}\n`,
  );
  console.log(`Line ratchet: lowered ${slack.length} baseline value(s).`);
} else {
  console.log('Line ratchet: no large file grew.');
  if (slack.length > 0) {
    console.log(
      `${slack.length} file(s) shrank; run \`npm run lines:tighten\` to keep it: ${slack.join(', ')}`,
    );
  }
}
