/**
 * README examples, verbatim. Every ```javascript / ```typescript block of
 * README.md is reproduced below between `README` markers (imports omitted:
 * they are hoisted to the top of this file and point at the package source)
 * and run; a type-check test compiles every block with the TypeScript compiler
 * (strict) against the package source. The drift guard at the bottom fails
 * when a README block changes without this file being updated.
 *
 * Nothing here runs a real command or signals a process: `child_process` is
 * replaced by a scripted fake (`npm --version`, `git status`, `tsc`, `rsync`,
 * ... only produce the output this file scripts) and `process.kill` throws.
 * File operations are real, in a temporary directory that is the current
 * directory while an example runs. Names the examples assume (`shell`,
 * `lines`, `urls`, `userMessage`, ...) are defined per test. Lines marked
 * `(test)` are test setup inside an example, not part of it.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import ts from 'typescript';
import * as api from '../../src/index.ts';
import { createShell } from '../../src/index.ts';

/** Scripted command lines: what the fake child_process answers. */
const proc = vi.hoisted(() => ({ calls: [], script: new Map() }));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal();
  const respond = (line, cwd) => {
    const scripted = proc.script.get(line);
    if (typeof scripted === 'function') return scripted(cwd) ?? {};
    return scripted ?? { code: 127, stderr: `sh: 1: ${line.split(' ')[0]}: not found\n` };
  };
  const fakeChild = () =>
    Object.assign(new EventEmitter(), {
      pid: undefined, // nothing to signal
      exitCode: null,
      signalCode: null,
      kill: () => true,
    });
  const exec = (command, options, callback) => {
    proc.calls.push({ via: 'exec', command, cwd: options.cwd, env: options.env });
    const child = Object.assign(fakeChild(), {
      stdin: { end() {} },
      stdout: { destroy() {} },
      stderr: { destroy() {} },
    });
    setImmediate(() => {
      const { code = 0, stdout = '', stderr = '' } = respond(command, options.cwd);
      const error = code
        ? Object.assign(new Error(`Command failed: ${command}\n${stderr}`), { code })
        : null;
      callback(error, stdout, stderr);
    });
    return child;
  };
  const spawn = (command, args, options) => {
    proc.calls.push({ via: 'spawn', command, args, cwd: options.cwd, shell: options.shell });
    const stream = () => Object.assign(new EventEmitter(), { setEncoding() {}, destroy() {} });
    const child = Object.assign(fakeChild(), {
      stdin: Object.assign(new EventEmitter(), { end() {} }),
      stdout: stream(),
      stderr: stream(),
    });
    setImmediate(() => {
      const { code = 0, stdout = '', stderr = '' } = respond([command, ...args].join(' '), options.cwd);
      if (stdout) child.stdout.emit('data', stdout);
      if (stderr) child.stderr.emit('data', stderr);
      child.emit('close', code, null);
    });
    return child;
  };
  const execFile = (file) => {
    throw new Error(`test: execFile(${file}) is not scripted`);
  };
  return { ...actual, exec, spawn, execFile, default: { ...actual, exec, spawn, execFile } };
});

// vitest runs from the package root
const projectDir = process.cwd();
const readmePath = resolve(projectDir, 'README.md');
const thisFile = resolve(projectDir, 'tests/readme/readme-examples.test.js');

let workDir;
let logs;
let output;

/** Creates files (path -> content) in the work directory. */
function fixture(tree) {
  for (const [path, content] of Object.entries(tree)) {
    mkdirSync(dirname(join(workDir, path)), { recursive: true });
    writeFileSync(join(workDir, path), content);
  }
}

/** Every file and directory below `dir` of the work directory (relative, sorted). */
function tree(dir = '.') {
  const base = join(workDir, dir);
  if (!existsSync(base)) return [];
  return readdirSync(base, { recursive: true })
    .map((entry) => String(entry).split('\\').join('/'))
    .sort();
}

const read = (path) => readFileSync(join(workDir, path), 'utf8');

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'shell-core-readme-'));
  process.chdir(workDir);
  proc.calls.length = 0;
  proc.script.clear();
  logs = [];
  output = [];
  for (const method of ['log', 'warn', 'error']) {
    vi.spyOn(console, method).mockImplementation((...args) => logs.push([method, ...args]));
  }
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, 'write').mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });
  }
  vi.spyOn(process, 'kill').mockImplementation((pid) => {
    throw new Error(`test: refusing to signal PID ${pid}`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(projectDir);
  rmSync(workDir, { recursive: true, force: true });
});

describe('README examples (fake child_process, temporary directory)', () => {
  test('Quick Start', async () => {
    fixture({
      'source.txt': 'source',
      'old-file.txt': 'old',
      'data.txt': 'line 1\nimportant: a\nline 3\nimportant: b\n',
      'src/index.ts': 'export {};',
      'src/lib/util.js': 'x'.repeat(2000),
      'src/small.js': 'x',
      'node_modules/dep/index.js': 'x'.repeat(5000),
    });
    proc.script.set('npm --version', { stdout: '10.9.0\n' });
    // README:begin
    const shell = createShell({ fatal: true }); // throw on failed file operations

    // Basic file operations
    await shell.copy('source.txt', 'destination.txt');
    await shell.mkdir('new-directory', { recursive: true });
    await shell.remove('old-file.txt');

    // Command execution: a non-zero exit is reported, not thrown
    const result = await shell.exec('npm --version');
    console.log(result.success, result.code, result.stdout);

    // Files
    const content = await shell.readFile('data.txt');
    const files = await shell.glob('src/**/*.{js,ts}');

    // Text processing
    const important = await shell.textPipeline()
      .grep('important')
      .head(10)
      .execute(content.split('\n'));

    // Pipeline operations
    await shell.filePipeline()
      .glob('**/*.js', { ignore: 'node_modules/**' })
      .filterBySize({ min: 1000 })
      .copyTo('backup/')
      .execute();
    // README:end
    expect(read('destination.txt')).toBe('source');
    expect(statSync(join(workDir, 'new-directory')).isDirectory()).toBe(true);
    expect(existsSync(join(workDir, 'old-file.txt'))).toBe(false);
    expect(logs).toEqual([['log', true, 0, '10.9.0\n']]);
    expect(output).toEqual(['10.9.0\n']); // not silent: the command output is echoed
    expect([...files].sort()).toEqual(['src/index.ts', 'src/lib/util.js', 'src/small.js']);
    expect(important).toEqual(['important: a', 'important: b']);
    expect(tree('backup')).toEqual(['util.js']); // only the >= 1000 byte file outside node_modules
  });

  test('Shell Instance', () => {
    // README:begin
    const shell = createShell({
      silent: false,          // Echo command output to this process's stdout/stderr
      fatal: false,           // See "Error handling" below
      verbose: false,         // Emit pipeline step events
      maxBuffer: 1024 * 1024, // exec()/spawn() output limit (bytes per stream)
      timeout: 30000,         // Default command timeout (ms)
      retries: 3,             // Retries for transient file-system errors (EBUSY, EMFILE, ...)
      cwd: process.cwd()      // Working directory (note: configure({ cwd }) calls process.chdir)
    });
    // README:end
    expect(shell.getConfig()).toMatchObject({
      silent: false,
      fatal: false,
      verbose: false,
      maxBuffer: 1024 * 1024,
      timeout: 30000,
      retries: 3,
      cwd: workDir,
    });
  });

  test('Error handling (fatal: false resolves and emits, fatal: true rejects)', async () => {
    const lenient = createShell({ silent: true });
    const errors = [];
    lenient.on('error', (error) => errors.push(error));
    await expect(lenient.copy('missing.txt', 'x.txt')).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(api.ShellError);

    const strict = createShell({ fatal: true, silent: true });
    await expect(strict.copy('missing.txt', 'x.txt')).rejects.toBeInstanceOf(api.ShellError);

    proc.script.set('false', { code: 1 });
    await expect(strict.exec('false')).resolves.toMatchObject({ success: false, code: 1 });
  });

  test('File System Operations', async () => {
    fixture({
      'file.txt': 'hello',
      'backup/.keep': '',
      'existing-dir/.keep': '',
      'src/a.ts': 'a',
      'src/types/b.d.ts': 'b',
      'src/nested/c.ts': 'c',
      'old-location/file.txt': 'moved',
      'new-location/.keep': '',
      'unwanted-file.txt': 'x',
      'build/out/x.js': 'x',
    });
    const shell = createShell({ silent: true });
    // README:begin
    // File operations
    await shell.copy('file.txt', 'backup/file.txt');          // backup/ must exist
    await shell.copy('file.txt', 'existing-dir');            // -> existing-dir/file.txt (like cp)
    await shell.copy('src', 'dist', { recursive: true, preserve: true });
    await shell.move('old-location/file.txt', 'new-location/');
    await shell.remove('unwanted-file.txt');
    await shell.remove('build', { recursive: true, force: true });
    await shell.touch('new-file.txt');
    await shell.writeFile('notes/todo.txt', 'write tests\n');  // creates notes/
    const text = await shell.readFile('notes/todo.txt');

    // Directory operations
    await shell.mkdir('nested/directory', { recursive: true });

    // File information
    const info = await shell.stat('file.txt');
    console.log(`Size: ${info.size}, Modified: ${info.mtime}`);

    // Globbing: *, ?, ** and {a,b}; dotfiles are skipped unless { dot: true }
    const sources = await shell.glob('src/**/*.ts', { ignore: '**/*.d.ts' });
    // README:end
    expect(read('backup/file.txt')).toBe('hello');
    expect(read('existing-dir/file.txt')).toBe('hello');
    expect(tree('dist')).toEqual(['a.ts', 'nested', 'nested/c.ts', 'types', 'types/b.d.ts']);
    const mtime = (path) => statSync(join(workDir, path)).mtimeMs;
    expect(Math.abs(mtime('dist/a.ts') - mtime('src/a.ts'))).toBeLessThan(1); // preserve: true
    expect(read('new-location/file.txt')).toBe('moved');
    expect(existsSync(join(workDir, 'old-location/file.txt'))).toBe(false);
    expect(existsSync(join(workDir, 'unwanted-file.txt'))).toBe(false);
    expect(existsSync(join(workDir, 'build'))).toBe(false);
    expect(read('new-file.txt')).toBe('');
    expect(text).toBe('write tests\n');
    expect(statSync(join(workDir, 'nested/directory')).isDirectory()).toBe(true);
    expect(logs).toEqual([['log', `Size: 5, Modified: ${info.mtime}`]]);
    expect(info.mtime).toBeInstanceOf(Date);
    expect([...sources].sort()).toEqual(['src/a.ts', 'src/nested/c.ts']);
  });

  test('File System Operations: remove refuses /, ~ and the working directory', async () => {
    const shell = createShell({ fatal: true, silent: true });
    for (const path of ['/', process.env.HOME ?? '/root', '.', '..']) {
      await expect(shell.remove(path, { recursive: true, force: true }), path).rejects.toThrow();
    }
    expect(existsSync(workDir)).toBe(true);
  });

  test('Command Execution', async () => {
    const userMessage = 'fix: "quotes" & $(no injection)';
    proc.script.set('node --version', { stdout: 'v22.0.0\n' });
    proc.script.set('git status', { code: 128, stderr: 'fatal: not a git repository\n' });
    proc.script.set(`git commit -m ${userMessage}`, { stdout: '[main 1234567] fix\n' });
    for (const command of ['npm test', 'npm run lint', 'npm run build']) {
      proc.script.set(command, { stdout: `${command} ok\n` });
    }
    const shell = createShell({ silent: true });
    // README:begin
    // Simple command execution
    const result = await shell.exec('node --version');
    console.log(result.stdout);

    // Command with options
    const status = await shell.exec('git status', {
      cwd: '/path/to/repo',
      timeout: 10000,
      env: { GIT_DIR: '/custom/git' } // merged over process.env
    });
    if (!status.success) console.error(`git exited with ${status.code}`);

    // Arguments are passed without a shell (no quoting/injection issues)
    await shell.spawn('git', ['commit', '-m', userMessage]);

    // Parallel execution (results keep the input order)
    const results = await shell.parallel(['npm test', 'npm run lint', 'npm run build'], {
      concurrency: 2,
      failFast: true // reject on the first failing command
    });

    // Locate an executable (searched in-process, never via a shell)
    const git = await shell.which('git'); // '/usr/bin/git' or null
    // README:end
    expect(logs).toEqual([
      ['log', 'v22.0.0\n'],
      ['error', 'git exited with 128'],
    ]);
    const [, gitStatus, commit, ...parallel] = proc.calls;
    expect(gitStatus).toMatchObject({ via: 'exec', command: 'git status', cwd: '/path/to/repo' });
    expect(gitStatus.env.GIT_DIR).toBe('/custom/git');
    expect(gitStatus.env.PATH).toBe(process.env.PATH);
    expect(commit).toMatchObject({
      via: 'spawn',
      command: 'git',
      args: ['commit', '-m', userMessage],
      shell: false,
    });
    expect(parallel.map((call) => call.command)).toEqual(['npm test', 'npm run lint', 'npm run build']);
    expect(results.map((r) => r.stdout)).toEqual(['npm test ok\n', 'npm run lint ok\n', 'npm run build ok\n']);
    expect(proc.calls).toHaveLength(6); // which() started no process
    expect(git === null || (typeof git === 'string' && git.endsWith('git'))).toBe(true);
  });

  test('Command Execution: parallel with failFast rejects on the first failing command', async () => {
    proc.script.set('npm test', { code: 1, stderr: 'failed\n' });
    proc.script.set('npm run lint', { stdout: 'ok\n' });
    const shell = createShell({ silent: true });
    await expect(
      shell.parallel(['npm test', 'npm run lint'], { concurrency: 2, failFast: true })
    ).rejects.toThrow();
  });

  test('Text Processing', async () => {
    fixture({
      'app.log': Array.from({ length: 30 }, (_, i) => `line ${i + 1}${i === 4 ? ' error' : ''}`).join('\n') + '\n',
      'worker.log': 'ok\nERROR: worker died\n',
      'names.txt': 'bob\nAlice\ncarol\n',
    });
    const lines = ['ERROR: disk full', 'INFO: ok', 'ERROR: disk full', 'ERROR: cpu hot'];
    const shell = createShell({ silent: true });
    // README:begin
    // On files
    const errors = await shell.grep(/error/i, ['app.log', 'worker.log'], { lineNumber: true });
    const first = await shell.head('app.log', { lines: 20 });   // string
    const last = await shell.tail('app.log', { lines: 20 });    // reads from the end of the file
    const sorted = await shell.sort('names.txt', { ignoreCase: true });
    const counts = await shell.wc('app.log');

    // On arrays of lines
    const processed = await shell.textPipeline()
      .grep('ERROR')
      .sed(/ERROR: /, '')
      .unique()
      .sort()
      .execute(lines);
    // README:end
    expect(errors).toEqual([
      `${join(workDir, 'app.log')}:5:line 5 error`,
      `${join(workDir, 'worker.log')}:2:ERROR: worker died`,
    ]);
    expect(first).toBe(Array.from({ length: 20 }, (_, i) => `line ${i + 1}${i === 4 ? ' error' : ''}`).join('\n'));
    expect(last).toBe(Array.from({ length: 20 }, (_, i) => `line ${i + 11}`).join('\n'));
    expect(sorted).toBe('Alice\nbob\ncarol');
    expect(counts).toEqual([expect.objectContaining({ lines: 30 })]);
    expect(processed).toEqual(['cpu hot', 'disk full']);
  });

  test('Pipeline Operations', async () => {
    fixture({
      'src/small.js': 'x'.repeat(10),
      'src/medium.js': 'x'.repeat(1000),
      'src/lib/large.js': 'x'.repeat(60000),
      'src/lib/ok.js': 'x'.repeat(200),
      'report.csv': 'a,b\n1,2\n',
    });
    const urls = ['https://a.example', 'https://down.example'];
    const fetchStatus = async (url) => {
      if (url.includes('down')) throw new Error('ECONNREFUSED');
      return 200;
    };
    const shell = createShell({ silent: true });
    // README:begin
    // File pipeline
    const copied = await shell.filePipeline()
      .glob('src/**/*.js')
      .filterByType('file')
      .filterBySize(100, 50000)       // or { min: 100, max: 50000 }
      .copyTo('processed/')
      .execute();

    // Explicit input instead of glob()
    await shell.filePipeline().compress('gzip').execute(['report.csv']); // writes report.csv.gz

    // Generic pipeline: with failFast: false failing items are dropped and reported
    const pipeline = shell.pipeline({ failFast: false })
      .map(async (url) => fetchStatus(url));
    pipeline.on('itemError', ({ input, error }) => console.warn(input, error.message));
    await pipeline.execute(urls);
    expect(await pipeline.execute(urls)).toEqual([200]); // (test)
    // README:end
    expect(tree('processed')).toEqual(['medium.js', 'ok.js']);
    expect(copied).toHaveLength(2);
    expect(gunzipSync(readFileSync(join(workDir, 'report.csv.gz'))).toString()).toBe('a,b\n1,2\n');
    expect(logs).toEqual([
      ['warn', 'https://down.example', 'ECONNREFUSED'],
      ['warn', 'https://down.example', 'ECONNREFUSED'],
    ]);
  });

  test('Transaction System (risky-command fails: everything is rolled back)', async () => {
    fixture({ 'important.txt': 'keep me' });
    proc.script.set('risky-command', { code: 2, stderr: 'boom\n' });
    const shell = createShell({ silent: true });
    // README:begin
    try {
      const result = await shell.transaction(async (tx) => {
        await tx.mkdir('temp-work');
        await tx.copy('important.txt', 'temp-work/backup.txt');
        await tx.writeFile('temp-work/log.txt', 'Processing...');

        // If this fails, the three steps above are undone
        await tx.exec('risky-command');

        return { success: true, processed: 42 };
      }, { backupDir: '.backups' });

      console.log('Transaction completed:', result);
    } catch (error) {
      console.log('Transaction failed and rolled back:', error.message);
    }
    // README:end
    expect(logs).toEqual([
      ['log', 'Transaction failed and rolled back:', 'Command failed with exit code 2: risky-command'],
    ]);
    expect(existsSync(join(workDir, 'temp-work'))).toBe(false);
    expect(read('important.txt')).toBe('keep me');
  });

  test('Transaction System (risky-command succeeds)', async () => {
    fixture({ 'important.txt': 'keep me' });
    proc.script.set('risky-command', { stdout: 'done\n' });
    const shell = createShell({ silent: true });
    const result = await shell.transaction(
      async (tx) => {
        await tx.mkdir('temp-work');
        await tx.copy('important.txt', 'temp-work/backup.txt');
        await tx.writeFile('temp-work/log.txt', 'Processing...');
        await tx.exec('risky-command');
        return { success: true, processed: 42 };
      },
      { backupDir: '.backups' }
    );
    expect(result).toEqual({ success: true, processed: 42 });
    expect(read('temp-work/backup.txt')).toBe('keep me');
    expect(read('temp-work/log.txt')).toBe('Processing...');
  });

  test('Plugin System', async () => {
    const shell = createShell({ silent: true });
    // README:begin
    const customPlugin = {
      name: 'my-plugin',
      version: '1.0.0',
      commands: {
        'my.hello': async (name) => `Hello, ${name}!`
      },
      filters: {
        'my.long': (text) => text.length > 10
      },
      transformers: {
        'my.prefix': (prefix) => (text) => `${prefix}: ${text}`
      }
    };

    shell.use(customPlugin);

    const greeting = await shell.my.hello('World');
    const isLong = shell.applyFilter('my.long', 'hello world');
    const prefix = shell.getTransformer('my.prefix', 'LOG');
    // README:end
    expect(greeting).toBe('Hello, World!');
    expect(isLong).toBe(true);
    expect(prefix('started')).toBe('LOG: started');
    expect(() => shell.use({ name: 'bad', version: '1', commands: { 'copy.x': () => 1 } })).toThrow();
    expect(typeof api.GitPlugin).toBe('function');
  });

  test('Watch System (the README path does not exist: no events, close() resolves)', async () => {
    const shell = createShell({ silent: true });
    // README:begin
    const watcher = shell.watch('/path/to/directory', {
      recursive: true,
      ignored: ['node_modules', '.git'] // string, array of globs, RegExp or function
    });

    watcher.on('add', (path) => console.log(`Added: ${path}`));
    watcher.on('change', (path) => console.log(`Changed: ${path}`));
    watcher.on('unlink', (path) => console.log(`Removed: ${path}`));

    // Stop watching
    await watcher.close();
    // README:end
    expect(logs).toEqual([]);
    // add / change / unlink events on real directories: tests/watch.test.js
  });

  test('Build Script Automation', async () => {
    fixture({
      'src/index.ts': 'export {};',
      'src/config.json': '{}',
      'src/styles/app.css': 'body {}',
      'src/views/home/index.html': '<p></p>',
      'dist/stale.js': 'old',
    });
    // tsc compiles src/index.ts into dist/
    proc.script.set('tsc', (cwd) => {
      writeFileSync(join(cwd, 'dist/index.js'), 'export {};');
    });
    proc.script.set('terser dist/index.js -o dist/index.js -m', { stdout: '' });
    // README:begin
    const shell = createShell({ fatal: true });

    async function buildProject() {
      // Clean previous build
      await shell.remove('dist', { recursive: true, force: true });
      await shell.mkdir('dist');

      await shell.transaction(async (tx) => {
        // Compile TypeScript (throws -> rollback if tsc fails)
        await tx.exec('tsc');

        // Copy assets (tx.copy does not create directories, like cp)
        const assets = await shell.glob('src/**/*.{json,css,html}');
        for (const asset of assets) {
          const target = asset.replace(/^src\//, 'dist/');
          await tx.mkdir(dirname(target), { recursive: true });
          await tx.copy(asset, target);
        }

        // Minify JavaScript (arguments are passed without a shell)
        for (const file of await shell.glob('dist/**/*.js')) {
          await tx.spawn('terser', [file, '-o', file, '-m']);
        }
      });
    }
    // README:end
    await buildProject();
    expect(tree('dist')).toEqual([
      'config.json',
      'index.js',
      'styles',
      'styles/app.css',
      'views',
      'views/home',
      'views/home/index.html',
    ]);
    expect(proc.calls.map((c) => [c.via, c.command, ...(c.args ?? [])])).toEqual([
      ['exec', 'tsc'],
      ['spawn', 'terser', 'dist/index.js', '-o', 'dist/index.js', '-m'],
    ]);
  });

  test('Build Script Automation: a failing step rolls the copied assets back', async () => {
    fixture({ 'src/styles/app.css': 'body {}' });
    proc.script.set('tsc', { code: 2, stderr: 'error TS1005\n' });
    const shell = createShell({ fatal: true, silent: true });
    await shell.mkdir('dist');
    await expect(
      shell.transaction(async (tx) => {
        await tx.mkdir(dirname('dist/styles/app.css'), { recursive: true });
        await tx.copy('src/styles/app.css', 'dist/styles/app.css');
        await tx.exec('tsc');
      })
    ).rejects.toThrow('Command failed with exit code 2: tsc');
    expect(tree('dist')).toEqual([]); // dist/ existed before: kept, its new contents removed
  });

  test('Log Analysis Tool', async () => {
    fixture({
      'logs/app.log': '2024-05-01 10:00 ERROR db down\n2024-05-01 10:01 INFO ok\n',
      'logs/2024/worker.log': 'ERROR no date\n2024-05-02 ERROR queue full\n',
    });
    // README:begin
    async function analyzeLogs() {
      const shell = createShell();
      const byDate = {};

      for (const file of await shell.glob('logs/**/*.log')) {
        for (const line of await shell.grep('ERROR', file)) {
          const date = line.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? 'unknown';
          (byDate[date] ??= []).push({ file, line });
        }
      }

      await shell.writeFile('error-report.json', JSON.stringify(byDate, null, 2));
    }
    // README:end
    await analyzeLogs();
    expect(JSON.parse(read('error-report.json'))).toEqual({
      '2024-05-01': [{ file: 'logs/app.log', line: '2024-05-01 10:00 ERROR db down' }],
      unknown: [{ file: 'logs/2024/worker.log', line: 'ERROR no date' }],
      '2024-05-02': [{ file: 'logs/2024/worker.log', line: '2024-05-02 ERROR queue full' }],
    });
  });

  test('Deployment Script (migrate fails: the error is reported)', async () => {
    for (const command of ['npm run build', 'npm test', 'rsync -avz dist/ server:/var/www/app/']) {
      proc.script.set(command, { stdout: `${command}\n` });
    }
    proc.script.set('npm run migrate', { code: 1, stderr: 'migration 42 failed\n' });
    // README:begin
    async function deploy() {
      const shell = createShell({ fatal: true });

      try {
        await shell.transaction(async (tx) => {
          await tx.exec('npm run build');
          await tx.exec('npm test');
          await tx.exec('rsync -avz dist/ server:/var/www/app/');
          await tx.exec('npm run migrate');
        });
      } catch (error) {
        // File operations done through tx.* were rolled back; commands that already
        // ran (rsync, migrate) cannot be undone automatically.
        console.error('❌ Deployment failed:', error.message);
      }
    }
    // README:end
    await deploy();
    expect(proc.calls.map((c) => c.command)).toEqual([
      'npm run build',
      'npm test',
      'rsync -avz dist/ server:/var/www/app/',
      'npm run migrate',
    ]);
    expect(logs).toEqual([
      ['error', '❌ Deployment failed:', 'Command failed with exit code 1: npm run migrate'],
    ]);
  });
});

function readmeBlocks() {
  const readme = readFileSync(readmePath, 'utf8');
  return [...readme.matchAll(/```(ts|typescript|js|javascript)\n([\s\S]*?)```/g)].map((m) => ({
    lang: m[1],
    code: m[2],
  }));
}

describe('README Installation and Configuration Options', () => {
  test('Installation shows both entry points (CommonJS is run by tests/package/smoke.cjs)', () => {
    const install = readmeBlocks()[0]?.code;
    expect(install).toBe(
      "import { createShell } from '@oxog/shell-core';      // ESM\n" +
        "const { createShell } = require('@oxog/shell-core');  // CommonJS\n"
    );
    const smoke = readFileSync(resolve(projectDir, 'tests/package/smoke.cjs'), 'utf8');
    expect(smoke).toMatch(/const \{ createShell, [^}]*\} = require\('@oxog\/shell-core'\);/);
    expect(typeof api.createShell).toBe('function');
  });

  test('every ShellConfig field the README lists exists with the same type', () => {
    const fields = (source) =>
      Object.fromEntries(
        [...source.matchAll(/^ {2}(\w+)\?: ([^;]+);/gm)].map((m) => [m[1], m[2]])
      );
    const listing = readmeBlocks().find((b) => b.code.startsWith('interface ShellConfig'));
    const types = readFileSync(resolve(projectDir, 'src/types.ts'), 'utf8');
    const real = fields(types.slice(types.indexOf('export interface ShellConfig {')).split('\n}')[0]);
    const documented = fields(listing?.code ?? '');
    expect(Object.keys(documented)).toEqual([
      'silent',
      'fatal',
      'verbose',
      'maxBuffer',
      'timeout',
      'retries',
      'cwd',
      'env',
      'parallel',
    ]);
    for (const [name, type] of Object.entries(documented)) expect(real[name], name).toBe(type);
  });
});

describe('README examples type-check (TypeScript, strict)', () => {
  test('every block compiles against the package source', () => {
    // Names the examples assume, as the tests above define them
    const ambient = `
      import type { Shell } from '@oxog/shell-core';
      declare global {
        const shell: Shell;
        const lines: string[];
        const urls: string[];
        const userMessage: string;
        function fetchStatus(url: string): Promise<number>;
      }
      export {};
    `;
    const blocks = readmeBlocks();
    const sources = new Map([[resolve(workDir, 'ambient.d.ts'), ambient]]);
    const offsets = new Map(); // lines added in front of a README block
    blocks.forEach((block, i) => {
      if (i === 0) return; // Installation: two alternative import forms, checked above
      let code = block.code;
      let offset = 0;
      // The Advanced Examples define functions that use createShell without importing it
      if (code.includes('createShell(') && !code.includes('import { createShell }')) {
        code = `import { createShell } from '@oxog/shell-core';\n${code}`;
        offset = 1;
      }
      offsets.set(resolve(workDir, `block${i}.ts`), offset);
      sources.set(resolve(workDir, `block${i}.ts`), `${code}\nexport {};\n`);
    });
    const options = {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowImportingTsExtensions: true,
      types: ['node'],
      typeRoots: [resolve(projectDir, 'node_modules/@types')],
      baseUrl: projectDir,
      paths: { '@oxog/shell-core': ['src/index.ts'] },
    };
    const host = ts.createCompilerHost(options);
    const getSourceFile = host.getSourceFile.bind(host);
    host.getSourceFile = (fileName, languageVersion) =>
      sources.has(fileName)
        ? ts.createSourceFile(fileName, sources.get(fileName), languageVersion)
        : getSourceFile(fileName, languageVersion);
    const fileExists = host.fileExists.bind(host);
    host.fileExists = (fileName) => sources.has(fileName) || fileExists(fileName);
    const program = ts.createProgram([...sources.keys()], options, host);
    const problems = ts
      .getPreEmitDiagnostics(program)
      .filter((d) => d.file && sources.has(d.file.fileName))
      .map((d) => {
        const { line } = d.file.getLineAndCharacterOfPosition(d.start ?? 0);
        const name = d.file.fileName.slice(workDir.length + 1);
        const readmeLine = line + 1 - (offsets.get(d.file.fileName) ?? 0);
        return `${name}:${readmeLine} TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
      })
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    // The examples are JavaScript. These are the places where they are not strict TypeScript
    // (blockN = the Nth code block of README.md, from 0; line within the block); anything else
    // (a wrong name, argument or option) fails the test.
    expect(problems).toEqual([
      // Pipeline Operations: `pipeline().map(fn)` returns Pipeline<U>, whose execute() then
      // expects the *mapped* type as its input (Pipeline has a single type parameter), so
      // `execute(urls)` does not compile after `.map(async (url) => fetchStatus(url))`.
      "block6.ts:16 TS2345 Argument of type 'string[]' is not assignable to parameter of type 'number | number[]'.   Type 'string[]' is not assignable to type 'number[]'.     Type 'string' is not assignable to type 'number'.",
      // catch (error) { error.message }: `error` is `unknown` in strict TypeScript
      "block7.ts:15 TS18046 'error' is of type 'unknown'.",
      // Plugin System: untyped plugin functions; plugin commands are added at runtime
      "block8.ts:5 TS7006 Parameter 'name' implicitly has an 'any' type.",
      "block8.ts:8 TS7006 Parameter 'text' implicitly has an 'any' type.",
      "block8.ts:11 TS7006 Parameter 'prefix' implicitly has an 'any' type.",
      "block8.ts:11 TS7006 Parameter 'text' implicitly has an 'any' type.",
      "block8.ts:17 TS2339 Property 'my' does not exist on type 'Shell'.",
      // Log Analysis Tool: `const byDate = {}` indexed by a string
      "block11.ts:8 TS7053 Element implicitly has an 'any' type because expression of type 'string' can't be used to index type '{}'.   No index signature with a parameter of type 'string' was found on type '{}'.",
      // catch (error) { error.message }
      "block12.ts:14 TS18046 'error' is of type 'unknown'.",
    ]);
  }, 60_000);
});

describe('README drift guard', () => {
  test('every README example is reproduced verbatim in this file', () => {
    const source = readFileSync(thisFile, 'utf8');
    const normalize = (code) => code.replace(/\s+/g, ' ').trim();
    // lines marked "(test)" are setup inside an example, not part of it
    const reproduced = [...source.matchAll(/\/\/ README:begin\n([\s\S]*?)\/\/ README:end/g)].map(
      (m) => normalize(m[1].replace(/^.*\/\/ \(test\).*\n/gm, ''))
    );
    const blocks = readmeBlocks();
    let checked = 0;
    for (const { code: block } of blocks) {
      if (block.startsWith("import { createShell } from '@oxog/shell-core';      // ESM")) continue;
      if (block.startsWith('interface ShellConfig')) continue; // API listing, checked above
      const code = normalize(block.replace(/^import .*\n/gm, ''));
      expect(reproduced, code.slice(0, 60)).toContain(code);
      checked++;
    }
    expect(blocks).toHaveLength(14);
    expect(checked).toBe(12);
    expect(reproduced).toHaveLength(12);
  });
});
