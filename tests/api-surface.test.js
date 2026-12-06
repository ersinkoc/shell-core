// Direct tests of public API surface that the scenario suites reach only partly:
// the PluginManager registry, GitPlugin argument handling (against a fake shell,
// so no real git runs), TextOperations.cut, the transaction manager and the hot
// reloader. Added with the move to vitest, whose coverage cannot see the
// subprocesses that previously contributed to the c8 numbers.
import { describe, test, afterAll } from 'vitest';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PluginManager,
  BasePlugin,
  GitPlugin,
  ShellError,
  TextOperations,
  createShell,
  createHotReloader,
  HotReloader,
} from '../src/index.ts';
import { createTransactionManager } from '../src/transaction.ts';

const dirs = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-api-'));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A shell stand-in that records spawn() calls. */
function fakeShell({ silent = true } = {}) {
  const calls = [];
  return {
    calls,
    getConfig: () => ({ silent }),
    spawn: async (command, args) => {
      calls.push([command, ...args]);
      return { stdout: `ran ${args.join(' ')}`, stderr: '', code: 0, success: true };
    },
  };
}

describe('PluginManager', () => {
  const plugin = (overrides = {}) => ({
    name: 'p',
    version: '1.0.0',
    commands: {
      hello: (who) => `hello ${who}`,
      fail: () => {
        throw new Error('nope');
      },
    },
    filters: {
      even: (n) => n % 2 === 0,
      broken: () => {
        throw new Error('bad filter');
      },
    },
    transformers: {
      upper: (s) => s.toUpperCase(),
      factory: (suffix) => (s) => `${s}${suffix}`,
      notFactory: () => 42,
      broken: () => {
        throw new Error('bad transformer');
      },
    },
    ...overrides,
  });

  test('registers and runs commands, filters and transformers', async () => {
    const pm = new PluginManager(fakeShell());
    pm.use(plugin());

    assert.ok(pm.hasCommand('hello'));
    assert.equal(typeof pm.getCommand('hello'), 'function');
    assert.equal(await pm.executeCommand('hello', 'world'), 'hello world');
    assert.deepEqual([...pm.getCommands()].sort(), ['fail', 'hello']);

    assert.ok(pm.hasFilter('even'));
    assert.equal(typeof pm.getFilter('even'), 'function');
    assert.equal(pm.applyFilter('even', 4), true);
    assert.deepEqual([...pm.getFilters()].sort(), ['broken', 'even']);

    assert.ok(pm.hasTransformer('upper'));
    assert.equal(pm.applyTransformer('upper', 'abc'), 'ABC');
    assert.equal(pm.getTransformer('upper')('x'), 'X');
    assert.equal(pm.getTransformer('factory', '!')('x'), 'x!');
    assert.deepEqual([...pm.getTransformers()].sort(), [
      'broken',
      'factory',
      'notFactory',
      'upper',
    ]);

    const info = pm.getPluginInfo('p');
    assert.equal(info.name, 'p');
    assert.equal(info.version, '1.0.0');
    assert.equal(pm.getPluginInfo('missing'), undefined);
    assert.equal(pm.listPlugins().length, 1);
  });

  test('wraps handler failures and unknown names in PLUGIN_ERROR', async () => {
    const pm = new PluginManager(fakeShell());
    pm.use(plugin());

    await assert.rejects(() => pm.executeCommand('fail'), /Command 'fail' failed: nope/);
    await assert.rejects(() => pm.executeCommand('missing'), /Command 'missing' not found/);
    assert.throws(() => pm.applyFilter('broken', 1), /Filter 'broken' failed: bad filter/);
    assert.throws(() => pm.applyFilter('missing', 1), /Filter 'missing' not found/);
    assert.throws(
      () => pm.applyTransformer('broken', 1),
      /Transformer 'broken' failed: bad transformer/
    );
    assert.throws(() => pm.applyTransformer('missing', 1), /Transformer 'missing' not found/);
    assert.throws(() => pm.getTransformer('missing'), /Transformer 'missing' not found/);
    assert.throws(() => pm.getTransformer('notFactory', 1), /did not return a function/);
    assert.throws(
      () => pm.getTransformer('missing'),
      (error) => error instanceof ShellError && error.code === 'PLUGIN_ERROR'
    );
  });

  test('rejects invalid and duplicate plugins, and unknown uninstalls', () => {
    const pm = new PluginManager(fakeShell());
    assert.throws(() => pm.use({ name: '', version: '1' }), /must have name and version/);
    assert.throws(() => pm.use({ name: 'x' }), /must have name and version/);
    pm.use({ name: 'x', version: '1' });
    assert.throws(() => pm.use({ name: 'x', version: '1' }), /already installed/);
    assert.throws(() => pm.unuse('missing'), /is not installed/);
  });

  test('install and uninstall failures are wrapped', () => {
    const pm = new PluginManager(fakeShell());
    assert.throws(
      () =>
        pm.use({
          name: 'bad',
          version: '1',
          install: () => {
            throw new Error('boom');
          },
        }),
      /Failed to install plugin 'bad': boom/
    );
    pm.use({
      name: 'bad2',
      version: '1',
      uninstall: () => {
        throw new Error('stuck');
      },
    });
    assert.throws(() => pm.unuse('bad2'), /Failed to uninstall plugin 'bad2': stuck/);
  });

  test('warns when a later plugin overrides a name, unless the shell is silent', () => {
    const warnings = [];
    const original = console.warn;
    console.warn = (message) => warnings.push(message);
    try {
      const loud = new PluginManager(fakeShell({ silent: false }));
      loud.use({
        name: 'a',
        version: '1',
        commands: { c: () => 1 },
        filters: { f: () => true },
        transformers: { t: (x) => x },
      });
      loud.use({
        name: 'b',
        version: '1',
        commands: { c: () => 2 },
        filters: { f: () => false },
        transformers: { t: (x) => x },
      });
      assert.equal(warnings.length, 3);
      assert.match(warnings[0], /Command 'c'/);
      assert.match(warnings[1], /Filter 'f'/);
      assert.match(warnings[2], /Transformer 't'/);

      warnings.length = 0;
      const quiet = new PluginManager(fakeShell({ silent: true }));
      quiet.use({ name: 'a', version: '1', commands: { c: () => 1 } });
      quiet.use({ name: 'b', version: '1', commands: { c: () => 2 } });
      assert.equal(warnings.length, 0);
    } finally {
      console.warn = original;
    }
  });

  test('unuse removes every registration of the plugin', () => {
    const pm = new PluginManager(fakeShell());
    pm.use(plugin());
    pm.unuse('p');
    assert.equal(pm.hasCommand('hello'), false);
    assert.equal(pm.hasFilter('even'), false);
    assert.equal(pm.hasTransformer('upper'), false);
    assert.equal(pm.getPlugin('p'), undefined);
  });
});

describe('BasePlugin', () => {
  test('install/uninstall call the hooks with the shell', () => {
    const seen = [];
    class Hooks extends BasePlugin {
      name = 'hooks';
      version = '1.0.0';
      onInstall(shell) {
        seen.push(['install', shell]);
      }
      onUninstall(shell) {
        seen.push(['uninstall', shell]);
      }
    }
    const shell = {};
    const plugin = new Hooks();
    plugin.install(shell);
    plugin.uninstall();
    plugin.uninstall(); // second call: nothing installed, no hook
    assert.deepEqual(seen, [
      ['install', shell],
      ['uninstall', shell],
    ]);
  });
});

describe('GitPlugin (fake shell, no git)', () => {
  const installed = () => {
    const shell = fakeShell();
    const git = new GitPlugin();
    git.install(shell);
    return { shell, git };
  };

  test('builds argv for every command and option', async () => {
    const { shell } = installed();
    await shell.git.status();
    await shell.git.add();
    await shell.git.add('a.txt');
    await shell.git.add(['a.txt', 'b.txt']);
    await shell.git.commit('msg');
    await shell.git.commit('msg', { amend: true });
    await shell.git.push();
    await shell.git.push('upstream', 'main');
    await shell.git.pull();
    await shell.git.pull('upstream', 'dev');
    await shell.git.branch();
    await shell.git.branch('feature');
    await shell.git.branch('feature', { delete: true });
    await shell.git.branch('feature', { delete: true, force: true });
    await shell.git.checkout('main');
    await shell.git.checkout('topic', { create: true });
    await shell.git.log();
    await shell.git.log({ oneline: true, graph: true, all: true, limit: 5.7 });
    await shell.git.diff();
    await shell.git.diff('a.txt', { cached: true, stat: true });
    await shell.git.diff(['a.txt', 'b.txt']);

    assert.deepEqual(
      shell.calls.map((argv) => argv.join(' ')),
      [
        'git status --porcelain',
        'git add -- .',
        'git add -- a.txt',
        'git add -- a.txt b.txt',
        'git commit -m msg',
        'git commit --amend -m msg',
        'git push origin',
        'git push upstream main',
        'git pull origin',
        'git pull upstream dev',
        'git branch',
        'git branch feature',
        'git branch -d feature',
        'git branch -D feature',
        'git checkout main',
        'git checkout -b topic',
        'git log',
        'git log --oneline --graph --all -n5',
        'git diff',
        'git diff --cached --stat -- a.txt',
        'git diff -- a.txt b.txt',
      ]
    );
    assert.equal(await shell.git.status(), 'ran status --porcelain');
  });

  test('rejects option-like refs and bad limits', async () => {
    const { shell } = installed();
    await assert.rejects(() => shell.git.push('-x'), /Invalid git remote/);
    await assert.rejects(() => shell.git.pull('origin', '--evil'), /Invalid git branch/);
    await assert.rejects(() => shell.git.branch('-D'), /Invalid git branch/);
    await assert.rejects(() => shell.git.checkout(''), /Invalid git branch/);
    await assert.rejects(() => shell.git.checkout('a\nb'), /Invalid git branch/);
    await assert.rejects(() => shell.git.log({ limit: -1 }), /Invalid git log limit/);
    assert.equal(shell.calls.length, 0);
  });

  test('commands fail before install and the namespace goes away on uninstall', async () => {
    const git = new GitPlugin();
    for (const name of Object.keys(git.commands)) {
      await assert.rejects(() => git.commands[name](), /Plugin not installed/);
    }
    const { shell, git: installedGit } = installed();
    const existing = shell.git;
    new GitPlugin().install(shell); // a second install keeps the first namespace
    assert.equal(shell.git, existing);
    installedGit.uninstall();
    assert.equal(shell.git, undefined);
  });
});

describe('TextOperations.cut', () => {
  const text = new TextOperations();

  test('selects fields by list and range', () => {
    const input = 'a\tb\tc\td\n1\t2\t3\t4';
    assert.deepEqual(text.cut(input, { fields: '1,3' }), ['a\tc', '1\t3']);
    assert.deepEqual(text.cut(input, { fields: '2-3' }), ['b\tc', '2\t3']);
    assert.deepEqual(
      text.cut('a,b,c', { fields: '1-2,9,x,a-b', delimiter: ',', outputDelimiter: ';' }),
      ['a;b']
    );
  });

  test('selects characters by list and range', () => {
    assert.deepEqual(text.cut('abcdef', { characters: '1,3-4' }), ['acd']);
    assert.deepEqual(text.cut('abc', { characters: '2-9,7,x,a-b' }), ['bc']);
  });

  test('without a selection returns the lines unchanged', () => {
    assert.deepEqual(text.cut('x\ny'), ['x', 'y']);
  });
});

describe('TransactionManager', () => {
  test('tracks active transactions, commits and rolls back all of them', async () => {
    const dir = temp();
    const shell = createShell({ silent: true, retries: 0 });
    const manager = createTransactionManager(shell);
    const started = [];
    const committed = [];
    const rolledBack = [];
    manager.on('transactionStarted', (r) => started.push(r.id));
    manager.on('transactionCommitted', (r) => committed.push(r.id));
    manager.on('transactionRolledBack', (r) => rolledBack.push(r.id));

    const backupDir = join(dir, '.backups');
    const a = manager.begin({ backupDir });
    const b = manager.begin({ backupDir });
    const id = a.getResult().id;
    assert.equal(manager.getTransaction(id), a);
    assert.equal(manager.getActiveTransactions().length, 2);

    await a.writeFile(join(dir, 'a.txt'), 'a');
    await b.writeFile(join(dir, 'b.txt'), 'b');
    await manager.commitAll();
    assert.equal(manager.getActiveTransactions().length, 0);
    assert.equal(committed.length, 2);

    const c = manager.begin({ backupDir });
    await c.writeFile(join(dir, 'c.txt'), 'c');
    await manager.rollbackAll();
    assert.equal(existsSync(join(dir, 'c.txt')), false);
    assert.equal(rolledBack.length, 1);
    assert.equal(started.length, 3);
    assert.equal(manager.getTransaction(id), undefined);
  });

  test('spawn, readFile and getRollbackErrors', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'f.txt'), 'content');
    const shell = createShell({ silent: true, retries: 0 });
    const manager = createTransactionManager(shell);
    const tx = manager.begin({ backupDir: join(dir, '.backups') });

    const ok = await tx.spawn(process.execPath, ['-e', 'process.stdout.write("hi")']);
    assert.equal(ok.stdout, 'hi');
    assert.equal(await tx.readFile(join(dir, 'f.txt')), 'content');
    await assert.rejects(
      () => tx.spawn(process.execPath, ['-e', 'process.exit(3)']),
      /exit|failed|code/i
    );
    await tx.rollback();
    assert.equal(tx.getState(), 'rolled_back');
    assert.deepEqual(tx.getRollbackErrors(), []);
    assert.equal(readFileSync(join(dir, 'f.txt'), 'utf8'), 'content');
  });

  test('dry-run spawn records the step without running it', async () => {
    const dir = temp();
    const manager = createTransactionManager(createShell({ silent: true, retries: 0 }));
    const tx = manager.begin({ backupDir: join(dir, '.backups'), dryRun: true });
    const result = await tx.spawn('definitely-not-a-command-xyz', ['--flag']);
    assert.equal(result.stdout, '[DRY RUN]');
    assert.equal(tx.getSteps().length, 1);
  });
});

describe('HotReloader', () => {
  test('debounces reloads for matching extensions and closes cleanly', async () => {
    const dir = temp();
    const reloader = createHotReloader({ debounceTime: 20, extensions: ['js'] });
    assert.ok(reloader instanceof HotReloader);
    const reloads = [];
    reloader.on('reload', (event) => reloads.push(event));

    reloader.watch(dir, { cwd: dir });
    reloader.watch(dir, { cwd: dir }); // re-watching closes the previous watcher
    await new Promise((resolve) => setTimeout(resolve, 200));

    writeFileSync(join(dir, 'app.js'), 'x');
    writeFileSync(join(dir, 'notes.txt'), 'x');
    const deadline = Date.now() + 3000;
    while (!reloads.some((r) => r.path.endsWith('app.js')) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(reloads.some((r) => r.path.endsWith('app.js')));
    assert.ok(!reloads.some((r) => r.path.endsWith('notes.txt')));

    await reloader.close();
    await reloader.close(); // idempotent
  });

  test('debounceTime: 0 is kept (no debounce), not replaced by the 300 ms default', () => {
    assert.equal(new HotReloader({ debounceTime: 0 })['debounceTime'], 0);
    assert.equal(new HotReloader()['debounceTime'], 300);
    assert.equal(new HotReloader({ debounceTime: undefined })['debounceTime'], 300);
  });

  test('shouldReload accepts every path without an extension list', () => {
    const reloader = new HotReloader();
    assert.equal(reloader.shouldReload('anything'), true);
    const filtered = new HotReloader({ extensions: ['ts'] });
    assert.equal(filtered.shouldReload('a.TS'), true);
    assert.equal(filtered.shouldReload('a.js'), false);
  });
});

describe('Shell helpers', () => {
  test('find() and clearCache()', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'one.log'), '');
    writeFileSync(join(dir, 'two.txt'), '');
    const shell = createShell({ silent: true, retries: 0 });
    let cleared = false;
    shell.on('cacheCleared', () => {
      cleared = true;
    });
    shell.clearCache();
    assert.ok(cleared);
    const found = await shell.find('*.log').execute([join(dir, 'one.log'), join(dir, 'two.txt')]);
    assert.deepEqual(found, [join(dir, 'one.log')]);
  });

  test('error factories', () => {
    const timeout = ShellError.timeout('op', 5, '/p');
    assert.equal(timeout.code, 'TIMEOUT');
    assert.match(timeout.message, /timed out after 5ms/);
    const denied = ShellError.permissionDenied('/p', 'op');
    assert.equal(denied.code, 'PERMISSION_DENIED');
    assert.match(denied.message, /Permission denied: \/p/);
  });
});

describe('Pipeline options', () => {
  test('dryRun reports the plan and returns the input unchanged', async () => {
    const shell = createShell({ silent: true, retries: 0 });
    const plans = [];
    const pipeline = shell.pipeline({ dryRun: true }).map((x) => x.toUpperCase(), 'upper');
    pipeline.on('dryRun', (plan) => plans.push(plan));
    assert.deepEqual(await pipeline.execute(['a', 'b']), ['a', 'b']);
    const text = shell.textPipeline({ dryRun: true }).grep('a');
    text.on('dryRun', (plan) => plans.push(plan));
    assert.deepEqual(await text.execute('a'), ['a']);
    assert.deepEqual(
      plans.map((p) => p.steps),
      [['upper'], ['grep-a']]
    );
  });

  test('verbose pipelines emit step events; failFast: false reports item errors', async () => {
    const shell = createShell({ silent: true, retries: 0 });
    const events = [];
    const pipeline = shell.pipeline({ verbose: true, failFast: false, parallel: 1 }).map((x) => {
      if (x === 'bad') throw new Error('bad item');
      return x;
    }, 'check');
    pipeline.on('stepStart', (e) => events.push(['start', e.step]));
    pipeline.on('stepComplete', (e) => events.push(['complete', e.step, e.outputs]));
    pipeline.on('itemError', (e) => events.push(['itemError', e.input]));
    assert.deepEqual(await pipeline.execute(['ok', 'bad']), ['ok']);
    assert.deepEqual(events, [
      ['start', 'check'],
      ['itemError', 'bad'],
      ['complete', 'check', 1],
    ]);
  });

  test('file info and size/age filters', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'small.txt'), 'x');
    writeFileSync(join(dir, 'big.txt'), 'x'.repeat(100));
    const shell = createShell({ silent: true, retries: 0 });
    const files = [join(dir, 'small.txt'), join(dir, 'big.txt'), join(dir, 'missing.txt')];

    const info = await shell
      .filePipeline()
      .filter((p) => existsSync(p))
      .getInfo()
      .execute(files);
    assert.deepEqual(
      info.map((i) => i.size),
      [1, 100]
    );
    assert.deepEqual(await shell.filePipeline().filterBySize({ min: 10 }).execute(files), [
      files[1],
    ]);
    assert.deepEqual(await shell.filePipeline().filterBySize(0, 10).execute(files), [files[0]]);
    const future = new Date(Date.now() + 60_000);
    assert.deepEqual(
      await shell.filePipeline().filterByAge(future).execute(files),
      files.slice(0, 2)
    );
    assert.deepEqual(await shell.filePipeline().filterByAge(undefined, future).execute(files), []);
  });
});
