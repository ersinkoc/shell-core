import {
  exec as nodeExec,
  execFile as nodeExecFile,
  spawn as nodeSpawn,
  type ChildProcess,
  type ExecOptions as NodeExecOptions,
  type SpawnOptions as NodeSpawnOptions,
} from 'child_process';
import { constants as osConstants } from 'os';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { access, constants as fsConstants, stat } from 'fs/promises';
import { delimiter, extname, isAbsolute, join } from 'path';
import { promisify } from 'util';
import type { ExecOptions, SpawnOptions, CommandResult } from './types.js';
import { ShellError, withRetry } from './errors.js';
import { resolvePath, isWindows, withoutUndefined, assertTimeoutInRange } from './utils.js';

/**
 * Shell-style exit status for a process terminated by a signal (128 + signal number).
 */
function signalExitCode(signal: string): number {
  const number = (osConstants.signals as Record<string, number | undefined>)[signal];
  return 128 + (number ?? 0);
}

/** A visible process (POSIX): `stopped` is true when it is stopped, a zombie or dead. */
interface ProcessEntry {
  pid: number;
  ppid: number;
  stopped: boolean;
}

/** Stopped (`T`, `t`), zombie (`Z`) or dead (`X`): the process cannot start another one. */
const STOPPED_STATE = /^[TtZX]/;

/** Every visible process (POSIX). */
async function processTable(): Promise<ProcessEntry[]> {
  if (process.platform === 'linux') {
    // Read synchronously: these are in-memory files, and under load an awaited read
    // per process took up to seconds for a full table instead of milliseconds.
    const table: ProcessEntry[] = [];
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        // Format: "pid (comm) state ppid ..."; comm may contain spaces and parentheses.
        const fields = readFileSync(`/proc/${entry}/stat`, 'utf8');
        const [state = '', ppid] = fields.slice(fields.lastIndexOf(')') + 2).split(' ');
        table.push({ pid: Number(entry), ppid: Number(ppid), stopped: STOPPED_STATE.test(state) });
      } catch {
        // The process exited while the table was read.
      }
    }
    return table;
  }
  const { stdout } = await promisify(nodeExecFile)('ps', ['-A', '-o', 'pid=,ppid=,stat=']);
  return stdout
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .map(([pid, ppid, state = '']) => ({
      pid: Number(pid),
      ppid: Number(ppid),
      stopped: STOPPED_STATE.test(state),
    }))
    .filter(({ pid, ppid }) => Number.isInteger(pid) && Number.isInteger(ppid));
}

/** PIDs of every descendant of `rootPid` in `table`. */
function descendantsIn(table: readonly ProcessEntry[], rootPid: number): number[] {
  const found: number[] = [];
  const queue = [rootPid];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const { pid, ppid } of table) {
      if (ppid === parent && pid !== rootPid && !found.includes(pid)) {
        found.push(pid);
        queue.push(pid);
      }
    }
  }
  return found;
}

/** `process.kill()` that ignores processes which have already exited. */
function signalPid(pid: number, signal: NodeJS.Signals | number): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** Rounds of {@link freezeTree} before it settles for the processes found so far. */
const FREEZE_ROUNDS = 20;

/**
 * Stop (SIGSTOP) a process and all of its descendants, so that none of them can
 * start another process while the tree is signalled, and return the descendants
 * (best effort: empty when the process table cannot be read).
 *
 * A process that is still running when the table is read may start a new process
 * that the table misses, so the table is read again until one read finds no new
 * descendants and every process found was already seen stopped by the read before.
 */
async function freezeTree(rootPid: number): Promise<number[]> {
  const frozen = new Set<number>();
  let confirmed = false;
  for (let round = 0; round < FREEZE_ROUNDS; round++) {
    let table: ProcessEntry[];
    try {
      table = await processTable();
    } catch {
      break;
    }
    const tree = descendantsIn(table, rootPid);
    const fresh = tree.filter((pid) => !frozen.has(pid));
    for (const pid of fresh) {
      if (signalPid(pid, 'SIGSTOP')) frozen.add(pid);
    }
    if (fresh.length === 0 && confirmed) break;
    const byPid = new Map(table.map((entry) => [entry.pid, entry]));
    confirmed =
      fresh.length === 0 && [rootPid, ...tree].every((pid) => byPid.get(pid)?.stopped ?? true);
    if (fresh.length === 0 && !confirmed) {
      // A stop signal takes effect when the process is next scheduled.
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  }
  return [...frozen];
}

/** Signals that stop a process: continuing a frozen tree would cancel them. */
const STOP_SIGNALS = new Set<NodeJS.Signals | number>(
  (['SIGSTOP', 'SIGTSTP', 'SIGTTIN', 'SIGTTOU'] as const).flatMap((name) => {
    const number = (osConstants.signals as Record<string, number | undefined>)[name];
    return number === undefined ? [name] : [name, number];
  })
);

/**
 * Reject an unknown `killSignal` up front, like Node's own `child_process.spawn`
 * (TypeError `ERR_UNKNOWN_SIGNAL`). Checked only when the timeout or abort fires,
 * it would throw inside the background kill: an unhandled rejection that ends the
 * process, with the command never killed.
 */
function assertKillSignal(signal: NodeJS.Signals | number | undefined): void {
  if (signal === undefined) return;
  const signals = osConstants.signals as Record<string, number | undefined>;
  const known =
    typeof signal === 'string'
      ? Object.prototype.hasOwnProperty.call(signals, signal)
      : typeof signal === 'number' && Object.values(signals).includes(signal);
  if (!known) {
    throw Object.assign(new TypeError(`Unknown signal: ${String(signal)}`), {
      code: 'ERR_UNKNOWN_SIGNAL',
    });
  }
}

/**
 * Signal a child and, on POSIX, every process it started (a shell's commands,
 * `npm run` scripts, ...). Killing only the direct child leaves its descendants
 * running, and those holding the output pipes keep the command from finishing.
 *
 * The tree is stopped first and collected while it is stopped: a process that is
 * still running could start another one after the process table was read, and
 * that one would be re-parented, and keep running, once its parent died. The
 * signal is then sent to every process of the tree, which is continued (SIGCONT)
 * so that it acts on the signal (a handler for SIGTERM runs as usual).
 */
async function killProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals | number,
  alsoSignal: readonly number[] = []
): Promise<number[]> {
  if (isWindows()) {
    // No signals on Windows: `taskkill /T /F` terminates the process and every
    // process it started. Fall back to child.kill() if taskkill is unavailable.
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      const killed = await new Promise<boolean>((resolve) => {
        const taskkill = nodeSpawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
          stdio: 'ignore',
          windowsHide: true,
        });
        taskkill.once('error', () => resolve(false));
        taskkill.once('close', (code: number | null) => resolve(code === 0));
      });
      if (!killed) child.kill(signal);
    }
    return [];
  }
  const running = (): boolean => child.exitCode === null && child.signalCode === null;
  const rootPid = child.pid;
  const rootStopped = rootPid !== undefined && running() && signalPid(rootPid, 'SIGSTOP');
  let descendants: number[] = [];
  try {
    // Once the child has exited, its descendants belong to another parent (and
    // its pid may belong to another process): only a running child is collected.
    if (rootStopped) descendants = await freezeTree(rootPid);
    if (running()) child.kill(signal);
    for (const pid of new Set([...descendants, ...alsoSignal])) signalPid(pid, signal);
  } finally {
    if (!STOP_SIGNALS.has(signal)) {
      if (rootStopped && running()) signalPid(rootPid, 'SIGCONT');
      for (const pid of descendants) signalPid(pid, 'SIGCONT');
    }
  }
  return [...new Set([...descendants, ...alsoSignal])];
}

/**
 * Spawning fails with ENOENT both when the program and when the working directory
 * is missing. Returns the error to report for a missing `cwd`, if that is the cause.
 */
function missingCwdError(cwd: string, operation: string): ShellError | undefined {
  return existsSync(cwd)
    ? undefined
    : new ShellError(`Working directory does not exist: ${cwd}`, 'ENOENT', operation, cwd);
}

/** The error a cancelled command rejects with (the shape Node's own AbortError had). */
function abortError(signal: AbortSignal, operation: string): ShellError {
  const error = Object.assign(new Error('The operation was aborted', { cause: signal.reason }), {
    name: 'AbortError',
    code: 'ABORT_ERR',
  });
  return ShellError.fromNodeError(error, operation);
}

/** The error an output larger than `maxBuffer` rejects with (as for exec()). */
function maxBufferError(stream: 'stdout' | 'stderr', operation: string): ShellError {
  const error = Object.assign(new RangeError(`${stream} maxBuffer length exceeded`), {
    code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
  });
  return ShellError.fromNodeError(error, operation);
}

/** cmd.exe metacharacters (escaped with `^`). */
const CMD_METACHARS = /([()\][%!^"`<>&|;, *?])/g;

/**
 * Quote one argument for a command line that cmd.exe runs (`spawn()` with a shell on
 * Windows). The argument is first quoted for the program's own parser (MSVCRT /
 * CommandLineToArgvW: `\"` for quotes, backslashes doubled before a quote), then every
 * cmd.exe metacharacter, including `%` and the quotes, is escaped with `^`, so cmd.exe
 * neither expands `%VAR%` nor treats `&`, `|`, `<`, `>` as operators. Batch files
 * (`.cmd`/`.bat`, e.g. npm shims) re-parse their arguments, so they are escaped twice.
 *
 * @internal exported for tests
 */
export function quoteCmdArgument(arg: string, batchFile = false): string {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`.replace(
    CMD_METACHARS,
    '^$1'
  );
  return batchFile ? quoted.replace(CMD_METACHARS, '^$1') : quoted;
}

/**
 * The value of a Windows environment variable in `env`. Names are
 * case-insensitive there; when several keys match (`Path` from process.env and
 * `PATH` from a shell's `env`), the first in sorted order wins, as it does for
 * the environment Node.js gives a child process on Windows.
 */
function windowsEnvValue(
  env: Readonly<Record<string, string | undefined>>,
  name: string
): string | undefined {
  const key = Object.keys(env)
    .filter((candidate) => candidate.toUpperCase() === name)
    .sort()[0];
  return key === undefined ? undefined : env[key];
}

/**
 * Whether the program a Windows command line starts is a batch file: its first word
 * ends in `.cmd`/`.bat`, or has no extension and resolves to one through the current
 * directory, PATH and PATHEXT.
 *
 * @internal exported for tests
 */
export function isWindowsBatchFile(command: string, env: NodeJS.ProcessEnv, cwd: string): boolean {
  const program = command.trim().split(/\s+/)[0] ?? '';
  if (/\.(cmd|bat)$/i.test(program)) return true;
  if (program === '' || extname(program) !== '' || /[\\/]/.test(program)) return false;
  const extensions = (windowsEnvValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .filter(Boolean);
  const dirs = [cwd, ...(windowsEnvValue(env, 'PATH') ?? '').split(';').filter(Boolean)];
  for (const dir of dirs) {
    for (const extension of extensions) {
      if (existsSync(join(dir, program + extension))) return /^\.(cmd|bat)$/i.test(extension);
    }
  }
  return false;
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
      throw new ShellError('Command must be a non-empty string', 'INVALID_OPERATION', 'exec');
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

  private execImpl(
    command: string,
    options: ExecOptions,
    startTime: number
  ): Promise<CommandResult> {
    const timeout = options.timeout ?? 30000;
    const execOptions = {
      cwd: options.cwd ? resolvePath(options.cwd) : process.cwd(),
      env: { ...process.env, ...options.env },
      // The timeout is enforced below so that the whole process tree is killed.
      timeout: 0,
      maxBuffer: options.maxBuffer ?? 10 * 1024 * 1024, // 10MB
      encoding: options.encoding ?? 'utf8',
      shell: options.shell ?? true,
      // Cancellation is handled below so that the whole process tree is killed.
      windowsHide: isWindows() ? true : undefined,
    };
    const signal = options.signal;

    return new Promise<CommandResult>((resolve, reject) => {
      if (!(Number.isInteger(timeout) && timeout >= 0)) {
        throw Object.assign(
          new RangeError(
            `The value of "timeout" is out of range. It must be an unsigned integer. Received ${String(timeout)}`
          ),
          { code: 'ERR_OUT_OF_RANGE' }
        );
      }
      assertTimeoutInRange(timeout);

      if (signal?.aborted) {
        reject(abortError(signal, 'exec'));
        return;
      }

      let timedOut = false;
      let aborted = false;
      let timeoutHandle: NodeJS.Timeout | undefined;
      const stopWaiting = (): void => {
        // Like Node's own exec timeout: stop waiting for output still held open
        // by processes that could not be signalled.
        child.stdout?.destroy();
        child.stderr?.destroy();
      };
      const onAbort = (): void => {
        aborted = true;
        void killProcessTree(child, 'SIGTERM').finally(() => {
          stopWaiting();
          reject(abortError(signal!, 'exec'));
        });
      };

      const child = nodeExec(
        command,
        execOptions as NodeExecOptions,
        (error, rawStdout, rawStderr) => {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          signal?.removeEventListener('abort', onAbort);
          if (aborted) return; // rejected by onAbort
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
          const nodeError = error as unknown as Omit<NodeJS.ErrnoException, 'code'> & {
            code?: number | string | null;
            signal?: NodeJS.Signals | null;
            killed?: boolean;
          };
          const asErrno = error as unknown as NodeJS.ErrnoException;

          if (typeof nodeError.code === 'number') {
            resolve({
              stdout,
              stderr,
              code: nodeError.code,
              signal: null,
              success: false,
              duration,
            });
            return;
          }

          if (typeof nodeError.code === 'string') {
            if (nodeError.code === 'ENOENT') {
              reject(
                missingCwdError(execOptions.cwd, 'exec') ??
                  new ShellError(
                    `Command not found: ${command}`,
                    'ENOENT',
                    'exec',
                    undefined,
                    undefined,
                    undefined,
                    { command, stdout, stderr, duration }
                  )
              );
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
              timedOut,
            });
            return;
          }

          reject(ShellError.fromNodeError(asErrno, 'exec'));
        }
      );

      if (timeout > 0) {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          void killProcessTree(child, 'SIGTERM').finally(stopWaiting);
        }, timeout);
      }
      signal?.addEventListener('abort', onAbort, { once: true });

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
      throw new ShellError('Command must be a non-empty string', 'INVALID_OPERATION', 'spawn');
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
      assertTimeoutInRange(options.timeout);
      assertKillSignal(options.killSignal);
      const spawnOptions = {
        cwd: options.cwd ? resolvePath(options.cwd) : process.cwd(),
        env: { ...process.env, ...options.env },
        stdio: options.stdio ?? ('pipe' as const),
        shell: options.shell ?? false,
        detached: options.detached ?? false,
        windowsHide: options.windowsHide ?? (isWindows() ? true : undefined),
        // `signal` is handled below so that the whole process tree is killed.
      };
      const signal = options.signal;
      if (signal?.aborted) {
        reject(abortError(signal, 'spawn'));
        return;
      }

      // In shell mode the arguments are quoted and appended to the command line,
      // which Node then runs through the configured shell (`/bin/sh -c`, `cmd.exe /d /s /c`
      // or the `shell` path given). Node itself only joins arguments with spaces.
      let actualCommand = command;
      let actualArgs = [...args];

      if (spawnOptions.shell) {
        const windows = isWindows();
        if (windows && args.some((arg) => /[\r\n]/.test(arg))) {
          // cmd.exe ends the command at a line break: the rest would be lost or run.
          reject(
            new ShellError(
              'Arguments containing line breaks cannot be passed through cmd.exe',
              'EINVAL',
              'spawn'
            )
          );
          return;
        }
        const batchFile =
          windows && isWindowsBatchFile(command, spawnOptions.env, spawnOptions.cwd);
        const escapeArg = (arg: string): string =>
          windows
            ? quoteCmdArgument(arg, batchFile)
            : // POSIX shells: single quotes, with each single quote written as '\''
              `'${arg.replace(/'/g, "'\\''")}'`;

        actualCommand = args.length > 0 ? `${command} ${args.map(escapeArg).join(' ')}` : command;
        actualArgs = [];
      }

      const child = nodeSpawn(actualCommand, actualArgs, spawnOptions as NodeSpawnOptions);

      let stdout = '';
      let stderr = '';
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let settled = false;
      let timedOut = false;
      let timeoutHandle: NodeJS.Timeout | undefined;
      let killHandle: NodeJS.Timeout | undefined;
      const clearTimers = (): void => {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (killHandle) clearTimeout(killHandle);
        signal?.removeEventListener('abort', onAbort);
      };
      // Cancellation and output overflow: kill the process tree, stop reading, reject.
      const stop = (error: ShellError): void => {
        if (settled) return;
        settled = true;
        clearTimers();
        void killProcessTree(child, options.killSignal ?? 'SIGTERM').finally(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          reject(error);
        });
      };
      function onAbort(): void {
        stop(abortError(signal!, 'spawn'));
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      const encoding = options.encoding ?? 'utf8';
      const overflowed = (bytes: number): boolean =>
        options.maxBuffer !== undefined && bytes > options.maxBuffer;

      // Set up timeout: send killSignal (default SIGTERM), then SIGKILL after a grace
      // period if the process is still running (it may ignore SIGTERM).
      if (options.timeout && options.timeout > 0) {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          const terminated = killProcessTree(child, options.killSignal ?? 'SIGTERM');
          killHandle = setTimeout(() => {
            // Escalate for the child and the descendants signalled above (they may
            // have been re-parented once the child exited).
            void terminated
              .then((signalled) => killProcessTree(child, 'SIGKILL', signalled))
              .finally(() => {
                // Stop waiting for output held open by processes that survived.
                child.stdout?.destroy();
                child.stderr?.destroy();
              });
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
        child.stdout.setEncoding(encoding);
        child.stdout.on('data', (data: string) => {
          if (settled) return;
          stdoutBytes += Buffer.byteLength(data, encoding);
          if (overflowed(stdoutBytes)) {
            stop(maxBufferError('stdout', 'spawn'));
            return;
          }
          stdout += data;
          if (!options.silent) {
            process.stdout.write(data);
          }
        });
      }

      // Handle stderr
      if (child.stderr) {
        child.stderr.setEncoding(encoding);
        child.stderr.on('data', (data: string) => {
          if (settled) return;
          stderrBytes += Buffer.byteLength(data, encoding);
          if (overflowed(stderrBytes)) {
            stop(maxBufferError('stderr', 'spawn'));
            return;
          }
          stderr += data;
          if (!options.silent) {
            process.stderr.write(data);
          }
        });
      }

      // Handle process completion
      child.on('close', (code, exitSignal) => {
        clearTimers();
        if (settled) return;
        settled = true;

        const duration = Date.now() - startTime;
        const exitCode =
          typeof code === 'number' ? code : exitSignal ? signalExitCode(exitSignal) : 1;
        const result: CommandResult = {
          stdout,
          stderr,
          code: exitCode,
          signal: exitSignal || null,
          success: code === 0,
          duration,
          ...(timedOut ? { timedOut: true } : {}),
        };

        resolve(result);
      });

      // Handle errors
      child.on('error', (error) => {
        clearTimers();
        if (settled) return;
        settled = true;

        const nodeError = error as NodeJS.ErrnoException;

        if (nodeError.code === 'ENOENT') {
          reject(
            missingCwdError(spawnOptions.cwd, 'spawn') ??
              new ShellError(
                `Command not found: ${actualCommand}`,
                'ENOENT',
                'spawn',
                undefined,
                undefined,
                undefined,
                { command: actualCommand, args: actualArgs }
              )
          );
        } else {
          reject(ShellError.fromNodeError(nodeError, 'spawn'));
        }
      });
    });
  }

  /**
   * Locate an executable on PATH (like `which`/`where`). Implemented in-process:
   * the name is never passed to a shell, so it cannot inject commands.
   * `env` supplies PATH (and PATHEXT on Windows); it defaults to `process.env`.
   */
  public async which(
    command: string,
    env: Readonly<Record<string, string | undefined>> = process.env
  ): Promise<string | null> {
    if (!command || typeof command !== 'string' || /[\0\r\n]/.test(command)) {
      return null;
    }

    const windows = isWindows();
    const extensions = windows
      ? [
          '',
          ...(windowsEnvValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean),
        ]
      : [''];
    const hasExtension = windows && extname(command) !== '';

    const candidatesFor = (base: string): string[] =>
      hasExtension ? [base] : extensions.map((ext) => base + ext);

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

    const dirs = ((windows ? windowsEnvValue(env, 'PATH') : env.PATH) ?? env.Path ?? '')
      .split(delimiter)
      .filter(Boolean);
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
    commands:
      | readonly string[]
      | readonly { command: string; args?: readonly string[]; options?: SpawnOptions }[],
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
          const result =
            typeof cmd === 'string'
              ? await this.exec(cmd, defaults)
              : await this.spawn(cmd.command, cmd.args, {
                  ...defaults,
                  ...withoutUndefined(cmd.options),
                });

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
