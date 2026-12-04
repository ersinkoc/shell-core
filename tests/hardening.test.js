// Regression tests for the 1.1.0 hardening pass. Every destructive test runs in a
// fresh temporary directory.
import { test, describe, afterAll, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  readFileSync,
  symlinkSync,
  statSync,
  utimesSync,
  chmodSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  createShell,
  createPathMatcher,
  glob,
  expandBraces,
  FileSystemOperations,
  ProcessOperations,
  TextOperations,
  Transaction,
  GitPlugin,
  VERSION,
  isSubpath,
} from '../src/index.ts';

const run = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin', 'oxog-shell.js');
const entry = join(root, 'dist', 'index.js');
const isWin = process.platform === 'win32';
const temp = () => mkdtempSync(join(tmpdir(), 'sc-hardening-'));
const fsops = new FileSystemOperations();
const quiet = () => createShell({ silent: true, retries: 0 });

describe('package metadata', () => {
  test('VERSION matches package.json', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    assert.equal(VERSION, pkg.version);
  });
});

describe('command injection', { skip: isWin }, () => {
  for (const payload of [
    "ls; touch 'MARKER'",
    'ls$(touch MARKER)',
    'ls`touch MARKER`',
    'ls && touch MARKER',
    'ls | touch MARKER',
  ]) {
    test(`which() does not run shell syntax: ${payload}`, async () => {
      const dir = temp();
      const marker = join(dir, 'pwned');
      const result = await quiet().which(payload.replace('MARKER', marker));
      assert.equal(result, null);
      assert.equal(existsSync(marker), false);
    });
  }

  test('which() still finds executables on PATH and by path', async () => {
    const node = await quiet().which('node');
    assert.ok(node && existsSync(node));
    assert.equal(await quiet().which(process.execPath), process.execPath);
    assert.equal(await quiet().which('definitely-not-a-command-xyz'), null);
    assert.equal(await quiet().which(''), null);
  });

  test('killall() passes the name as one argv entry', async () => {
    const dir = temp();
    const marker = join(dir, 'pwned');
    // Pattern that cannot match a real process once the substitution is inert.
    const count = await new ProcessOperations().killall(`zzqq_nomatch_$(touch '${marker}')`);
    assert.equal(count, 0);
    assert.equal(existsSync(marker), false);
  });

  test('spawn() in shell mode quotes every argument and runs the command once', async () => {
    const dir = temp();
    const marker = join(dir, 'pwned');
    const args = [
      "it's",
      '',
      'a b',
      '$HOME',
      `$(touch '${marker}')`,
      `\`touch '${marker}'\``,
      `x; touch '${marker}'`,
      'line1\nline2',
    ];
    for (const shell of [true, '/bin/sh']) {
      const result = await quiet().spawn(
        process.execPath,
        ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', ...args],
        { shell }
      );
      assert.equal(result.code, 0, `shell=${shell}: ${result.stderr}`);
      assert.deepEqual(JSON.parse(result.stdout), args, `shell=${shell}`);
      assert.equal(existsSync(marker), false, `shell=${shell}`);
    }
    const chained = await quiet().spawn('echo one; echo two', [], { shell: true });
    assert.equal(chained.stdout, 'one\ntwo\n');
  });

  test('GitPlugin rejects option-like remotes and branches', async () => {
    const sh = quiet();
    sh.use(new GitPlugin());
    await assert.rejects(
      () => sh.git.pull('--upload-pack=touch /tmp/x;', 'main'),
      /Invalid git remote/
    );
    await assert.rejects(() => sh.git.push('origin', '--force'), /Invalid git branch/);
    await assert.rejects(() => sh.git.checkout('--orphan'), /Invalid git branch/);
    await assert.rejects(() => sh.git.log({ limit: '1; rm -rf /' }), /Invalid git log limit/);
  });
});

describe('exit status propagation', { skip: isWin }, () => {
  test('a failing command runs once and returns its exit code (default config)', async () => {
    const dir = temp();
    const counter = join(dir, 'count');
    const sh = createShell({ silent: true }); // default retries: 3
    const started = Date.now();
    const result = await sh.exec(`echo x >> '${counter}'; exit 3`);
    assert.equal(result.success, false);
    assert.equal(result.code, 3);
    assert.equal(readFileSync(counter, 'utf8').trim().split('\n').length, 1);
    assert.ok(Date.now() - started < 900, 'no retry back-off delay');
  });

  test('explicit retry still re-runs and throws COMMAND_FAILED', async () => {
    const sh = quiet();
    await assert.rejects(
      () => sh.exec('exit 4', { retry: { attempts: 2, delay: 1, backoff: 1 } }),
      (err) => err.code === 'COMMAND_FAILED'
    );
  });

  test('exec timeout resolves with signal, 128+n code and timedOut', async () => {
    const result = await quiet().exec('sleep 3', { timeout: 200 });
    assert.equal(result.success, false);
    assert.equal(result.signal, 'SIGTERM');
    assert.equal(result.code, 143);
    assert.equal(result.timedOut, true);
  });

  test('spawn killed by a signal does not report exit code 0', async () => {
    const result = await quiet().spawn('sh', ['-c', 'kill -TERM $$']);
    assert.equal(result.success, false);
    assert.equal(result.signal, 'SIGTERM');
    assert.equal(result.code, 143);
  });

  test(
    'spawn timeout escalates to SIGKILL when SIGTERM is ignored',
    { timeout: 15000 },
    async () => {
      const started = Date.now();
      const result = await quiet().spawn('sh', ['-c', 'trap "" TERM; exec sleep 9'], {
        timeout: 200,
      });
      const took = Date.now() - started;
      assert.equal(result.signal, 'SIGKILL');
      assert.equal(result.code, 137);
      assert.equal(result.timedOut, true);
      assert.ok(took < 8000, `took ${took}ms`);
    }
  );

  test('timeouts kill the whole process tree, not just the shell', { timeout: 20000 }, async () => {
    // Gone = no longer exists or a zombie (Linux /proc); elsewhere signal 0 is used.
    const exists = (pid) => {
      try {
        if (existsSync('/proc/self/stat')) {
          const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
          return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
        }
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const gone = async (pid) => {
      for (let i = 0; i < 100 && exists(pid); i++) await new Promise((r) => setTimeout(r, 50));
      return !exists(pid);
    };
    const dir = temp();
    const pidFile = join(dir, 'pid');
    const pids = [];
    try {
      const execResult = await quiet().exec(
        `sleep 30 >/dev/null 2>&1 & echo $! > '${pidFile}'; wait`,
        { timeout: 300 }
      );
      pids.push(Number(readFileSync(pidFile, 'utf8')));
      assert.equal(execResult.timedOut, true);
      assert.equal(await gone(pids[0]), true, 'exec: background command survived the timeout');

      // The grandchild holds stdout open: spawn must still settle and kill it.
      const started = Date.now();
      const spawnResult = await quiet().spawn(
        'sh',
        ['-c', `sleep 30 & echo $! > '${pidFile}'; wait`],
        { timeout: 300 }
      );
      pids.push(Number(readFileSync(pidFile, 'utf8')));
      assert.equal(spawnResult.timedOut, true);
      assert.ok(Date.now() - started < 10000, `spawn took ${Date.now() - started}ms`);
      assert.equal(await gone(pids[1]), true, 'spawn: background command survived the timeout');
    } finally {
      for (const pid of pids) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
    }
  });

  test('aborting a command kills the whole process tree', { timeout: 20000 }, async () => {
    const running = (pid) => {
      try {
        if (existsSync('/proc/self/stat')) {
          const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
          return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
        }
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const gone = async (pid) => {
      for (let i = 0; i < 100 && running(pid); i++) await new Promise((r) => setTimeout(r, 50));
      return !running(pid);
    };
    // Gate: the command has written its background process id.
    const pidFrom = async (file) => {
      for (
        let i = 0;
        i < 200 && !(existsSync(file) && readFileSync(file, 'utf8').endsWith('\n'));
        i++
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }
      return Number(readFileSync(file, 'utf8'));
    };
    const dir = temp();
    const pids = [];
    try {
      for (const run of [
        (signal, file) =>
          quiet().exec(`sleep 30 >/dev/null 2>&1 & echo $! > '${file}'; wait`, { signal }),
        (signal, file) =>
          quiet().spawn('sh', ['-c', `sleep 30 & echo $! > '${file}'; wait`], { signal }),
      ]) {
        const file = join(dir, `pid${pids.length}`);
        const controller = new AbortController();
        const pending = run(controller.signal, file);
        pids.push(await pidFrom(file));
        controller.abort();
        await assert.rejects(
          pending,
          (err) => err.code === 'ABORT_ERR' && err.message === 'The operation was aborted'
        );
        assert.equal(await gone(pids.at(-1)), true, 'background command survived the abort');
      }
    } finally {
      for (const pid of pids) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
    }
  });

  test(
    'a command that keeps starting processes is killed entirely',
    { timeout: 20000 },
    async () => {
      // Every process the shell starts while its tree is being collected must die too.
      const running = (pid) => {
        try {
          if (existsSync('/proc/self/stat')) {
            const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
            return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
          }
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      // Signals are delivered asynchronously: wait (bounded) for all of them at once.
      const survivorsOf = async (pids) => {
        for (let i = 0; i < 100 && pids.some(running); i++) {
          await new Promise((r) => setTimeout(r, 50));
        }
        return pids.filter(running);
      };
      const dir = temp();
      const file = join(dir, 'pids');
      const pids = () =>
        existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(Number) : [];
      const controller = new AbortController();
      try {
        const pending = quiet().spawn(
          'sh',
          [
            '-c',
            `i=0; while [ $i -lt 500 ]; do sleep 30 >/dev/null 2>&1 & echo $! >> '${file}'; i=$((i+1)); done; wait`,
          ],
          { signal: controller.signal }
        );
        // Gate: the shell has started its first process and is still starting more.
        for (let i = 0; i < 400 && pids().length === 0; i++) {
          await new Promise((r) => setTimeout(r, 25));
        }
        controller.abort();
        await assert.rejects(pending, (err) => err.code === 'ABORT_ERR');
        const started = pids();
        assert.ok(started.length > 0, 'nothing started');
        const survivors = await survivorsOf(started);
        assert.equal(survivors.length, 0, `${survivors.length} of ${started.length} survived`);
      } finally {
        for (const pid of pids()) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            /* already gone */
          }
        }
      }
    }
  );

  test('spawn() honours maxBuffer like exec()', async () => {
    const write = (n) => [process.execPath, ['-e', `process.stdout.write("x".repeat(${n}))`]];
    const tooBig = (err) =>
      err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' &&
      err.message === 'stdout maxBuffer length exceeded';
    assert.equal((await quiet().spawn(...write(1000), { maxBuffer: 1000 })).stdout.length, 1000);
    await assert.rejects(() => quiet().spawn(...write(1001), { maxBuffer: 1000 }), tooBig);
    await assert.rejects(
      () => createShell({ silent: true, maxBuffer: 1000 }).spawn(...write(1001)),
      tooBig
    );
    await assert.rejects(() => quiet().spawn('yes', [], { maxBuffer: 64 * 1024 }), tooBig);
  });

  test('spawn without input closes stdin (cat does not hang)', { timeout: 5000 }, async () => {
    const result = await quiet().spawn('cat');
    assert.equal(result.code, 0);
    const echoed = await quiet().spawn('cat', [], { input: 'hello' });
    assert.equal(echoed.stdout, 'hello');
  });

  test('exec closes stdin (cat does not hang)', { timeout: 5000 }, async () => {
    const result = await quiet().exec('cat');
    assert.equal(result.code, 0);
  });

  test('parallel with failFast settles on the first failure', { timeout: 5000 }, async () => {
    await assert.rejects(
      () => quiet().parallel(['exit 1', 'true', 'true'], { concurrency: 1, failFast: true }),
      (err) => err.code === 'COMMAND_FAILED'
    );
  });

  test('parallel keeps order and honours shell config (silent)', async () => {
    const code = `import { createShell } from ${JSON.stringify(entry)};
      const s = createShell({ silent: true });
      const r = await s.parallel(['echo one', 'echo two', 'exit 2'], { concurrency: 2 });
      process.stderr.write(JSON.stringify(r.map(x => [x.stdout.trim(), x.code])));`;
    const { stdout, stderr } = await run(process.execPath, ['--input-type=module', '-e', code]);
    assert.equal(stdout, '');
    assert.deepEqual(JSON.parse(stderr), [
      ['one', 0],
      ['two', 0],
      ['', 2],
    ]);
  });
});

describe('command errors', () => {
  test('a missing working directory is reported as such, not as "Command not found"', async () => {
    const missing = join(temp(), 'does-not-exist');
    for (const run of [
      () => quiet().exec('echo hi', { cwd: missing }),
      () => quiet().spawn(process.execPath, ['-v'], { cwd: missing }),
    ]) {
      await assert.rejects(
        run,
        (err) =>
          err.code === 'ENOENT' &&
          err.path === missing &&
          err.message === `Working directory does not exist: ${missing}`
      );
    }
    await assert.rejects(
      () => quiet().spawn('definitely-not-a-command-xyz', [], { cwd: temp() }),
      (err) =>
        err.code === 'ENOENT' && err.message === 'Command not found: definitely-not-a-command-xyz'
    );
  });
});

describe('remove safety', () => {
  // Non-recursive on purpose: if the guard were missing these calls would fail with
  // EISDIR instead of deleting anything.
  test('refuses filesystem root, home and the cwd (and its parents)', async () => {
    const fsRoot = isWin ? 'C:\\' : '/';
    for (const target of [fsRoot, '~/', '.', '..']) {
      await assert.rejects(() => fsops.remove(target, { force: true }), /Refusing to remove/);
    }
  });

  test('remove("..") from a nested cwd refuses to delete the parent', async () => {
    const dir = temp();
    mkdirSync(join(dir, 'a', 'b'), { recursive: true });
    writeFileSync(join(dir, 'a', 'keep'), 'x');
    const code = `import { FileSystemOperations } from ${JSON.stringify(entry)};
      await new FileSystemOperations().remove('..', { recursive: true }).catch(e => process.stdout.write(e.message));`;
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', code], {
      cwd: join(dir, 'a', 'b'),
    });
    assert.match(stdout, /Refusing to remove/);
    assert.ok(existsSync(join(dir, 'a', 'keep')));
  });

  test('remove("~/") with a fake HOME leaves it intact', { skip: isWin }, async () => {
    const fakeHome = temp();
    writeFileSync(join(fakeHome, '.bashrc'), 'x');
    const code = `import { FileSystemOperations } from ${JSON.stringify(entry)};
      await new FileSystemOperations().remove('~/', { recursive: true }).catch(e => process.stdout.write(e.message));`;
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, HOME: fakeHome },
    });
    assert.match(stdout, /Refusing to remove the home directory/);
    assert.ok(existsSync(join(fakeHome, '.bashrc')));
  });

  test('remove(".") refuses to delete the working directory', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'f'), 'x');
    const code = `import { FileSystemOperations } from ${JSON.stringify(entry)};
      await new FileSystemOperations().remove('.', { recursive: true }).catch(e => process.stdout.write(e.message));`;
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', code], {
      cwd: dir,
    });
    assert.match(stdout, /Refusing to remove/);
    assert.ok(existsSync(join(dir, 'f')));
  });

  test('empty paths and NUL bytes are rejected', async () => {
    await assert.rejects(() => fsops.remove(''));
    await assert.rejects(() => fsops.remove('', { recursive: true, force: true }));
    await assert.rejects(() => fsops.remove('a\0b', { force: true }), /Invalid characters/);
  });

  test('remove("link/") removes the link, never the target contents', { skip: isWin }, async () => {
    const dir = temp();
    mkdirSync(join(dir, 'outside'));
    writeFileSync(join(dir, 'outside', 'precious'), 'x');
    mkdirSync(join(dir, 'sandbox'));
    symlinkSync(join(dir, 'outside'), join(dir, 'sandbox', 'link'));
    await fsops.remove(join(dir, 'sandbox', 'link') + '/', { recursive: true });
    assert.ok(existsSync(join(dir, 'outside', 'precious')));
    assert.equal(existsSync(join(dir, 'sandbox', 'link')), false);
  });

  test(
    'recursive remove unlinks nested symlinks without following them',
    { skip: isWin },
    async () => {
      const dir = temp();
      mkdirSync(join(dir, 'outside'));
      writeFileSync(join(dir, 'outside', 'precious'), 'x');
      mkdirSync(join(dir, 'tree', 'loop'), { recursive: true });
      symlinkSync(join(dir, 'outside'), join(dir, 'tree', 'escape'));
      symlinkSync(join(dir, 'tree'), join(dir, 'tree', 'loop', 'back'));
      await fsops.remove(join(dir, 'tree'), { recursive: true });
      assert.equal(existsSync(join(dir, 'tree')), false);
      assert.ok(existsSync(join(dir, 'outside', 'precious')));
    }
  );

  test('dangling symlinks can be removed', { skip: isWin }, async () => {
    const dir = temp();
    symlinkSync(join(dir, 'nowhere'), join(dir, 'dangling'));
    await fsops.remove(join(dir, 'dangling'));
    assert.deepEqual(readdirSync(dir), []);
  });

  test(
    'force does not hide permission errors (partial failure is reported)',
    { skip: isWin || process.getuid?.() === 0 },
    async () => {
      const dir = temp();
      mkdirSync(join(dir, 'tree', 'locked'), { recursive: true });
      writeFileSync(join(dir, 'tree', 'locked', 'f'), 'x');
      chmodSync(join(dir, 'tree', 'locked'), 0o555);
      try {
        await assert.rejects(
          () => fsops.remove(join(dir, 'tree'), { recursive: true, force: true }),
          (err) => err.code === 'EACCES'
        );
      } finally {
        chmodSync(join(dir, 'tree', 'locked'), 0o755);
      }
      await fsops.remove(join(dir, 'tree'), { recursive: true, force: true });
      assert.equal(existsSync(join(dir, 'tree')), false);
    }
  );
});

describe('copy and move', () => {
  test('preserve applies to nested files and directories', async () => {
    const dir = temp();
    mkdirSync(join(dir, 'src', 'sub'), { recursive: true });
    writeFileSync(join(dir, 'src', 'sub', 'f'), 'x');
    const old = new Date('2001-01-01T00:00:00Z');
    utimesSync(join(dir, 'src', 'sub', 'f'), old, old);
    if (!isWin) chmodSync(join(dir, 'src', 'sub', 'f'), 0o640);
    utimesSync(join(dir, 'src', 'sub'), old, old);
    await fsops.copy(join(dir, 'src'), join(dir, 'dst'), { recursive: true, preserve: true });
    assert.equal(statSync(join(dir, 'dst', 'sub', 'f')).mtime.toISOString(), old.toISOString());
    assert.equal(statSync(join(dir, 'dst', 'sub')).mtime.toISOString(), old.toISOString());
    if (!isWin) assert.equal(statSync(join(dir, 'dst', 'sub', 'f')).mode & 0o777, 0o640);
  });

  test('followSymlinks copies linked directories and detects cycles', { skip: isWin }, async () => {
    const dir = temp();
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, 'target'));
    writeFileSync(join(dir, 'target', 'f'), 'x');
    symlinkSync(join(dir, 'target'), join(dir, 'src', 'link'));
    await fsops.copy(join(dir, 'src'), join(dir, 'dst'), { recursive: true, followSymlinks: true });
    assert.equal(readFileSync(join(dir, 'dst', 'link', 'f'), 'utf8'), 'x');

    symlinkSync(join(dir, 'src'), join(dir, 'src', 'self'));
    await assert.rejects(
      () =>
        fsops.copy(join(dir, 'src'), join(dir, 'dst2'), { recursive: true, followSymlinks: true }),
      (err) => err.code === 'ELOOP'
    );
  });

  test(
    'without followSymlinks, links are copied as links (pointing outside is kept as a link)',
    { skip: isWin },
    async () => {
      const dir = temp();
      mkdirSync(join(dir, 'src'));
      symlinkSync('/etc', join(dir, 'src', 'etc-link'));
      await fsops.copy(join(dir, 'src'), join(dir, 'dst'), { recursive: true });
      assert.ok(statSync(join(dir, 'dst', 'etc-link'), { throwIfNoEntry: false }));
      assert.equal(readdirSync(join(dir, 'dst')).length, 1);
    }
  );

  test('copying a file onto an existing directory places it inside', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'a.txt'), 'x');
    mkdirSync(join(dir, 'out'));
    await fsops.copy(join(dir, 'a.txt'), join(dir, 'out'));
    assert.equal(readFileSync(join(dir, 'out', 'a.txt'), 'utf8'), 'x');
  });

  test('moving a file onto an existing directory places it inside', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'a.txt'), 'x');
    mkdirSync(join(dir, 'out'));
    await fsops.move(join(dir, 'a.txt'), join(dir, 'out') + '/');
    assert.equal(readFileSync(join(dir, 'out', 'a.txt'), 'utf8'), 'x');
    assert.equal(existsSync(join(dir, 'a.txt')), false);
  });

  test('copying a directory into itself is rejected', async () => {
    const dir = temp();
    mkdirSync(join(dir, 'a'));
    await assert.rejects(
      () => fsops.copy(join(dir, 'a'), join(dir, 'a', 'b'), { recursive: true }),
      /into itself/
    );
  });

  test('isSubpath works with either separator', () => {
    assert.equal(isSubpath('/a/b', '/a/b/c'), true);
    assert.equal(isSubpath('/a/b', '/a/bc'), false);
    assert.equal(isSubpath('/a/b', '/a/b'), false);
    assert.equal(isSubpath('/a/b', '/a'), false);
  });
});

describe('transactions', () => {
  const tx = async (dir, fn, options = {}) => {
    const sh = quiet();
    let error;
    try {
      await sh.transaction(fn, { backupDir: join(dir, '.bk'), ...options });
    } catch (e) {
      error = e;
    }
    return error;
  };

  test('a negative or NaN timeout is rejected instead of timing out after ~1 ms', async () => {
    const dir = temp();
    for (const timeout of [-1, Number.NaN]) {
      let ran = false;
      const error = await tx(
        dir,
        async () => {
          ran = true;
        },
        { timeout }
      );
      assert.equal(error?.code, 'ERR_OUT_OF_RANGE', String(timeout));
      assert.equal(ran, false);
    }
    assert.equal(await tx(dir, async () => {}, { timeout: 5000 }), undefined);
  });

  test('rollback of mkdir never deletes a pre-existing directory', async () => {
    const dir = temp();
    mkdirSync(join(dir, 'existing'));
    writeFileSync(join(dir, 'existing', 'precious.txt'), 'data');
    const error = await tx(dir, async (t) => {
      await t.mkdir(join(dir, 'existing'));
      throw new Error('boom');
    });
    assert.equal(error.message, 'boom');
    assert.equal(readFileSync(join(dir, 'existing', 'precious.txt'), 'utf8'), 'data');
  });

  test('rollback of recursive mkdir removes only what it created', async () => {
    const dir = temp();
    await tx(dir, async (t) => {
      await t.mkdir(join(dir, 'a', 'b', 'c'), { recursive: true });
      throw new Error('boom');
    });
    assert.equal(existsSync(join(dir, 'a')), false);
  });

  test('rollback of copy restores the overwritten destination', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'a'), 'new');
    writeFileSync(join(dir, 'b'), 'original');
    await tx(dir, async (t) => {
      await t.copy(join(dir, 'a'), join(dir, 'b'));
      throw new Error('boom');
    });
    assert.equal(readFileSync(join(dir, 'b'), 'utf8'), 'original');
  });

  test('rollback of move restores both source and overwritten destination', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'a'), 'A');
    writeFileSync(join(dir, 'b'), 'B');
    await tx(dir, async (t) => {
      await t.move(join(dir, 'a'), join(dir, 'b'));
      throw new Error('boom');
    });
    assert.equal(readFileSync(join(dir, 'a'), 'utf8'), 'A');
    assert.equal(readFileSync(join(dir, 'b'), 'utf8'), 'B');
  });

  test('rollback of a recursive directory remove restores the tree', async () => {
    const dir = temp();
    mkdirSync(join(dir, 'tree', 'sub'), { recursive: true });
    writeFileSync(join(dir, 'tree', 'sub', 'f'), 'data');
    await tx(dir, async (t) => {
      await t.remove(join(dir, 'tree'), { recursive: true });
      throw new Error('boom');
    });
    assert.equal(readFileSync(join(dir, 'tree', 'sub', 'f'), 'utf8'), 'data');
  });

  test('a failing tx.exec rolls the transaction back', { skip: isWin }, async () => {
    const dir = temp();
    const error = await tx(dir, async (t) => {
      await t.writeFile(join(dir, 'created'), 'x');
      await t.exec('exit 7');
    });
    assert.equal(error.code, 'COMMAND_FAILED');
    assert.equal(existsSync(join(dir, 'created')), false);
  });

  test('autoCommit: true still commits and cleans backups', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'f'), 'orig');
    const sh = quiet();
    let handle;
    await sh.transaction(
      async (t) => {
        handle = t;
        await t.writeFile(join(dir, 'f'), 'new');
      },
      { autoCommit: true, backupDir: join(dir, '.bk') }
    );
    assert.equal(handle.getState(), 'committed');
    assert.deepEqual(readdirSync(join(dir, '.bk')), []);
  });

  test('dry run has no side effects', async () => {
    const dir = temp();
    mkdirSync(join(dir, 'x'));
    writeFileSync(join(dir, 'x', 'f'), 'data');
    await tx(
      dir,
      async (t) => {
        await t.remove(join(dir, 'x', 'f'));
        await t.copy(join(dir, 'x', 'f'), join(dir, 'y'));
      },
      { dryRun: true }
    );
    assert.equal(existsSync(join(dir, '.bk')), false);
    assert.equal(existsSync(join(dir, 'y')), false);
    assert.ok(existsSync(join(dir, 'x', 'f')));
  });

  test('the transaction timer does not keep the process alive', async () => {
    const dir = temp();
    const code = `import { createShell } from ${JSON.stringify(entry)};
      const s = createShell({ silent: true, retries: 0 });
      await s.transaction(async t => { await t.writeFile(${JSON.stringify(join(dir, 'x'))}, '1'); }, { backupDir: ${JSON.stringify(join(dir, '.bk'))} });`;
    const started = Date.now();
    await run(process.execPath, ['--input-type=module', '-e', code], { timeout: 10000 });
    assert.ok(Date.now() - started < 5000);
  });
});

describe('text processing', () => {
  test('grep with a global RegExp does not skip lines', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'f'), 'foo\nfoo\nfoo\nfoo\n');
    assert.equal((await quiet().grep(/foo/g, join(dir, 'f'))).length, 4);
    assert.deepEqual(
      await new TextOperations().grep(
        /a/g,
        (writeFileSync(join(dir, 'g'), 'a\nb\n'), join(dir, 'g')),
        { multiline: true }
      ),
      ['a']
    );
  });

  test('grep maxMatches is a total across files', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'f1'), 'x\n');
    writeFileSync(join(dir, 'f2'), 'x\nx\n');
    assert.equal(
      (await quiet().grep('x', [join(dir, 'f1'), join(dir, 'f2')], { maxMatches: 2 })).length,
      2
    );
  });

  test('tail ignores the trailing newline and reads large files from the end', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'f'), 'a\nb\nc\n');
    assert.equal(await quiet().tail(join(dir, 'f'), { lines: 2 }), 'b\nc');
    writeFileSync(join(dir, 'crlf'), 'a\r\nb\r\n');
    assert.equal(await quiet().tail(join(dir, 'crlf'), { lines: 1 }), 'b');
    const big = Array.from({ length: 50000 }, (_, i) => `line ${i}`).join('\n');
    writeFileSync(join(dir, 'big'), big);
    assert.equal(
      await quiet().tail(join(dir, 'big'), { lines: 3 }),
      'line 49997\nline 49998\nline 49999'
    );
    assert.equal(await quiet().tail(join(dir, 'big'), { bytes: 5 }), '49999');
    assert.equal(await quiet().head(join(dir, 'big'), { bytes: 6 }), 'line 0');
    assert.equal(await quiet().head(join(dir, 'big'), { lines: 2 }), 'line 0\nline 1');
  });

  test('sort and uniq read file lines like head and tail (CRLF, final newline)', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'crlf'), 'b\r\na\r\nb\r\na');
    writeFileSync(join(dir, 'lf'), 'b\na\nb\n');
    assert.equal(await quiet().sort(join(dir, 'crlf')), 'a\na\nb\nb');
    assert.equal(await quiet().sort(join(dir, 'crlf'), { unique: true }), 'a\nb');
    assert.equal(await quiet().uniq(join(dir, 'crlf')), 'b\na');
    const text = new TextOperations();
    assert.deepEqual(await text.uniq(join(dir, 'lf')), ['b', 'a']);
    assert.deepEqual(await text.uniq(join(dir, 'lf'), { count: true }), ['2 b', '1 a']);
  });

  test('sed() and uniq() work on the whole file, unlike GNU sed/uniq (documented)', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'sed'), 'foo foo\nfoo\n');
    writeFileSync(join(dir, 'uniq'), 'a\nb\na\na\n');
    const text = new TextOperations();
    // Without `global` a string pattern replaces the first match in the file (GNU: per line)
    assert.deepEqual(await text.sed('foo', 'X', join(dir, 'sed')), ['X foo\nfoo\n']);
    assert.deepEqual(await text.sed('foo', 'X', join(dir, 'sed'), { global: true }), ['X X\nX\n']);
    // No `m` flag: ^ is the start of the file; a RegExp keeps its own flags
    assert.deepEqual(await text.sed('^foo', 'X', join(dir, 'sed'), { global: true }), [
      'X foo\nfoo\n',
    ]);
    assert.deepEqual(await text.sed(/foo/, 'X', join(dir, 'sed'), { global: true }), [
      'X foo\nfoo\n',
    ]);
    assert.deepEqual(await text.sed(/^foo/gm, 'X', join(dir, 'sed')), ['X foo\nX\n']);
    // Every repeat is removed, not only adjacent ones (GNU uniq: a, b, a)
    assert.deepEqual(await text.uniq(join(dir, 'uniq')), ['a', 'b']);
    assert.deepEqual(await text.uniq(join(dir, 'uniq'), { count: true }), ['3 a', '1 b']);
    assert.equal(await quiet().uniq(['a', 'b', 'a']), 'a\nb');
  });

  test('TextPipeline grep with a global RegExp keeps every match', async () => {
    assert.deepEqual(await quiet().textPipeline().grep(/a/g).execute(['a', 'a', 'a', 'a']), [
      'a',
      'a',
      'a',
      'a',
    ]);
  });

  test('TextPipeline unique() works when the pipeline is reused', async () => {
    const p = quiet().textPipeline().unique();
    assert.deepEqual(await p.execute(['x', 'y', 'x']), ['x', 'y']);
    assert.deepEqual(await p.execute(['x', 'y']), ['x', 'y']);
  });

  test('TextPipeline filter awaits async predicates', async () => {
    assert.deepEqual(
      await quiet()
        .textPipeline()
        .filter(async (l) => l === 'keep')
        .execute(['keep', 'drop']),
      ['keep']
    );
  });
});

describe('pipelines', () => {
  test('moveTo / remove reject instead of reporting success', async () => {
    const dir = temp();
    mkdirSync(join(dir, 'out'));
    await assert.rejects(() =>
      quiet()
        .filePipeline()
        .moveTo(join(dir, 'out'))
        .execute([join(dir, 'missing.txt')])
    );
    await assert.rejects(() =>
      quiet()
        .filePipeline()
        .remove()
        .execute([join(dir, 'missing.txt')])
    );
  });

  test('failFast: false reports failures through itemError', async () => {
    const errors = [];
    const p = quiet()
      .pipeline({ failFast: false })
      .map((x) => {
        if (x === 2) throw new Error('bad');
        return x;
      });
    p.on('itemError', (e) => errors.push(e.input));
    assert.deepEqual(await p.execute([1, 2, 3]), [1, 3]);
    assert.deepEqual(errors, [2]);
  });

  test('compress("gzip") writes a real gzip file; zip is rejected', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'f.txt'), 'hello');
    const [gz] = await quiet()
      .filePipeline()
      .compress('gzip')
      .execute([join(dir, 'f.txt')]);
    assert.equal(gunzipSync(readFileSync(gz)).toString(), 'hello');
    await assert.rejects(
      () =>
        quiet()
          .filePipeline()
          .compress('zip')
          .execute([join(dir, 'f.txt')]),
      /not supported/
    );
  });

  test('filePipeline().glob() feeds matching files', async () => {
    const dir = temp();
    mkdirSync(join(dir, 'src', 'deep'), { recursive: true });
    writeFileSync(join(dir, 'src', 'a.js'), '1');
    writeFileSync(join(dir, 'src', 'deep', 'b.js'), '12345');
    writeFileSync(join(dir, 'src', 'c.txt'), '1');
    const out = await quiet()
      .filePipeline()
      .glob('src/**/*.js', { cwd: dir })
      .filterBySize(3)
      .execute();
    assert.deepEqual(
      out.map((p) => p.replace(/\\/g, '/').slice(dir.replace(/\\/g, '/').length + 1)),
      ['src/deep/b.js']
    );
  });
});

describe('glob matching', () => {
  test('`src/**` does not match siblings that merely share the prefix', () => {
    const m = createPathMatcher('src/**/*.js');
    assert.equal(m('src/a.js'), true);
    assert.equal(m('src/x/y/a.js'), true);
    assert.equal(m('srcfoo.js'), false);
    assert.equal(m('src-old/a.js'), false);
    assert.equal(m('src\\win\\a.js'), true);
  });

  test('brace alternatives', () => {
    const m = createPathMatcher('src/**/*.{json,css}');
    assert.equal(m('src/a.json'), true);
    assert.equal(m('src/a/b.css'), true);
    assert.equal(m('src/a.js'), false);
    assert.deepEqual(expandBraces('a{b,c{d,e}}f'), ['abf', 'acdf', 'acef']);
    assert.throws(() => expandBraces('{a,b}'.repeat(11)), RangeError);
  });

  test('regex metacharacters are literal', () => {
    assert.equal(createPathMatcher('a+(b).[c]')('a+(b).[c]'), true);
    assert.equal(createPathMatcher('a+(b).[c]')('aa(b)x[c]'), false);
  });

  test('pathological patterns run in linear-ish time (no ReDoS)', () => {
    const started = Date.now();
    assert.equal(createPathMatcher('*a*a*a*a*a*a*a*a*a*b')('a'.repeat(5000)), false);
    assert.equal(createPathMatcher('**/**/**/**/**/x')(Array(2000).fill('d').join('/')), false);
    assert.equal(createPathMatcher('a/**/b/**/c/**/d')(Array(500).fill('a/b/c').join('/')), false);
    assert.ok(Date.now() - started < 1000, `took ${Date.now() - started}ms`);
  });

  test('glob() walks the filesystem, skips dotfiles and survives symlink loops', async () => {
    const dir = temp();
    mkdirSync(join(dir, 'a', 'b'), { recursive: true });
    writeFileSync(join(dir, 'a', 'x.js'), '');
    writeFileSync(join(dir, 'a', 'b', 'y.js'), '');
    writeFileSync(join(dir, 'a', '.hidden.js'), '');
    writeFileSync(join(dir, 'top.js'), '');
    if (!isWin) symlinkSync(join(dir, 'a'), join(dir, 'a', 'b', 'loop'));
    assert.deepEqual(await glob('**/*.js', { cwd: dir }), ['a/b/y.js', 'a/x.js', 'top.js']);
    assert.deepEqual(await glob('*.js', { cwd: dir }), ['top.js']);
    assert.deepEqual(await glob('a/*.js', { cwd: dir, dot: true }), ['a/.hidden.js', 'a/x.js']);
    assert.deepEqual(await glob('**/*.js', { cwd: dir, ignore: 'a/b/**' }), ['a/x.js', 'top.js']);
    if (!isWin) {
      const other = temp();
      writeFileSync(join(other, 'linked.js'), '');
      symlinkSync(other, join(dir, 'a', 'ext'));
      assert.ok(
        !(await glob('**/*.js', { cwd: dir })).includes('a/ext/linked.js'),
        'links not followed by default'
      );
      const followed = await glob('**/*.js', { cwd: dir, followSymlinks: true });
      assert.ok(followed.includes('a/ext/linked.js'));
      assert.ok(
        !followed.some((p) => p.includes('loop/')),
        'a link back to an ancestor is not descended'
      );
    }
    assert.deepEqual(await quiet().glob('top.js', { cwd: dir }), ['top.js']);
    assert.deepEqual(await glob('nope/*.js', { cwd: dir }), []);
  });

  test('a dot segment in the pattern does not let ** or * match other hidden names', async () => {
    const dir = temp();
    for (const d of ['a', '.git/hooks', '.github/workflows']) {
      mkdirSync(join(dir, d), { recursive: true });
    }
    for (const f of [
      '.eslintrc',
      'a/.eslintrc',
      '.git/hooks/.eslintrc',
      '.github/workflows/ci.yml',
      '.github/workflows/.draft.yml',
    ]) {
      writeFileSync(join(dir, f), '');
    }
    assert.deepEqual(await glob('**/.eslintrc', { cwd: dir }), ['.eslintrc', 'a/.eslintrc']);
    assert.deepEqual(await glob('.github/workflows/*.yml', { cwd: dir }), [
      '.github/workflows/ci.yml',
    ]);
    assert.deepEqual(await glob('**/.eslintrc', { cwd: dir, dot: true }), [
      '.eslintrc',
      '.git/hooks/.eslintrc',
      'a/.eslintrc',
    ]);
  });
});

describe('shell API', () => {
  test('plugin command names cannot pollute prototypes or clobber methods', () => {
    const sh = quiet();
    const plugin = (commands) => ({
      name: `p${Math.random()}`,
      version: '1',
      commands,
      install() {},
      uninstall() {},
    });
    assert.throws(
      () => sh.use(plugin({ '__proto__.polluted': async () => 1 })),
      /reserved namespace/
    );
    assert.throws(() => sh.use(plugin({ 'constructor.x': async () => 1 })), /reserved namespace/);
    assert.throws(() => sh.use(plugin({ 'copy.x': async () => 1 })), /reserved namespace/);
    assert.equal(typeof quiet().polluted, 'undefined');
    assert.equal(typeof {}.polluted, 'undefined');
    sh.use(plugin({ 'my.hello': async (n) => `hi ${n}` }));
    assert.equal(typeof sh.my.hello, 'function');
  });

  test('readFile / writeFile / stat', async () => {
    const dir = temp();
    const sh = quiet();
    await sh.writeFile(join(dir, 'nested', 'f.txt'), 'content');
    assert.equal(await sh.readFile(join(dir, 'nested', 'f.txt')), 'content');
    assert.equal((await sh.stat(join(dir, 'nested', 'f.txt'))).size, 7);
    await assert.rejects(
      () => sh.readFile(join(dir, 'missing')),
      (err) => err.code === 'ENOENT'
    );
  });

  test('watcher closed during setup does not keep the process alive', async () => {
    const dir = temp();
    mkdirSync(join(dir, 'sub'));
    const code = `import { createShell } from ${JSON.stringify(entry)};
      const w = createShell({ silent: true }).watch(${JSON.stringify(dir)}); await w.close();`;
    const started = Date.now();
    await run(process.execPath, ['--input-type=module', '-e', code], { timeout: 10000 });
    assert.ok(Date.now() - started < 5000);
  });

  test('watch `ignored` accepts an array of patterns', async () => {
    const dir = temp();
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(dir, 'src'));
    const w = quiet().watch(dir, { ignored: ['node_modules', '.git'], cwd: dir });
    await new Promise((resolve) => w.on('ready', resolve));
    const watched = [...w.watchers.keys()];
    await w.close();
    assert.equal(
      watched.some((p) => p.includes('node_modules')),
      false
    );
    assert.ok(watched.some((p) => p.endsWith('src')));
  });
});

describe('CLI', () => {
  const cli = (args, options = {}) =>
    run(process.execPath, [bin, ...args], options).then(
      (r) => ({ code: 0, ...r }),
      (e) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr })
    );

  test('failed operations exit non-zero instead of printing success', async () => {
    const dir = temp();
    const copy = await cli(['copy', join(dir, 'missing'), join(dir, 'dst')]);
    assert.equal(copy.code, 1);
    assert.doesNotMatch(copy.stdout, /Copied/);
    const remove = await cli(['remove', join(dir, 'missing')]);
    assert.equal(remove.code, 1);
  });

  test('find walks directories', async () => {
    const dir = temp();
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'a.js'), '');
    writeFileSync(join(dir, 'b.js'), '');
    const result = await cli(['find', '*.js'], { cwd: dir });
    assert.equal(result.code, 0);
    assert.deepEqual(result.stdout.trim().split('\n'), ['b.js', 'src/a.js']);
  });

  test(
    'exec propagates the exit code and --version reports package.json',
    { skip: isWin },
    async () => {
      assert.equal((await cli(['exec', 'exit 5', '--silent'])).code, 5);
      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
      assert.equal((await cli(['--version'])).stdout.trim(), `@oxog/shell-core v${pkg.version}`);
    }
  );
});

describe('options passed as undefined and out-of-range timeouts', () => {
  test('exec()/spawn() options passed as undefined keep the shell configuration', async () => {
    const seen = [];
    const record = (method) =>
      vi.spyOn(ProcessOperations.prototype, method).mockImplementation(async (...args) => {
        seen.push(args.at(-1));
        return { stdout: '', stderr: '', code: 0, signal: null, success: true, duration: 0 };
      });
    const spies = [record('exec'), record('spawn')];
    try {
      const sh = createShell({ silent: true, retries: 0, timeout: 1234, maxBuffer: 4096 });
      const unset = { timeout: undefined, maxBuffer: undefined, silent: undefined };
      await sh.exec('cmd', unset);
      await sh.spawn('cmd', [], unset);
      await sh.parallel([{ command: 'cmd', options: unset }]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    assert.equal(seen.length, 3);
    for (const options of seen) {
      assert.equal(options.timeout, 1234);
      assert.equal(options.maxBuffer, 4096);
      assert.equal(options.silent, true);
    }
  });

  test('transaction options passed as undefined keep the defaults', async () => {
    const dir = temp();
    const file = join(dir, 'data.txt');
    writeFileSync(file, 'old');
    const cwd = process.cwd();
    process.chdir(dir); // the default backupDir is relative to the working directory
    try {
      await quiet().transaction(async (tx) => tx.writeFile(file, 'new'), {
        backupDir: undefined,
        timeout: undefined,
      });
    } finally {
      process.chdir(cwd);
    }
    assert.equal(readFileSync(file, 'utf8'), 'new');
  });

  test('timeouts above 2147483647 ms are rejected instead of firing at once', async () => {
    const dir = temp();
    const marker = join(dir, 'ran');
    const script = `require("fs").writeFileSync(${JSON.stringify(marker)}, "x")`;
    const processes = new ProcessOperations();
    for (const timeout of [2 ** 31, Infinity]) {
      await assert.rejects(processes.spawn(process.execPath, ['-e', script], { timeout }), {
        code: 'ERR_OUT_OF_RANGE',
      });
      await assert.rejects(processes.exec(`"${process.execPath}" -e '${script}'`, { timeout }), {
        code: 'ERR_OUT_OF_RANGE',
      });
      assert.throws(() => new Transaction(quiet(), { timeout }), { code: 'ERR_OUT_OF_RANGE' });
    }
    assert.equal(existsSync(marker), false);
    const result = await processes.spawn(process.execPath, ['-e', ''], {
      timeout: 2 ** 31 - 1,
      silent: true,
    });
    assert.equal(result.success, true);
  });
});

describe('unknown killSignal', () => {
  test('spawn() rejects an unknown killSignal before starting the command', async () => {
    // Accepted unchecked, it threw inside the background kill once the timeout or
    // abort fired: an unhandled rejection that ended the process.
    const dir = temp();
    const marker = join(dir, 'ran');
    const script = `require("fs").writeFileSync(${JSON.stringify(marker)}, "x")`;
    const processes = new ProcessOperations();
    for (const killSignal of ['SIGFOO', 'toString', 999]) {
      await assert.rejects(
        processes.spawn(process.execPath, ['-e', script], { killSignal, timeout: 1000 }),
        { name: 'TypeError', code: 'ERR_UNKNOWN_SIGNAL' }
      );
    }
    assert.equal(existsSync(marker), false);
    const result = await processes.spawn(process.execPath, ['-e', ''], {
      killSignal: 'SIGINT',
      silent: true,
    });
    assert.equal(result.success, true);
  });
});

afterAll(() => {
  for (const name of readdirSync(tmpdir())) {
    if (name.startsWith('sc-hardening-')) {
      try {
        rmSync(join(tmpdir(), name), { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }
});
