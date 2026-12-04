import { EventEmitter } from 'events';
import type {
  ShellConfig,
  ShellCore,
  IShellPlugin,
  CopyOptions,
  MoveOptions,
  RemoveOptions,
  MkdirOptions,
  TouchOptions,
  ExecOptions,
  SpawnOptions,
  CommandResult,
  GrepOptions,
  WatchOptions,
  FileWatcher,
  TransactionOptions,
  RetryOptions,
  FileInfo,
} from './types.js';
import { FileSystemOperations } from './fs.js';
import { ProcessOperations } from './process.js';
import {
  TextOperations,
  type SedOptions,
  type HeadTailOptions,
  type SortOptions,
  type UniqOptions,
} from './text.js';
import { PluginManager } from './plugins.js';
import { Pipeline, FilePipeline, TextPipeline, type PipelineOptions } from './pipeline.js';
import { createWatcher } from './watch.js';
import {
  type Transaction,
  createTransactionManager,
  type TransactionManager,
} from './transaction.js';
import { ShellError } from './errors.js';
import {
  globalPathCache,
  getFileInfo,
  resolvePath,
  validatePath,
  withoutUndefined,
} from './utils.js';
import { glob as globFiles, type GlobOptions } from './glob.js';
import { mkdir as fsMkdir, readFile as fsReadFile, writeFile as fsWriteFile } from 'fs/promises';
import { dirname } from 'path';

export class Shell extends EventEmitter implements ShellCore {
  private config: ShellConfig = {
    silent: false,
    fatal: false,
    verbose: false,
    color: true,
    maxBuffer: 10 * 1024 * 1024,
    timeout: 30000,
    retries: 3,
    cwd: process.cwd(),
    env: process.env as Record<string, string>,
    shell: true,
    encoding: 'utf8',
    trash: false,
    cache: true,
    parallel: 4,
  };

  private readonly fs: FileSystemOperations;
  private readonly process: ProcessOperations;
  private readonly text: TextOperations;
  private readonly plugins: PluginManager;
  private readonly transactionManager: TransactionManager;

  constructor(config?: Partial<ShellConfig>) {
    super();

    if (config) {
      this.configure(config);
    }

    this.fs = new FileSystemOperations();
    this.process = new ProcessOperations();
    this.text = new TextOperations();
    this.plugins = new PluginManager(this);
    this.transactionManager = createTransactionManager(this);

    // Set up error handling
    this.on('error', (error) => {
      if (this.config.fatal) {
        throw error;
      }
      if (!this.config.silent) {
        console.error('Shell Error:', error);
      }
    });
  }

  public configure(config: Partial<ShellConfig>): void {
    this.config = { ...this.config, ...config };

    if (config.cwd) {
      process.chdir(config.cwd);
    }

    // `env` is not copied into process.env: it is the environment of the commands
    // this shell runs (see commandEnv), so other shells and in-process code are
    // not affected.

    this.emit('configChanged', this.config);
  }

  /**
   * The environment of a command this shell runs: `process.env`, then the
   * shell's `env` setting, then the command's own `env` option.
   */
  private commandEnv(env?: Record<string, string>): Record<string, string> {
    return { ...process.env, ...this.config.env, ...env } as Record<string, string>;
  }

  /**
   * Retry policy derived from `config.retries` for file-system operations. Only
   * transient errors (EBUSY, EMFILE, ENFILE, ENOSPC, TIMEOUT, ...) are retried;
   * deterministic failures such as ENOENT or EACCES fail immediately.
   */
  private defaultRetry(): RetryOptions | undefined {
    const attempts = this.config.retries ?? 0;
    if (!(attempts > 0)) return undefined;
    return {
      attempts,
      delay: 1000,
      backoff: 2,
      shouldRetry: (error: Error) => error instanceof ShellError && error.recoverable,
    };
  }

  /**
   * Emit 'operationComplete' for an operation that has already succeeded. A
   * throwing listener must not turn it into a failure (an 'error' event, a
   * rejection, a transaction rollback), so its error is printed instead.
   */
  private emitComplete(payload: Record<string, unknown>): void {
    try {
      this.emit('operationComplete', payload);
    } catch (error) {
      console.error('[@oxog/shell-core] operationComplete listener failed:', error);
    }
  }

  public getConfig(): Readonly<ShellConfig> {
    return { ...this.config };
  }

  // Plugin management
  public use(plugin: IShellPlugin): void {
    const namespaced = Object.entries(plugin.commands ?? {})
      .map(([fullName, handler]) => ({ fullName, handler, parts: fullName.split('.') }))
      .filter((entry) => entry.parts.length === 2);

    // Validate every namespace before the plugin is installed, so a rejected
    // plugin leaves no partial state behind.
    for (const { fullName, parts } of namespaced) {
      this.pluginNamespace(parts[0]!, parts[1]!, fullName, false);
    }

    this.plugins.use(plugin);

    // Attach plugin commands to shell with namespace support
    for (const { fullName, handler, parts } of namespaced) {
      const target = this.pluginNamespace(parts[0]!, parts[1]!, fullName, true);
      target[parts[1]!] = handler.bind(plugin);
    }

    this.emit('pluginInstalled', plugin.name);
  }

  /**
   * Returns (creating if needed) the plain object that holds a plugin namespace's
   * commands. Names that would reach the prototype chain or overwrite built-in
   * Shell members (`__proto__`, `constructor`, `copy`, ...) are rejected.
   */
  private pluginNamespace(
    namespace: string,
    method: string,
    fullName: string,
    create: boolean
  ): Record<string, unknown> {
    const forbidden = ['__proto__', 'constructor', 'prototype'];
    const self = this as unknown as Record<string, unknown>;
    const existing = Object.prototype.hasOwnProperty.call(self, namespace)
      ? self[namespace]
      : undefined;

    if (
      !namespace ||
      !method ||
      forbidden.includes(namespace) ||
      forbidden.includes(method) ||
      (existing === undefined && namespace in self) ||
      (existing !== undefined && (typeof existing !== 'object' || existing === null))
    ) {
      throw new ShellError(
        `Plugin command '${fullName}' uses a reserved namespace '${namespace}'`,
        'PLUGIN_ERROR',
        'use'
      );
    }

    if (existing === undefined) {
      if (!create) return {};
      const created = Object.create(null) as Record<string, unknown>;
      self[namespace] = created;
      return created;
    }
    return existing as Record<string, unknown>;
  }

  public unuse(pluginName: string): void {
    // Get plugin before uninstalling to clean up commands
    const plugin = this.plugins.getPlugin(pluginName);
    if (plugin?.commands) {
      // Remove plugin commands from shell namespaces
      for (const [fullName] of Object.entries(plugin.commands)) {
        const parts = fullName.split('.');
        if (parts.length === 2) {
          const [namespace, method] = parts as [string, string];
          const self = this as unknown as Record<string, Record<string, unknown> | undefined>;
          const commands = self[namespace];
          if (commands?.[method]) {
            delete commands[method];
            // Remove namespace if empty
            if (Object.keys(commands).length === 0) {
              delete self[namespace];
            }
          }
        }
      }
    }

    this.plugins.unuse(pluginName);
    this.emit('pluginUninstalled', pluginName);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- public API: the 1.x signature
  public applyFilter(filterName: string, input: any): any {
    return this.plugins.applyFilter(filterName, input);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- public API: transformer arguments and results are untyped
  public getTransformer(transformerName: string, ...args: any[]): (input: any) => any {
    return this.plugins.getTransformer(transformerName, ...(args as unknown[]));
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- public API: the 1.x return type
  public getPluginInfo(pluginName: string): any {
    return this.plugins.getPluginInfo(pluginName);
  }

  // File system operations
  public async copy(source: string, dest: string, options?: CopyOptions): Promise<void> {
    const mergedOptions = {
      ...options,
      retry: options?.retry ?? this.defaultRetry(),
    };

    try {
      await this.fs.copy(source, dest, mergedOptions);
      this.emitComplete({ operation: 'copy', source, dest });
    } catch (error) {
      this.emit('error', error);
      if (this.config.fatal) throw error;
      // Always throw for internal usage (like transactions)
      if ((options as { __internal?: boolean } | undefined)?.__internal) throw error;
    }
  }

  public async move(source: string, dest: string, options?: MoveOptions): Promise<void> {
    const mergedOptions = {
      ...options,
      retry: options?.retry ?? this.defaultRetry(),
    };

    try {
      await this.fs.move(source, dest, mergedOptions);
      this.emitComplete({ operation: 'move', source, dest });
    } catch (error) {
      this.emit('error', error);
      if (this.config.fatal) throw error;
      if ((options as { __internal?: boolean } | undefined)?.__internal) throw error;
    }
  }

  public async remove(path: string, options?: RemoveOptions): Promise<void> {
    const mergedOptions = {
      trash: this.config.trash,
      ...options,
      retry: options?.retry ?? this.defaultRetry(),
    };

    try {
      await this.fs.remove(path, mergedOptions);
      this.emitComplete({ operation: 'remove', path });
    } catch (error) {
      this.emit('error', error);
      if (this.config.fatal) throw error;
      if ((options as { __internal?: boolean } | undefined)?.__internal) throw error;
    }
  }

  public async mkdir(path: string, options?: MkdirOptions): Promise<void> {
    const mergedOptions = {
      recursive: true,
      ...options,
      retry: options?.retry ?? this.defaultRetry(),
    };

    try {
      await this.fs.mkdir(path, mergedOptions);
      this.emitComplete({ operation: 'mkdir', path });
    } catch (error) {
      this.emit('error', error);
      if (this.config.fatal) throw error;
      if ((options as { __internal?: boolean } | undefined)?.__internal) throw error;
    }
  }

  public async touch(path: string, options?: TouchOptions): Promise<void> {
    const mergedOptions = {
      ...options,
      retry: options?.retry ?? this.defaultRetry(),
    };

    try {
      await this.fs.touch(path, mergedOptions);
      this.emitComplete({ operation: 'touch', path });
    } catch (error) {
      this.emit('error', error);
      if (this.config.fatal) throw error;
    }
  }

  /** Read a file (utf8 by default). Errors are reported like the other file operations. */
  public async readFile(path: string, encoding: BufferEncoding = 'utf8'): Promise<string> {
    const resolved = resolvePath(path);
    validatePath(resolved, 'readFile');
    try {
      return await fsReadFile(resolved, { encoding });
    } catch (error) {
      const shellError = ShellError.fromNodeError(
        error as NodeJS.ErrnoException,
        'readFile',
        resolved
      );
      this.emit('error', shellError);
      throw shellError;
    }
  }

  /** Write a file, creating missing parent directories. */
  public async writeFile(
    path: string,
    content: string | Uint8Array,
    encoding: BufferEncoding = 'utf8'
  ): Promise<void> {
    const resolved = resolvePath(path);
    validatePath(resolved, 'writeFile');
    try {
      await fsMkdir(dirname(resolved), { recursive: true });
      await fsWriteFile(resolved, content, typeof content === 'string' ? { encoding } : undefined);
      this.emitComplete({ operation: 'writeFile', path: resolved });
    } catch (error) {
      const shellError = ShellError.fromNodeError(
        error as NodeJS.ErrnoException,
        'writeFile',
        resolved
      );
      this.emit('error', shellError);
      throw shellError;
    }
  }

  /** File information (size, type, mode, timestamps). Symlinks are followed unless `followSymlinks` is false. */
  public async stat(path: string, options: { followSymlinks?: boolean } = {}): Promise<FileInfo> {
    return await getFileInfo(path, options.followSymlinks ?? true);
  }

  /**
   * Find files matching glob pattern(s) (`*`, `?`, `**`, `{a,b}`), relative to
   * `config.cwd` unless `options.cwd` is given. See {@link GlobOptions}.
   */
  public async glob(
    patterns: string | readonly string[],
    options: GlobOptions = {}
  ): Promise<string[]> {
    return await globFiles(patterns, { cwd: this.config.cwd, ...options });
  }

  // Process operations
  public async exec(command: string, options?: ExecOptions): Promise<CommandResult> {
    const mergedOptions = {
      cwd: this.config.cwd,
      timeout: this.config.timeout,
      maxBuffer: this.config.maxBuffer,
      encoding: this.config.encoding,
      shell: this.config.shell,
      silent: this.config.silent,
      ...withoutUndefined(options),
      env: this.commandEnv(options?.env),
      // Commands are not idempotent: they are only re-run when the caller asks for it
      // explicitly. A non-zero exit is returned as `{ success: false, code }`.
      retry: options?.retry,
    };

    try {
      const result = await this.process.exec(command, mergedOptions);
      this.emitComplete({ operation: 'exec', command, result });
      return result;
    } catch (error) {
      this.emit('error', error);
      if (this.config.fatal) throw error;
      throw error;
    }
  }

  public async spawn(
    command: string,
    args?: readonly string[],
    options?: SpawnOptions
  ): Promise<CommandResult> {
    const mergedOptions = {
      cwd: this.config.cwd,
      timeout: this.config.timeout,
      maxBuffer: this.config.maxBuffer,
      encoding: this.config.encoding,
      shell: false, // spawn defaults to false unless explicitly set
      silent: this.config.silent,
      ...withoutUndefined(options),
      env: this.commandEnv(options?.env),
      retry: options?.retry,
    };

    try {
      const result = await this.process.spawn(command, args, mergedOptions);
      this.emitComplete({ operation: 'spawn', command, args, result });
      return result;
    } catch (error) {
      this.emit('error', error);
      if (this.config.fatal) throw error;
      throw error;
    }
  }

  public async which(command: string): Promise<string | null> {
    try {
      const result = await this.process.which(command, this.commandEnv());
      this.emitComplete({ operation: 'which', command, result });
      return result;
    } catch (error) {
      this.emit('error', error);
      if (this.config.fatal) throw error;
      return null;
    }
  }

  public async parallel(
    commands:
      | readonly string[]
      | readonly { command: string; args?: readonly string[]; options?: SpawnOptions }[],
    options?: { concurrency?: number; failFast?: boolean }
  ): Promise<CommandResult[]> {
    // A command's own env is merged over the shell's, as in exec() and spawn().
    const scoped = commands.map((cmd) =>
      typeof cmd !== 'string' && cmd.options?.env
        ? { ...cmd, options: { ...cmd.options, env: this.commandEnv(cmd.options.env) } }
        : cmd
    ) as typeof commands;
    const mergedOptions = {
      concurrency: this.config.parallel,
      ...withoutUndefined(options),
      execOptions: {
        cwd: this.config.cwd,
        env: this.commandEnv(),
        timeout: this.config.timeout,
        maxBuffer: this.config.maxBuffer,
        encoding: this.config.encoding,
        shell: this.config.shell,
        silent: this.config.silent,
      },
    };

    try {
      const results = await this.process.parallel(scoped, mergedOptions);
      this.emitComplete({ operation: 'parallel', commands, results });
      return results;
    } catch (error) {
      this.emit('error', error);
      if (this.config.fatal) throw error;
      throw error;
    }
  }

  // Text processing operations
  public async grep(
    pattern: string | RegExp,
    files: string | readonly string[],
    options?: GrepOptions
  ): Promise<string[]> {
    try {
      const results = await this.text.grep(pattern, files, options);
      this.emitComplete({ operation: 'grep', pattern, files, results });
      return results;
    } catch (error) {
      this.emit('error', error);
      if (this.config.fatal) throw error;
      throw error;
    }
  }

  /**
   * Replaces `pattern` in the whole content of each file (not line by line like GNU sed):
   * without `{ global: true }` a string pattern replaces only the first match in the file.
   * A `RegExp` pattern is used with its own flags. See `TextOperations.sed`.
   */
  public async sed(
    pattern: string | RegExp,
    replacement: string,
    files: string | readonly string[],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- public API: the 1.x signature (SedOptions)
    options?: any
  ): Promise<string> {
    try {
      const results = await this.text.sed(
        pattern,
        replacement,
        files,
        options as SedOptions | undefined
      );
      this.emitComplete({ operation: 'sed', pattern, replacement, files, results });
      return results.join('\n');
    } catch (error) {
      this.emit('error', error);
      if (this.config.fatal) throw error;
      throw error;
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- public API: the 1.x signature (HeadTailOptions)
  public async head(file: string, options?: any): Promise<string> {
    try {
      const results = await this.text.head(file, options as HeadTailOptions | undefined);
      this.emitComplete({ operation: 'head', file, results });
      return results.join('\n');
    } catch (error) {
      this.emit('error', error);
      if (this.config.fatal) throw error;
      throw error;
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- public API: the 1.x signature (HeadTailOptions)
  public async tail(file: string, options?: any): Promise<string> {
    try {
      const results = await this.text.tail(file, options as HeadTailOptions | undefined);
      this.emitComplete({ operation: 'tail', file, results });
      return results.join('\n');
    } catch (error) {
      this.emit('error', error);
      if (this.config.fatal) throw error;
      throw error;
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- public API: the 1.x signature (SortOptions)
  public async sort(input: string[] | string, options?: any): Promise<string> {
    try {
      const results = await this.text.sort(input, options as SortOptions | undefined);
      this.emitComplete({ operation: 'sort', input, results });
      return results.join('\n');
    } catch (error) {
      this.emit('error', error);
      if (this.config.fatal) throw error;
      throw error;
    }
  }

  /**
   * Removes every repeated line, not only adjacent ones like GNU uniq (`a, b, a` gives
   * `a, b`). See `TextOperations.uniq`.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- public API: the 1.x signature (UniqOptions)
  public async uniq(input: string[] | string, options?: any): Promise<string> {
    try {
      const results = await this.text.uniq(input, options as UniqOptions | undefined);
      this.emitComplete({ operation: 'uniq', input, results });
      return results.join('\n');
    } catch (error) {
      this.emit('error', error);
      if (this.config.fatal) throw error;
      throw error;
    }
  }

  public async wc(
    files: string | readonly string[]
  ): Promise<{ lines: number; words: number; chars: number; bytes: number; file: string }[]> {
    try {
      const results = await this.text.wc(files);
      this.emitComplete({ operation: 'wc', files, results });
      return results;
    } catch (error) {
      this.emit('error', error);
      if (this.config.fatal) throw error;
      throw error;
    }
  }

  // Pipeline operations
  public pipeline(options?: PipelineOptions): Pipeline<string, string> {
    return new Pipeline(this, {
      parallel: this.config.parallel,
      verbose: this.config.verbose,
      ...options,
    });
  }

  public filePipeline(options?: PipelineOptions): FilePipeline {
    return new FilePipeline(this, {
      parallel: this.config.parallel,
      verbose: this.config.verbose,
      ...options,
    });
  }

  public textPipeline(options?: PipelineOptions): TextPipeline {
    return new TextPipeline(this, {
      parallel: this.config.parallel,
      verbose: this.config.verbose,
      ...options,
    });
  }

  // Fluent API support
  public find(pattern: string): FilePipeline {
    return this.filePipeline().find(pattern);
  }

  // Utility methods
  public clearCache(): void {
    globalPathCache.clear();
    this.emit('cacheCleared');
  }

  public getStats(): {
    cacheSize: number;
    plugins: readonly string[];
    config: Readonly<ShellConfig>;
  } {
    return {
      cacheSize: globalPathCache.size(),
      plugins: this.plugins.listPlugins().map((p) => p.name),
      config: this.getConfig(),
    };
  }

  // Event-based operations
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- same listener type as EventEmitter.on
  public override on(event: string | symbol, listener: (...args: any[]) => void): this {
    return super.on(event, listener);
  }

  // File watching capabilities
  public watch(paths: string | readonly string[], options?: WatchOptions): FileWatcher {
    const watchOptions: WatchOptions = {
      cwd: this.config.cwd,
      ...options,
    };

    const watcher = createWatcher(paths, watchOptions, this.config);

    // Forward watcher events to shell events
    watcher.on('change', (path, stats?: unknown) => {
      this.emit('fileChanged', { path, stats, timestamp: new Date() });
    });

    watcher.on('add', (path, stats?: unknown) => {
      this.emit('fileAdded', { path, stats, timestamp: new Date() });
    });

    watcher.on('unlink', (path) => {
      this.emit('fileRemoved', { path, timestamp: new Date() });
    });

    watcher.on('addDir', (path, stats?: unknown) => {
      this.emit('directoryAdded', { path, stats, timestamp: new Date() });
    });

    watcher.on('unlinkDir', (path) => {
      this.emit('directoryRemoved', { path, timestamp: new Date() });
    });

    watcher.on('error', (error: unknown) => {
      this.emit('watchError', error);
      if (this.config.fatal) throw error;
    });

    watcher.on('ready', () => {
      this.emit('watchReady', { paths, options: watchOptions });
    });

    return watcher;
  }

  // Transaction support with rollback capabilities
  public async transaction<T>(
    fn: (tx: Transaction) => Promise<T>,
    options?: TransactionOptions
  ): Promise<T> {
    const tx = this.transactionManager.begin(options);

    try {
      const result = await fn(tx);

      // Commit unless the callback already committed or rolled back itself.
      // (Previously `autoCommit: true` skipped the commit entirely, leaving the
      // transaction open and its backups on disk.)
      const state = tx.getState();
      if (state === 'pending' || state === 'running' || state === 'timedout') {
        await tx.commit();
      }

      return result;
    } catch (error) {
      await tx.rollback();
      throw error;
    }
  }
}

// Factory function for creating shell instances
export function createShell(config?: Partial<ShellConfig>): Shell {
  return new Shell(config);
}

// Default instance
export const shell = createShell();
