# @oxog/shell-core

[![npm version](https://badge.fury.io/js/%40oxog%2Fshell-core.svg)](https://badge.fury.io/js/%40oxog%2Fshell-core)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-Ready-blue.svg)](https://www.typescriptlang.org/)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero-success.svg)](https://www.npmjs.com/package/@oxog/shell-core)

**Zero-Dependency Node.js Shell Commands Library** - a modern alternative to ShellJS with TypeScript support, pipelines, transactions with rollback, and file watching.

## 🚀 Features

- **🔥 Zero Dependencies** - No runtime dependencies, pure Node.js
- **🎯 TypeScript First** - Type definitions for both ESM (`import`) and CommonJS (`require`)
- **🛡️ Safe by default** - `which`/`killall` never go through a shell, `remove` refuses `/`, `~` and the working directory, symlinks are never followed out of a tree being removed
- **🔧 Pipeline Operations** - Glob, filter, map, copy/move and gzip files in a chain
- **🔄 Transaction System** - File operations with automatic rollback on failure
- **📊 Progress Tracking** - Progress callbacks for copies, removals and pipelines
- **🎨 Plugin Architecture** - Extensible with custom commands, filters and transformers
- **🌐 Cross-Platform** - Works on Windows, macOS and Linux (CI runs on Linux)

## 📦 Installation

```bash
npm install @oxog/shell-core
```

```javascript
import { createShell } from '@oxog/shell-core';      // ESM
const { createShell } = require('@oxog/shell-core');  // CommonJS
```

A small CLI, `oxog-shell`, is installed as well (`oxog-shell --help`).

## 🎯 Quick Start

```javascript
import { createShell } from '@oxog/shell-core';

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
```

## 📚 Core Concepts

### Shell Instance

```javascript
import { createShell } from '@oxog/shell-core';

const shell = createShell({
  silent: false,          // Echo command output to this process's stdout/stderr
  fatal: false,           // See "Error handling" below
  verbose: false,         // Emit pipeline step events
  maxBuffer: 1024 * 1024, // exec()/spawn() output limit (bytes per stream)
  timeout: 30000,         // Default command timeout (ms)
  retries: 3,             // Retries for transient file-system errors (EBUSY, EMFILE, ...)
  cwd: process.cwd()      // Working directory (note: configure({ cwd }) calls process.chdir)
});
```

#### Error handling

- `copy`, `move`, `remove`, `mkdir` and `touch` follow ShellJS semantics: with `fatal: false`
  (the default) a failure is emitted as an `'error'` event (and printed unless `silent`) and the
  promise **resolves**. Use `fatal: true` to have them reject with a `ShellError`.
- `exec`, `spawn`, `grep`, `readFile`, `writeFile` and the text helpers always reject on errors.
- A command that runs but exits non-zero is **not** an error: `exec`/`spawn` resolve with
  `{ success: false, code }`. A command killed by a signal reports `signal` and code `128 + n`
  (`timedOut: true` when the `timeout` fired). A timeout or an aborted `signal` kills the whole
  process tree (`taskkill /T /F` on Windows); an aborted command rejects with code `ABORT_ERR`.
- Output larger than `maxBuffer` (per stream, in bytes) rejects with code
  `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`, for `spawn` as for `exec`. `spawn` on `ProcessOperations`
  has no limit unless `maxBuffer` is given; the shell's `spawn` uses `config.maxBuffer`.
- `retries` only retries transient errors (`EBUSY`, `EMFILE`, `ENFILE`, `ENOSPC`, `TIMEOUT`).
  Commands are never re-run unless you pass an explicit `retry` option to `exec`/`spawn`.
- Errors thrown by your callbacks never fail or undo the work that triggered them. Those from an
  `'operationComplete'` listener, a transaction's `onRollback` or its rollback-event listeners are
  printed with `console.error` (prefixed `[@oxog/shell-core]`); those from a watcher's listeners or
  its `ignored` predicate go to the watcher's `'error'` listeners (`'watchError'` on a shell), or
  are printed when it has none.

### File System Operations

```javascript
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
```

Safety notes:

- `remove` refuses the filesystem root, the home directory and the current working directory
  (or any of its parents). Symlinks inside a tree are unlinked, never followed, and
  `remove('link/')` removes the link itself.
- `force: true` only ignores paths that do not exist; permission errors are still reported.
- `copy(..., { followSymlinks: true })` copies the targets of symlinked directories and fails
  with `ELOOP` on a symlink cycle. Without it, symlinks are copied as symlinks.
- `preserve: true` keeps timestamps and permission bits for every copied file and directory.

### Command Execution

```javascript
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
```

### Text Processing

```javascript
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
```

### Pipeline Operations

```javascript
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
```

### Transaction System

File operations inside a transaction are rolled back if the callback throws. A command run with
`tx.exec`/`tx.spawn` that exits non-zero throws (so the transaction rolls back), but the command's
own effects cannot be undone.

```javascript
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
```

Rollback never removes a directory that existed before `tx.mkdir`, restores files overwritten by
`tx.copy`/`tx.move`/`tx.writeFile`, and restores whole directory trees removed by `tx.remove`.

### Plugin System

```javascript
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
```

Command namespaces may not shadow built-in members (`copy.x`, `__proto__.x`, ...).
A `GitPlugin` is included (`shell.use(new GitPlugin())`, then `shell.git.status()` etc.).

### Watch System

```javascript
const watcher = shell.watch('/path/to/directory', {
  recursive: true,
  ignored: ['node_modules', '.git'] // string, array of globs, RegExp or function
});

watcher.on('add', (path) => console.log(`Added: ${path}`));
watcher.on('change', (path) => console.log(`Changed: ${path}`));
watcher.on('unlink', (path) => console.log(`Removed: ${path}`));

// Stop watching
await watcher.close();
```

## 🎨 Advanced Examples

### Build Script Automation

```javascript
import { dirname } from 'node:path';
import { createShell } from '@oxog/shell-core';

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
```

### Log Analysis Tool

```javascript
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
```

### Deployment Script

```javascript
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
```

## 📖 API Reference

### Core Methods

#### File Operations
- `copy(src, dest, options?)` - Copy files or directories (`recursive`, `preserve`, `noClobber`, `update`, `followSymlinks`, `onProgress`)
- `move(src, dest, options?)` - Move files or directories (falls back to copy + remove across devices)
- `remove(path, options?)` - Remove files or directories (`recursive`, `force`)
- `mkdir(path, options?)` - Create directories (recursive by default on the Shell)
- `touch(path, options?)` - Create files or update timestamps
- `readFile(path, encoding?)` - Read file content
- `writeFile(path, content, encoding?)` - Write file content (creates parent directories)
- `stat(path, options?)` - File information
- `glob(patterns, options?)` - Find files (`cwd`, `dot`, `ignore`, `absolute`, `onlyFiles`, `followSymlinks`)

#### Command Execution
- `exec(command, options?)` - Run a command line through the shell
- `spawn(command, args?, options?)` - Run a program with an argument array (`input`, `timeout`, `killSignal`, `stdio`, `maxBuffer`, `signal`)
- `parallel(commands, options?)` - Run commands concurrently (`concurrency`, `failFast`)
- `which(command)` - Locate an executable on `PATH`

#### Text Processing
- `grep(pattern, files, options?)`, `sed(pattern, replacement, files, options?)`
- `head(file, options?)`, `tail(file, options?)`, `sort(input, options?)`, `uniq(input, options?)`, `wc(files)`
- `textPipeline()` - chain `grep`, `sed`, `head`, `tail`, `sort`, `unique`, `count`, `join`, `map`, `filter`

`sed()` and `uniq()` work on the whole file, not line by line, so they differ from GNU `sed`
and `uniq`:

- `sed(pattern, replacement, file)` runs one `String#replace` over the whole content. Without
  `{ global: true }` a string pattern replaces only the **first match in the file** (GNU
  `s/foo/X/` replaces the first match on every line); with `global` it replaces every match.
  A string pattern is a regular expression without the `m` flag, so `^` and `$` match only at
  the start and end of the file. A `RegExp` pattern is used as given: its own flags decide,
  and the `global` option is ignored (pass `/foo/g` or `/^foo/gm`).
- `uniq(input)` removes **every** repeated line, not only adjacent ones (GNU `uniq` needs
  `sort` first): `a, b, a, a` gives `a, b`, with `{ count: true }` `3 a, 1 b`. Lines keep the
  order of their first occurrence; `repeated` and `unique` select by the total count.
- The `textPipeline()` `sed` step is line based: a string pattern replaces every match on
  each line.

#### Pipeline Operations
- `pipeline(options?)` - Generic pipeline (`map`, `filter`, `transform`, `parallel`, `progress`)
- `filePipeline(options?)` - `glob`, `find`, `filterBySize`, `filterByType`, `filterByAge`, `rename`, `copyTo`, `moveTo`, `remove`, `compress('gzip')`, `getInfo`
- `transaction(fn, options?)` - Run file operations with rollback
- `watch(paths, options?)` - Watch files and directories

### Configuration Options

```typescript
interface ShellConfig {
  silent?: boolean;      // Suppress command output and error logging
  fatal?: boolean;       // Reject file operations on error (default: false)
  verbose?: boolean;     // Pipeline step events
  maxBuffer?: number;    // exec()/spawn() output limit
  timeout?: number;      // Default command timeout (ms)
  retries?: number;      // Retries for transient file-system errors
  cwd?: string;          // Working directory
  env?: Record<string, string>;
  parallel?: number;     // Default concurrency
}
```

## 🧪 Testing

```bash
npm test               # build + vitest suite
npm run test:coverage  # with vitest coverage thresholds
npm run test:package   # pack, install and smoke-test the published archive (ESM + CJS + types)
npm run check          # lint + typecheck + coverage
```

## 🤝 Contributing

We welcome contributions! Please see our [Contributing Guide](CONTRIBUTING.md) for details.

### Development Setup

```bash
git clone https://github.com/ersinkoc/shell-core.git
cd shell-core
npm install
npm run dev     # tsup --watch
npm test
npm run build
```

## 📄 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

## 👤 Author

**Ersin KOÇ** - *Founder & Maintainer*

- GitHub: [@ersinkoc](https://github.com/ersinkoc)
- Project: [shell-core](https://github.com/ersinkoc/shell-core)
