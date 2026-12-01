import { exec as nodeExec, spawn as nodeSpawn, type ExecOptions as NodeExecOptions, type SpawnOptions as NodeSpawnOptions } from 'child_process';
import { constants as osConstants } from 'os';
import { access, constants as fsConstants, stat } from 'fs/promises';
import { delimiter, extname, isAbsolute, join } from 'path';
import type { ExecOptions, SpawnOptions, CommandResult } from './types.js';
import { ShellError, withRetry } from './errors.js';
import { resolvePath, isWindows } from './utils.js';

/**
 * Shell-style exit status for a process terminated by a signal (128 + signal number).
 */
function signalExitCode(signal: string): number {
  const number = (osConstants.signals as Record<string, number | undefined>)[signal];
  return 128 + (number ?? 0);
}

/** Options accepted by {@link ProcessOperations.parallel}. */
export interface ParallelOptions {
  readonly concurrency?: number;
  readonly failFast?: boolean;
  /** Defaults applied to every command (string commands and `{ command, args }` entries). */
  readonly execOptions?: ExecOptions;
}

export class ProcessOperations {
  public async exec(command: string, options: ExecOptions = {}): Promise<CommandResult> {
    if (!command || typeof command !== 'string') {
      throw new ShellError(
        'Command must be a non-empty string',
        'INVALID_OPERATION',
        'exec'
      );
    }

    if (options.retry) {
      // With retry, use a wrapper that throws on failure
      const operation = async (): Promise<CommandResult> => {
        const startTime = Date.now();
        const result = await this.execImpl(command, options, startTime);
        if (!result.success) {
          throw ShellError.commandFailed(command, result.code, result.stderr);
        }
        return result;
      };
      
      return await withRetry(operation, options.retry, 'exec');
    } else {
      // Without retry, just return the result (success or failure)
      const startTime = Date.now();
      return await this.execImpl(command, options, startTime);
    }
  }

  private execImpl(command: string, options: ExecOptions, startTime: number): Promise<CommandResult> {
    const execOptions = {
      cwd: options.cwd ? resolvePath(options.cwd) : process.cwd(),
      env: { ...process.env, ...options.env },
      timeout: options.timeout ?? 30000,
      maxBuffer: options.maxBuffer ?? 10 * 1024 * 1024, // 10MB
      encoding: options.encoding ?? 'utf8',
      shell: options.shell ?? true,
      signal: options.signal,
      windowsHide: isWindows() ? true : undefined
    };

    return new Promise<CommandResult>((resolve, reject) => {
      const child = nodeExec(command, execOptions as NodeExecOptions, (error, rawStdout, rawStderr) => {
        const duration = Date.now() - startTime;
        const stdout = (rawStdout || '').toString();
        const stderr = (rawStderr || '').toString();

        if (!options.silent) {
          if (stdout) process.stdout.write(stdout);
          if (stderr) process.stderr.write(stderr);
        }

        if (!error) {
          resolve({ stdout, stderr, code: 0, signal: null, success: true, duration });
          return;
        }

        // child_process reports the exit status as a number in `code`, spawn/OS
        // failures as a string (ENOENT, ERR_CHILD_PROCESS_STDIO_MAXBUFFER, ...),
        // and termination by a signal as `code: null` with `signal` set.
        const nodeError = error as unknown as Omit<NodeJS.ErrnoException, 'code'> & { code?: number | string | null; signal?: NodeJS.Signals | null; killed?: boolean };
        const asErrno = error as unknown as NodeJS.ErrnoException;

        if (typeof nodeError.code === 'number') {
          resolve({ stdout, stderr, code: nodeError.code, signal: null, success: false, duration });
          return;
        }

        if (typeof nodeError.code === 'string') {
          if (nodeError.code === 'ENOENT') {
            reject(new ShellError(
              `Command not found: ${command}`,
              'ENOENT',
              'exec',
              undefined,
              undefined,
              undefined,
              { command, stdout, stderr, duration }
            ));
          } else {
            reject(ShellError.fromNodeError(asErrno, 'exec'));
          }
          return;
        }

        if (nodeError.signal) {
          resolve({
            stdout,
            stderr,
            code: signalExitCode(nodeError.signal),
            signal: nodeError.signal,
            success: false,
            duration,
            timedOut: Boolean(nodeError.killed && execOptions.timeout > 0 && duration >= execOptions.timeout)
          });
          return;
        }

        reject(ShellError.fromNodeError(asErrno, 'exec'));
      });

      // Nothing can be written to the child through this API, so close its stdin:
      // commands that read stdin (cat, sort, ...) would otherwise wait forever.
      child.stdin?.end();
    });
  }

  public async spawn(
    command: string, 
    args: readonly string[] = [], 
    options: SpawnOptions = {}
  ): Promise<CommandResult> {
    if (!command || typeof command !== 'string') {
      throw new ShellError(
        'Command must be a non-empty string',
        'INVALID_OPERATION',
        'spawn'
      );
    }

    const startTime = Date.now();
    
    const operation = async (): Promise<CommandResult> => {
      return await this.spawnImpl(command, args, options, startTime);
    };

    if (options.retry) {
      return await withRetry(operation, options.retry, 'spawn');
    } else {
      return await operation();
    }
  }

  private async spawnImpl(
    command: string,
    args: readonly string[],
    options: SpawnOptions,
    startTime: number
  ): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      const spawnOptions = {
        cwd: options.cwd ? resolvePath(options.cwd) : process.cwd(),
        env: { ...process.env, ...options.env },
        stdio: options.stdio ?? 'pipe' as const,
        shell: options.shell ?? false,
        detached: options.detached ?? false,
        windowsHide: options.windowsHide ?? (isWindows() ? true : undefined),
        signal: options.signal
      };

      // BUG-008 FIX: Properly quote arguments when using shell mode
      // NOTE: For security, it's better to avoid shell mode entirely and use spawn directly
      // If shell mode is needed, args should be properly escaped
      let actualCommand = command;
      let actualArgs = [...args];

      if (spawnOptions.shell === true) {
        // When shell is true, construct command string with proper quoting
        // Helper to escape shell arguments
        const escapeArg = (arg: string): string => {
          if (isWindows()) {
            // Windows CMD escaping: wrap in quotes and escape internal quotes
            return `"${arg.replace(/"/g, '""')}"`;
          } else {
            // Unix shell escaping: use single quotes and escape single quotes
            return `'${arg.replace(/'/g, "'\\''")}'`;
          }
        };

        const quotedArgs = args.map(escapeArg).join(' ');
        const fullCommand = args.length > 0 ? `${command} ${quotedArgs}` : command;

        if (isWindows()) {
          actualCommand = 'cmd';
          actualArgs = ['/c', fullCommand];
        } else {
          actualCommand = '/bin/sh';
          actualArgs = ['-c', fullCommand];
        }
      }

      const child = nodeSpawn(actualCommand, actualArgs, spawnOptions as NodeSpawnOptions);

      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let timeoutHandle: NodeJS.Timeout | undefined;
      let killHandle: NodeJS.Timeout | undefined;
      const clearTimers = (): void => {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (killHandle) clearTimeout(killHandle);
      };

      // Set up timeout: send killSignal (default SIGTERM), then SIGKILL after a grace
      // period if the process is still running (it may ignore SIGTERM).
      if (options.timeout && options.timeout > 0) {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          child.kill(options.killSignal ?? 'SIGTERM');
          killHandle = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill('SIGKILL');
            }
          }, 5000);
          killHandle.unref();
        }, options.timeout);
      }

      // Handle input if provided; otherwise close stdin so commands that read it
      // (cat, sort, ...) see EOF instead of waiting forever.
      if (child.stdin) {
        child.stdin.on('error', () => {
          // EPIPE when the child exits without reading its input; the exit status
          // is reported through 'close'.
        });
        if (options.input !== undefined) {
          child.stdin.end(options.input);
        } else {
          child.stdin.end();
        }
      }

      // Handle stdout
      if (child.stdout) {
        child.stdout.setEncoding(options.encoding ?? 'utf8');
        child.stdout.on('data', (data: string) => {
          stdout += data;
          if (!options.silent) {
            process.stdout.write(data);
          }
        });
      }

      // Handle stderr
      if (child.stderr) {
        child.stderr.setEncoding(options.encoding ?? 'utf8');
        child.stderr.on('data', (data: string) => {
          stderr += data;
          if (!options.silent) {
            process.stderr.write(data);
          }
        });
      }

      // Handle process completion
      child.on('close', (code, signal) => {
        clearTimers();

        const duration = Date.now() - startTime;
        const exitCode = typeof code === 'number' ? code : signal ? signalExitCode(signal) : 1;
        const result: CommandResult = {
          stdout,
          stderr,
          code: exitCode,
          signal: signal || null,
          success: code === 0,
          duration,
          ...(timedOut ? { timedOut: true } : {})
        };

        resolve(result);
      });

      // Handle errors
      child.on('error', (error) => {
        clearTimers();

        const nodeError = error as NodeJS.ErrnoException;
        
        if (nodeError.code === 'ENOENT') {
          reject(new ShellError(
            `Command not found: ${actualCommand}`,
            'ENOENT',
            'spawn',
            undefined,
            undefined,
            undefined,
            { command: actualCommand, args: actualArgs }
          ));
        } else {
          reject(ShellError.fromNodeError(nodeError, 'spawn'));
        }
      });
    });
  }

  /**
   * Locate an executable on PATH (like `which`/`where`). Implemented in-process:
   * the name is never passed to a shell, so it cannot inject commands.
   */
  public async which(command: string): Promise<string | null> {
    if (!command || typeof command !== 'string' || /[\0\r\n]/.test(command)) {
      return null;
    }

    const windows = isWindows();
    const extensions = windows
      ? ['', ...(process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)]
      : [''];
    const hasExtension = windows && extname(command) !== '';

    const candidatesFor = (base: string): string[] =>
      hasExtension ? [base] : extensions.map(ext => base + ext);

    const isExecutableFile = async (file: string): Promise<boolean> => {
      try {
        const info = await stat(file);
        if (!info.isFile()) return false;
        if (windows) return true;
        await access(file, fsConstants.X_OK);
        return true;
      } catch {
        return false;
      }
    };

    // A name containing a path separator is checked directly, as `which` does.
    if (command.includes('/') || (windows && command.includes('\\'))) {
      const base = isAbsolute(command) ? command : resolvePath(command);
      for (const candidate of candidatesFor(base)) {
        if (await isExecutableFile(candidate)) return candidate;
      }
      return null;
    }

    const dirs = (process.env.PATH ?? process.env.Path ?? '').split(delimiter).filter(Boolean);
    if (windows) dirs.unshift(process.cwd());

    for (const dir of dirs) {
      for (const candidate of candidatesFor(join(dir, command))) {
        if (await isExecutableFile(candidate)) return candidate;
      }
    }

    return null;
  }

  /**
   * Run commands with bounded concurrency. Results keep the input order.
   * With `failFast`, the first failure (thrown error or non-zero exit) rejects the
   * returned promise and no further commands are started.
   */
  public async parallel(
    commands: readonly string[] | readonly { command: string; args?: readonly string[]; options?: SpawnOptions }[],
    options: ParallelOptions = {}
  ): Promise<CommandResult[]> {
    const concurrency = Math.max(1, Math.floor(options.concurrency ?? 4) || 1);
    const failFast = options.failFast ?? false;
    const defaults = options.execOptions ?? {};

    if (commands.length === 0) {
      return [];
    }

    const results: CommandResult[] = new Array<CommandResult>(commands.length);
    let next = 0;
    let failure: Error | undefined;

    const worker = async (): Promise<void> => {
      while (next < commands.length && !(failFast && failure)) {
        const currentIndex = next++;
        const cmd = commands[currentIndex]!;

        try {
          const result = typeof cmd === 'string'
            ? await this.exec(cmd, defaults)
            : await this.spawn(cmd.command, cmd.args, { ...defaults, ...cmd.options });

          results[currentIndex] = result;

          if (!result.success && failFast && !failure) {
            failure = ShellError.commandFailed(
              typeof cmd === 'string' ? cmd : cmd.command,
              result.code,
              result.stderr
            );
          }
        } catch (error) {
          if (failFast) {
            failure ??= error as Error;
          } else {
            throw error;
          }
        }
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, commands.length) }, () => worker());
    await Promise.all(workers);

    if (failure) {
      throw failure;
    }

    return results;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- public API returns a Promise; errors must reach callers as rejections
  public async kill(pid: number, signal: NodeJS.Signals = 'SIGTERM'): Promise<boolean> {
    try {
      process.kill(pid, signal);
      return true;
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'ESRCH') {
        return false; // Process doesn't exist
      }
      throw ShellError.fromNodeError(nodeError, 'kill');
    }
  }

  /**
   * Signal every process with the given name (`pkill` / `taskkill`). The name is
   * passed as a single argv entry, never through a shell.
   * Returns 1 when at least one process was signalled, otherwise 0.
   */
  public async killall(processName: string, signal: NodeJS.Signals = 'SIGTERM'): Promise<number> {
    if (!processName || typeof processName !== 'string') {
      return 0;
    }

    // Accept signal names with or without the 'SIG' prefix
    const signalName = signal.toString().startsWith('SIG')
      ? signal.toString().substring(3)
      : signal.toString();

    try {
      const result = isWindows()
        ? await this.spawn('taskkill', ['/F', '/IM', processName], { silent: true })
        : await this.spawn('pkill', [`-${signalName}`, '--', processName], { silent: true });
      return result.success ? 1 : 0;
    } catch {
      return 0;
    }
  }
}