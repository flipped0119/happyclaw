import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

const SCRIPT = path.resolve('scripts/check-line-ratchet.mjs');
const BASELINE = 'scripts/line-ratchet-baseline.json';

let dir: string;

function git(...args: string[]): void {
  execFileSync(
    'git',
    [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=/dev/null',
      ...args,
    ],
    { cwd: dir, stdio: 'pipe' },
  );
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), content);
}

const lines = (count: number) => 'x\n'.repeat(count);

function commit(): void {
  git('add', '-A');
  git('commit', '-qm', 'c');
}

function run(args: string[] = [], ref = 'upstream-main') {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, LINE_RATCHET_UPSTREAM_REF: ref },
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

const growth = () =>
  JSON.parse(fs.readFileSync(path.join(dir, BASELINE), 'utf8')).growth;

// Upstream has a 20-line file; the fork added 5 lines to it. The limit is 10.
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'line-ratchet-'));
  git('init', '-q', '-b', 'fork');
  write('src/big.ts', lines(20));
  write('src/small.ts', lines(5));
  commit();
  git('branch', 'upstream-main');
  write('src/big.ts', lines(25));
  write(BASELINE, JSON.stringify({ limit: 10, growth: { 'src/big.ts': 5 } }));
  commit();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('line ratchet', () => {
  test('a large file may keep its size but not grow', () => {
    expect(run().status).toBe(0);
    write('src/big.ts', lines(26));
    const result = run();
    expect(result.status).toBe(1);
    expect(result.output).toContain('src/big.ts: 26 lines, at most 25 (+1)');
  });

  test('other files, new and untracked ones included, may reach the limit', () => {
    write('src/small.ts', lines(10));
    write('web/src/new.tsx', lines(10));
    expect(run().status).toBe(0);
    write('web/src/new.tsx', lines(11));
    expect(run().output).toContain('web/src/new.tsx: 11 lines, at most 10');
  });

  test('tests and synced copies of shared files are not counted', () => {
    write('src/big.test.ts', lines(50));
    write('shared/types.ts', lines(10));
    write('src/types.ts', lines(10));
    expect(run().status).toBe(0);
    write('shared/types.ts', lines(12));
    write('src/types.ts', lines(12));
    const result = run();
    expect(result.output).toContain('shared/types.ts');
    expect(result.output).not.toContain('src/types.ts');
  });

  test('merging upstream growth needs no new baseline', () => {
    git('checkout', '-q', 'upstream-main');
    write('src/other.ts', lines(40));
    commit();
    git('checkout', '-q', 'fork');
    git('merge', '-q', '--no-edit', 'upstream-main');
    expect(run().status).toBe(0);
  });

  test('--tighten lowers the baseline and never raises it', () => {
    write('src/big.ts', lines(22));
    expect(run().output).toContain('1 file(s) shrank');
    expect(run(['--tighten']).status).toBe(0);
    expect(growth()).toEqual({ 'src/big.ts': 2 });
    write('src/big.ts', lines(24));
    expect(run(['--tighten']).status).toBe(1);
    expect(growth()).toEqual({ 'src/big.ts': 2 });
  });

  test('a missing upstream commit fails instead of passing', () => {
    const result = run([], 'no-such-ref');
    expect(result.status).toBe(1);
    expect(result.output).toContain('git remote add upstream');
  });
});
