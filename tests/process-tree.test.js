// Killing a process tree on timeout/abort while the tree keeps starting processes.
// The '/proc' listing (the process-table read) is hooked so that a shell of the tree
// starts a new process right after the listing was taken: a process missing from the
// table that would be re-parented, and keep running, once its parent is killed (the race
// cannot be ordered with real timing). Linux only: elsewhere the table comes from `ps`.
import { test, describe, vi, afterAll } from 'vitest';
import { strict as assert } from 'node:assert';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const hook = vi.hoisted(() => ({ armed: false, target: 0, pidFile: '', started: false }));

/** Process state letter from /proc (`T` stopped, `Z` zombie), or 'gone'. */
const state = (pid) => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2)[0];
  } catch {
    return 'gone';
  }
};
const pidsIn = (file) =>
  existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(Number) : [];
/** Wait (bounded) for a condition while the event loop is blocked inside the hook. */
const waitSync = (condition) => {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 1000 && !condition(); i++) Atomics.wait(cell, 0, 0, 10);
  return condition();
};
// Ask the target shell to start a process and wait until it did, or until it is stopped
// (then it cannot start anything while the table is read; the request stays pending).
const onProcListing = () => {
  if (!hook.armed) return;
  hook.armed = false;
  const before = pidsIn(hook.pidFile).length;
  process.kill(hook.target, 'SIGUSR1');
  waitSync(() => pidsIn(hook.pidFile).length > before || state(hook.target) === 'T');
  hook.started = pidsIn(hook.pidFile).length > before;
};

vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal();
  const readdirSync = (path, ...rest) => {
    const entries = real.readdirSync(path, ...rest);
    if (path === '/proc') onProcListing();
    return entries;
  };
  return { ...real, readdirSync, default: { ...real, readdirSync } };
});
vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal();
  const readdir = async (path, ...rest) => {
    const entries = await real.readdir(path, ...rest);
    if (path === '/proc') onProcListing();
    return entries;
  };
  return { ...real, readdir, default: { ...real, readdir } };
});

const { ProcessOperations } = await import('../src/index.ts');

describe(
  'process tree kill while the tree starts processes',
  { skip: process.platform !== 'linux' },
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'shell-core-tree-'));
    const started = [];
    // Writes its pid to $2 and the pid of every process it starts to $1; SIGUSR1 starts one more.
    const forker = join(dir, 'forker.sh');
    writeFileSync(
      forker,
      [
        `trap 'sleep 30 >/dev/null 2>&1 & echo $! >> "$1"' USR1`,
        `echo $$ > "$2"`,
        `while :; do sleep 30 >/dev/null 2>&1 & echo $! >> "$1"; wait $!; done`,
      ].join('\n')
    );
    const gone = async (pid) => {
      for (let i = 0; i < 100 && !['gone', 'Z'].includes(state(pid)); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      return ['gone', 'Z'].includes(state(pid));
    };

    afterAll(() => {
      for (const pid of started) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
      rmSync(dir, { recursive: true, force: true });
    });

    for (const nested of [false, true]) {
      for (const kill of ['abort', 'timeout']) {
        test(`${kill}: nothing started by ${nested ? 'a nested shell' : 'the shell'} survives`, async () => {
          const name = `${nested ? 'nested' : 'shell'}-${kill}`;
          const pidFile = join(dir, `${name}.pids`);
          const ready = join(dir, `${name}.ready`);
          const controller = new AbortController();
          const args = nested
            ? ['-c', 'sh "$3" "$1" "$2" & echo $! >> "$1"; wait', 'sh', pidFile, ready, forker]
            : [forker, pidFile, ready];
          const pending = new ProcessOperations()
            .spawn(
              'sh',
              args,
              kill === 'abort'
                ? { signal: controller.signal, silent: true }
                : { timeout: 1000, silent: true }
            )
            .then(
              (result) => (result.timedOut ? 'timed out' : 'finished'),
              (err) => err.code
            );
          // Gate: the trap is installed and the first process has started.
          assert.ok(
            waitSync(
              () =>
                existsSync(ready) &&
                readFileSync(ready, 'utf8').endsWith('\n') &&
                pidsIn(pidFile).length >= (nested ? 2 : 1)
            )
          );
          Object.assign(hook, {
            target: Number(readFileSync(ready, 'utf8')),
            pidFile,
            started: false,
            armed: true,
          });
          if (kill === 'abort') controller.abort();
          assert.equal(await pending, kill === 'abort' ? 'ABORT_ERR' : 'timed out');
          assert.equal(hook.armed, false, 'the process table was not read');
          // A nested shell is still running during the first read and does start a process.
          if (nested) assert.equal(hook.started, true);
          const pids = [hook.target, ...pidsIn(pidFile)];
          started.push(...pids);
          for (const pid of pids) assert.equal(await gone(pid), true, `process ${pid} survived`);
        });
      }
    }

    test('a SIGTERM handler still runs (the tree is continued after the signal)', async () => {
      const script = join(dir, 'handler.cjs');
      writeFileSync(
        script,
        `process.on('SIGTERM', () => { console.log('Received SIGTERM'); process.exit(0); });
       console.log('up'); setInterval(() => {}, 1000);`
      );
      const result = await new ProcessOperations().spawn(process.execPath, [script], {
        timeout: 1000,
        silent: true,
      });
      assert.equal(result.timedOut, true);
      assert.equal(result.stdout, 'up\nReceived SIGTERM\n');
      assert.equal(result.code, 0);
    });
  }
);
