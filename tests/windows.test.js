// Windows behaviour of spawn()/exec(), tested on any platform: os.platform() reports
// win32 and child_process is replaced by a recorder of fake child processes. The cmd.exe
// quoting is checked against a model of cmd.exe and MSVCRT parsing (helpers/cmd-model.js).
import { test, describe, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { throughCmd } from './helpers/cmd-model.js';

const state = vi.hoisted(() => ({
  calls: [],
  children: [],
  taskkill: 'ok',
  autoClose: true,
  nextPid: 1000,
}));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, platform: () => 'win32', default: { ...actual, platform: () => 'win32' } };
});
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal();
  const record = (command, args) => {
    state.calls.push({ command, args });
    const child = Object.assign(new EventEmitter(), {
      pid: ++state.nextPid,
      exitCode: null,
      signalCode: null,
      killedWith: [],
      stdin: null,
      stdout: null,
      stderr: null,
      kill(signal) {
        this.killedWith.push(signal);
        return true;
      },
    });
    if (command === 'taskkill') {
      const target = state.children.find((c) => String(c.pid) === args[3]);
      process.nextTick(() => {
        if (state.taskkill === 'missing')
          child.emit(
            'error',
            Object.assign(new Error('spawn taskkill ENOENT'), { code: 'ENOENT' })
          );
        else child.emit('close', state.taskkill === 'ok' ? 0 : 128, null);
        if (state.taskkill === 'ok') target?.emit('close', 1, null);
      });
    } else {
      state.children.push(child);
      if (state.autoClose) process.nextTick(() => child.emit('close', 0, null));
    }
    return child;
  };
  const spawn = (command, args) => record(command, args);
  return { ...actual, spawn, default: { ...actual, spawn } };
});

const { ProcessOperations, quoteCmdArgument, isWindowsBatchFile } =
  await import('../src/process.ts');
const ENV = { PATH: 'C:\\Windows', USERPROFILE: 'C:\\Users\\me', X: 'expanded' };
const ARGS = [
  '',
  'a b',
  '%PATH%',
  '100%',
  '%X%%X%',
  'a&calc',
  'a"&calc',
  'x|y',
  '<in',
  'out>',
  '^',
  '"q"',
  'trail\\',
  '\\"',
  'C:\\Program Files\\x',
  '!X!',
  'semi;colon',
  '(p)',
  'é 中文',
];

describe('cmd.exe quoting', () => {
  test('arguments reach the program unchanged and never act as operators or %VAR%', () => {
    for (const batch of [false, true]) {
      const line = `prog ${ARGS.map((arg) => quoteCmdArgument(arg, batch)).join(' ')}`;
      assert.deepEqual(
        throughCmd(line, ENV, batch),
        { args: ARGS, operators: [] },
        `batch=${batch}`
      );
    }
    // Batch files parse their arguments twice: single escaping would not be enough.
    assert.notDeepEqual(throughCmd(`prog ${quoteCmdArgument('a"&calc')}`, ENV, true).operators, []);
  });

  test('batch files are detected through PATH and PATHEXT', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-windows-'));
    try {
      writeFileSync(join(dir, 'npm.CMD'), '');
      writeFileSync(join(dir, 'tool.EXE'), '');
      const env = { Path: `C:\\nope;${dir}`, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
      assert.equal(isWindowsBatchFile('npm', env, '/nonexistent'), true);
      assert.equal(isWindowsBatchFile('tool', env, '/nonexistent'), false);
      assert.equal(isWindowsBatchFile('build.bat', {}, '/nonexistent'), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('PATH set by a shell env next to process.env Path: the one the child gets is used', async () => {
    // A shell's env is merged over process.env, so both keys can be present; Node.js gives
    // the child the first in sorted order (PATH < Path), and so do these lookups.
    const dir = mkdtempSync(join(tmpdir(), 'sc-windows-'));
    try {
      writeFileSync(join(dir, 'npm.CMD'), '');
      writeFileSync(join(dir, 'tool.EXE'), '');
      const env = { Path: 'C:\\nope', PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
      assert.equal(isWindowsBatchFile('npm', env, '/nonexistent'), true);
      const p = new ProcessOperations();
      assert.equal(await p.which('tool', env), join(dir, 'tool.EXE'));
      assert.equal(await p.which('tool', { ...env, PATH: undefined }), null);
      assert.equal(await p.which('tool', { path: dir, pathext: '.EXE' }), join(dir, 'tool.EXE'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('spawn(..., { shell: true }) builds the quoted line and rejects line breaks', async () => {
    const p = new ProcessOperations();
    state.calls.length = 0;
    await p.spawn('prog', ['a&calc', '%X%'], { shell: true, silent: true });
    assert.deepEqual(throughCmd(state.calls[0].command, ENV), {
      args: ['a&calc', '%X%'],
      operators: [],
    });
    state.calls.length = 0;
    await assert.rejects(
      () => p.spawn('prog', ['a\nb'], { shell: true, silent: true }),
      (err) => err.code === 'EINVAL'
    );
    assert.equal(state.calls.length, 0);
  });
});

describe('process tree kill', () => {
  test('a timeout and an abort run taskkill /T /F on the child', async () => {
    state.autoClose = false;
    try {
      const p = new ProcessOperations();
      const result = await p.spawn('npm', ['test'], { timeout: 1, silent: true });
      const child = state.children.at(-1);
      assert.equal(result.timedOut, true);
      assert.deepEqual(state.calls.at(-1), {
        command: 'taskkill',
        args: ['/T', '/F', '/PID', String(child.pid)],
      });

      const controller = new AbortController();
      const pending = p.spawn('npm', ['start'], { signal: controller.signal, silent: true });
      const aborted = state.children.at(-1);
      controller.abort();
      await assert.rejects(pending, (err) => err.code === 'ABORT_ERR');
      assert.deepEqual(state.calls.at(-1).args, ['/T', '/F', '/PID', String(aborted.pid)]);
    } finally {
      state.autoClose = true;
    }
  });

  test('falls back to child.kill() when taskkill fails or is missing', async () => {
    state.autoClose = false;
    try {
      for (const mode of ['fail', 'missing']) {
        state.taskkill = mode;
        const controller = new AbortController();
        const pending = new ProcessOperations().spawn('npm', ['x'], {
          signal: controller.signal,
          silent: true,
        });
        const child = state.children.at(-1);
        controller.abort();
        await assert.rejects(pending, (err) => err.code === 'ABORT_ERR');
        assert.deepEqual(child.killedWith, ['SIGTERM'], mode);
      }
    } finally {
      state.taskkill = 'ok';
      state.autoClose = true;
    }
  });
});
