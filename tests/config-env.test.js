/**
 * `createShell({ env })` / `configure({ env })` set the environment of the
 * commands the shell runs (merged over process.env); they do not write to the
 * global process.env, so other shells and in-process code are not affected.
 */
import { test, describe, afterEach } from 'vitest';
import { strict as assert } from 'node:assert';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createShell } from '../src/index.ts';

const KEYS = ['OXOG_ENV_A', 'OXOG_ENV_B', 'OXOG_ENV_CALL'];
/** Node code printing the KEYS of its environment as `a,b,-` ('-' = unset). */
const script = `process.stdout.write(['OXOG_ENV_A','OXOG_ENV_B','OXOG_ENV_CALL'].map((k) => process.env[k] ?? '-').join(','))`;
const execLine = `node -e "${script}"`;
const saved = { PATH: process.env.PATH, Path: process.env.Path };

afterEach(() => {
  // keep the other tests of this file independent, whatever the code under test did
  for (const key of KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('shell env is scoped to the shell', () => {
  test('createShell({ env }) does not write to process.env', () => {
    const shell = createShell({ silent: true, env: { OXOG_ENV_A: 'a' } });
    assert.equal(process.env.OXOG_ENV_A, undefined);
    assert.equal(shell.getConfig().env?.OXOG_ENV_A, 'a');
  });

  test('configure({ env }) does not write to process.env', () => {
    const shell = createShell({ silent: true });
    shell.configure({ env: { OXOG_ENV_B: 'b' } });
    assert.equal(process.env.OXOG_ENV_B, undefined);
    assert.equal(shell.getConfig().env?.OXOG_ENV_B, 'b');
  });

  test('another shell does not see the env of the first', async () => {
    createShell({ silent: true, env: { OXOG_ENV_A: 'a' } });
    const other = createShell({ silent: true });
    const result = await other.spawn('node', ['-e', script]);
    assert.equal(result.stdout, '-,-,-');
  });

  test('exec, spawn and parallel run with the shell env merged over process.env', async () => {
    const shell = createShell({ silent: true, env: { OXOG_ENV_A: 'a' } });
    shell.configure({ env: { OXOG_ENV_A: 'a', OXOG_ENV_B: 'b' } });

    assert.equal((await shell.exec(execLine)).stdout, 'a,b,-');
    assert.equal((await shell.spawn('node', ['-e', script])).stdout, 'a,b,-');
    const [viaString] = await shell.parallel([execLine]);
    assert.equal(viaString?.stdout, 'a,b,-');

    // process.env is still the base: PATH comes through (node is found)
    const path = await shell.spawn('node', [
      '-e',
      'process.stdout.write(String(!!process.env.PATH))',
    ]);
    assert.equal(path.stdout, 'true');
  });

  test('a per-command env is merged over the shell env, not instead of it', async () => {
    const shell = createShell({ silent: true, env: { OXOG_ENV_A: 'a', OXOG_ENV_B: 'b' } });
    const call = { env: { OXOG_ENV_B: 'call-b', OXOG_ENV_CALL: 'c' } };

    assert.equal((await shell.exec(execLine, call)).stdout, 'a,call-b,c');
    assert.equal((await shell.spawn('node', ['-e', script], call)).stdout, 'a,call-b,c');
    const [viaObject] = await shell.parallel([
      { command: 'node', args: ['-e', script], options: call },
    ]);
    assert.equal(viaObject?.stdout, 'a,call-b,c');
    const tx = await shell.transaction(async (t) => (await t.exec(execLine, call)).stdout);
    assert.equal(tx, 'a,call-b,c');
  });

  test('which() searches the PATH of the shell env', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shell-core-env-'));
    try {
      const tool = join(dir, 'oxog-env-tool');
      writeFileSync(tool, '#!/bin/sh\n');
      chmodSync(tool, 0o755);
      writeFileSync(`${tool}.cmd`, '@echo off\r\n');
      const shell = createShell({ silent: true, env: { PATH: dir, Path: dir } });
      const found = await shell.which('oxog-env-tool');
      assert.ok(found?.startsWith(tool), String(found));
      assert.equal(await createShell({ silent: true }).which('oxog-env-tool'), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
