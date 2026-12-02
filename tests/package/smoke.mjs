// Runs against the installed package archive (scripts/check-package.mjs).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createShell, createPathMatcher, glob, ShellError, VERSION } from '@oxog/shell-core';

const require = createRequire(import.meta.url);
const cjs = require('@oxog/shell-core');
const pkg = require('@oxog/shell-core/package.json');

assert.equal(VERSION, pkg.version);
assert.equal(cjs.VERSION, pkg.version);
assert.equal(typeof cjs.createShell, 'function');

const dir = mkdtempSync(join(tmpdir(), 'shell-core-smoke-'));
try {
  const shell = createShell({ silent: true, fatal: true, retries: 0 });
  writeFileSync(join(dir, 'a.txt'), 'hello\nworld\n');
  await shell.copy(join(dir, 'a.txt'), join(dir, 'b.txt'));
  assert.equal(readFileSync(join(dir, 'b.txt'), 'utf8'), 'hello\nworld\n');
  assert.deepEqual(await shell.grep('world', join(dir, 'b.txt')), ['world']);
  assert.deepEqual(await glob('*.txt', { cwd: dir }), ['a.txt', 'b.txt']);
  assert.equal(createPathMatcher('src/**/*.js')('srcfoo.js'), false);

  const marker = join(dir, 'pwned');
  assert.equal(await shell.which(`node; touch ${marker}`), null);
  assert.equal(existsSync(marker), false);

  const failed = await shell.exec('node -e "process.exit(3)"');
  assert.equal(failed.code, 3);
  assert.equal(failed.success, false);

  await assert.rejects(() => shell.remove(join(dir, 'missing.txt')), ShellError);

  const bin = join(
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'oxog-shell.cmd' : 'oxog-shell'
  );
  const version = execFileSync(bin, ['--version'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  assert.equal(version.trim(), `@oxog/shell-core v${pkg.version}`);
  const help = execFileSync(bin, ['--help'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  assert.match(help, /USAGE:/);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log('ESM smoke ok');
