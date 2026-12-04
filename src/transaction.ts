/**
 * Transaction module for @oxog/shell-core
 * Provides atomic operations with rollback capabilities
 */

import { EventEmitter } from 'events';
import { createHash } from 'crypto';
import { lstat, stat, readFile, writeFile } from 'fs/promises';
import { dirname, basename, resolve } from 'path';
import type {
  CopyOptions,
  MoveOptions,
  RemoveOptions,
  MkdirOptions,
  TouchOptions,
  CommandResult,
  ExecOptions,
  SpawnOptions,
} from './types.js';
import { ShellError } from './errors.js';
import { assertTimeoutInRange, getFileInfo, pathExists, withoutUndefined } from './utils.js';

/** Marks a call made by a transaction: the shell rethrows even when it is not `fatal`. */
type Internal<T> = T & { readonly __internal: true };

/** The shell methods a transaction calls. */
interface TransactionShellOps {
  copy(source: string, dest: string, options: Internal<CopyOptions>): Promise<void>;
  move(source: string, dest: string, options: Internal<MoveOptions>): Promise<void>;
  remove(path: string, options: Internal<RemoveOptions>): Promise<void>;
  mkdir(path: string, options: Internal<MkdirOptions>): Promise<void>;
  touch(path: string, options: Internal<TouchOptions>): Promise<void>;
  exec(command: string, options: Internal<ExecOptions>): Promise<CommandResult>;
  spawn(
    command: string,
    args: readonly string[] | undefined,
    options: Internal<SpawnOptions>
  ): Promise<CommandResult>;
}

/** True if `path` exists (a dangling symlink counts as existing). */
async function lexists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Transaction operation types
 */
export type TransactionOperation =
  'copy' | 'move' | 'remove' | 'mkdir' | 'touch' | 'exec' | 'spawn' | 'write' | 'backup';

/**
 * Transaction step representing a single operation
 */
export interface TransactionStep {
  readonly id: string;
  readonly operation: TransactionOperation;
  readonly source?: string;
  readonly dest?: string;
  readonly content?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- public type: the options of whichever operation ran
  readonly options?: any;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly timestamp: Date;
  readonly checksum?: string;
}

/**
 * Transaction rollback step for undoing operations
 */
export interface RollbackStep {
  readonly stepId: string;
  readonly operation: TransactionOperation;
  readonly source?: string;
  readonly dest?: string;
  readonly content?: string;
  readonly originalContent?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- public type kept from 1.x
  readonly originalStats?: any;
  readonly backupPath?: string;
  readonly timestamp: Date;
}

/**
 * Transaction state
 */
export type TransactionState =
  'pending' | 'running' | 'committed' | 'rolled_back' | 'failed' | 'timedout';

/**
 * Transaction options
 */
export interface TransactionOptions {
  readonly autoCommit?: boolean;
  readonly backupDir?: string;
  readonly maxRetries?: number;
  readonly timeout?: number;
  readonly dryRun?: boolean;
  readonly onProgress?: (step: TransactionStep, total: number, current: number) => void;
  readonly onRollback?: (step: RollbackStep) => void;
}

/**
 * Transaction result
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- public type: the default keeps `result` usable without a type argument
export interface TransactionResult<T = any> {
  readonly id: string;
  readonly state: TransactionState;
  readonly result?: T;
  readonly steps: readonly TransactionStep[];
  readonly rollbackSteps: readonly RollbackStep[];
  readonly error?: Error;
  readonly duration: number;
  readonly startTime: Date;
  readonly endTime?: Date;
  /** Rollback steps that failed (only present when some step could not be undone). */
  readonly rollbackErrors?: readonly { readonly step: RollbackStep; readonly error: unknown }[];
}

/**
 * Interface for transactional shell operations
 */
export interface TransactionalShell {
  copy(source: string, dest: string, options?: CopyOptions): Promise<void>;
  move(source: string, dest: string, options?: MoveOptions): Promise<void>;
  remove(path: string, options?: RemoveOptions): Promise<void>;
  mkdir(path: string, options?: MkdirOptions): Promise<void>;
  touch(path: string, options?: TouchOptions): Promise<void>;
  exec(command: string, options?: ExecOptions): Promise<CommandResult>;
  spawn(command: string, args?: readonly string[], options?: SpawnOptions): Promise<CommandResult>;
  writeFile(path: string, content: string): Promise<void>;
  readFile(path: string): Promise<string>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  getSteps(): readonly TransactionStep[];
  getState(): TransactionState;
}

/**
 * Run a user callback (an option callback or an event emission) whose failure
 * nobody can catch: its error is printed with `console.error`.
 */
function reportCallbackError(call: () => unknown, what: string): void {
  const report = (error: unknown) => {
    console.error(`[@oxog/shell-core] ${what} failed:`, error);
  };
  try {
    const result = call();
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      (result as PromiseLike<unknown>).then(undefined, report);
    }
  } catch (error) {
    report(error);
  }
}

/**
 * Transaction implementation with rollback capabilities
 */
export class Transaction extends EventEmitter implements TransactionalShell {
  private readonly id: string;
  private state: TransactionState = 'pending';
  private steps: TransactionStep[] = [];
  private rollbackSteps: RollbackStep[] = [];
  private startTime: Date;
  private endTime?: Date;
  private backupCounter = 0;
  private timeoutHandle?: NodeJS.Timeout;

  constructor(
    private shell: unknown, // The main shell instance
    private options: TransactionOptions = {}
  ) {
    super();
    this.id = `tx_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    this.startTime = new Date();

    this.options = {
      autoCommit: false,
      backupDir: '.shell-transaction-backups',
      maxRetries: 3,
      timeout: 30000,
      dryRun: false,
      ...withoutUndefined(options),
    };

    const timeout = this.options.timeout;
    if (timeout !== undefined && !(timeout >= 0)) {
      // A negative or NaN timeout would make setTimeout fire after ~1 ms.
      throw Object.assign(
        new RangeError(
          `The value of "timeout" is out of range. It must be >= 0. Received ${String(timeout)}`
        ),
        { code: 'ERR_OUT_OF_RANGE' }
      );
    }
    assertTimeoutInRange(timeout);
    if (this.options.timeout) {
      this.timeoutHandle = setTimeout(() => {
        if (this.state === 'running' || this.state === 'pending') {
          void this.handleTimeout();
        }
      }, this.options.timeout);
      // The timer must not keep the process alive after the work is done.
      this.timeoutHandle.unref();
    }
  }

  private async handleTimeout(): Promise<void> {
    this.emit('timeout', this.id);
    this.state = 'timedout';
    await this.rollback();
    // Remember that the transaction timed out so commit() reports it.
    this.timedOut = true;
  }

  private timedOut = false;

  private clearTimer(): void {
    if (this.timeoutHandle) {
      clearTimeout(this.timeoutHandle);
      this.timeoutHandle = undefined;
    }
  }

  private generateStepId(): string {
    return `step_${this.steps.length + 1}_${Date.now()}`;
  }

  /**
   * Copy `filePath` (file, directory tree or symlink) into the transaction's backup
   * directory. Returns undefined when the path does not exist. Failures throw: an
   * operation must not proceed when its rollback data could not be saved.
   */
  private get ops(): TransactionShellOps {
    return this.shell as TransactionShellOps;
  }

  private async createBackup(filePath: string): Promise<string | undefined> {
    if (!(await lexists(filePath))) {
      return undefined;
    }

    const backupDir = this.options.backupDir;
    const backupName = `backup_${this.backupCounter++}_${Date.now()}_${basename(filePath)}`;
    const backupPath = resolve(backupDir!, this.id, backupName);

    await this.ops.mkdir(dirname(backupPath), { recursive: true, __internal: true });
    await this.ops.copy(filePath, backupPath, {
      recursive: true,
      preserve: true,
      followSymlinks: false,
      __internal: true,
    });

    return backupPath;
  }

  /** Highest ancestor of `path` (or `path` itself) that does not exist yet. */
  private async firstMissingAncestor(path: string): Promise<string | undefined> {
    let current = resolve(path);
    let missing: string | undefined;
    while (!(await lexists(current))) {
      missing = current;
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
    return missing;
  }

  private async calculateChecksum(filePath: string): Promise<string | undefined> {
    try {
      if (await pathExists(filePath)) {
        const fileInfo = await getFileInfo(filePath);
        if (fileInfo.isFile) {
          const content = await readFile(filePath);
          return createHash('md5').update(content).digest('hex');
        }
      }
    } catch {
      // Ignore errors for checksum calculation
    }
    return undefined;
  }

  private updateProgress(): void {
    if (this.options.onProgress) {
      const currentStep = this.steps[this.steps.length - 1];
      this.options.onProgress(currentStep!, this.steps.length, this.steps.length);
    }
  }

  private assertActive(operation: string): void {
    if (this.state !== 'pending' && this.state !== 'running') {
      throw new ShellError(
        'Cannot perform operations on non-active transaction',
        'INVALID_OPERATION',
        `transaction.${operation}`,
        undefined,
        undefined,
        undefined,
        { state: this.state },
        false
      );
    }
    this.state = 'running';
  }

  private recordDryRun(step: TransactionStep): boolean {
    if (!this.options.dryRun) return false;
    this.steps.push(step);
    this.emit('step', step);
    return true;
  }

  private recordStep(step: TransactionStep, rollbackStep?: RollbackStep): void {
    this.steps.push(step);
    if (rollbackStep) {
      this.rollbackSteps.unshift(rollbackStep); // newest first, undone in reverse order
    }
    this.emit('step', step);
    this.updateProgress();
  }

  private fail(error: unknown): never {
    if (this.listenerCount('error') > 0) {
      this.emit('error', error);
    }
    throw error;
  }

  // Transactional operations

  public async copy(source: string, dest: string, options: CopyOptions = {}): Promise<void> {
    this.assertActive('copy');
    const step: TransactionStep = {
      id: this.generateStepId(),
      operation: 'copy',
      source,
      dest,
      options,
      timestamp: new Date(),
      checksum: await this.calculateChecksum(source),
    };
    if (this.recordDryRun(step)) return;

    try {
      // Back up whatever the copy is about to overwrite.
      const backupPath = await this.createBackup(dest);
      await this.ops.copy(source, dest, { ...options, __internal: true });
      // Undo: delete the copy, then put the overwritten original back.
      this.recordStep(step, {
        stepId: step.id,
        operation: 'remove',
        dest,
        backupPath,
        timestamp: new Date(),
      });
    } catch (error) {
      this.fail(error);
    }
  }

  public async move(source: string, dest: string, options: MoveOptions = {}): Promise<void> {
    this.assertActive('move');
    const step: TransactionStep = {
      id: this.generateStepId(),
      operation: 'move',
      source,
      dest,
      options,
      timestamp: new Date(),
      checksum: await this.calculateChecksum(source),
    };
    if (this.recordDryRun(step)) return;

    try {
      const destBackup = await this.createBackup(dest);
      await this.ops.move(source, dest, { ...options, __internal: true });
      // Undo: move it back, then restore what was at the destination before.
      this.recordStep(step, {
        stepId: step.id,
        operation: 'move',
        source: dest,
        dest: source,
        backupPath: destBackup,
        timestamp: new Date(),
      });
    } catch (error) {
      this.fail(error);
    }
  }

  public async remove(path: string, options: RemoveOptions = {}): Promise<void> {
    this.assertActive('remove');
    const step: TransactionStep = {
      id: this.generateStepId(),
      operation: 'remove',
      source: path,
      options,
      timestamp: new Date(),
      checksum: await this.calculateChecksum(path),
    };
    if (this.recordDryRun(step)) return;

    try {
      const originalStats = (await pathExists(path)) ? await stat(path) : undefined;
      const backupPath = await this.createBackup(path);
      await this.ops.remove(path, { ...options, __internal: true });
      this.recordStep(
        step,
        backupPath
          ? {
              stepId: step.id,
              operation: 'copy',
              source: backupPath,
              dest: path,
              originalStats,
              timestamp: new Date(),
            }
          : undefined
      );
    } catch (error) {
      this.fail(error);
    }
  }

  public async mkdir(path: string, options: MkdirOptions = {}): Promise<void> {
    this.assertActive('mkdir');
    const step: TransactionStep = {
      id: this.generateStepId(),
      operation: 'mkdir',
      dest: path,
      options,
      timestamp: new Date(),
    };
    if (this.recordDryRun(step)) return;

    try {
      // Only directories created by this step may be removed on rollback; a
      // pre-existing directory (and its contents) must be left alone.
      const created = await this.firstMissingAncestor(path);
      await this.ops.mkdir(path, { ...options, __internal: true });
      this.recordStep(
        step,
        created
          ? { stepId: step.id, operation: 'remove', dest: created, timestamp: new Date() }
          : undefined
      );
    } catch (error) {
      this.fail(error);
    }
  }

  public async touch(path: string, options: TouchOptions = {}): Promise<void> {
    this.assertActive('touch');
    const step: TransactionStep = {
      id: this.generateStepId(),
      operation: 'touch',
      dest: path,
      options,
      timestamp: new Date(),
    };
    if (this.recordDryRun(step)) return;

    try {
      const backupPath = await this.createBackup(path);
      const createdParent = backupPath
        ? undefined
        : await this.firstMissingAncestor(dirname(resolve(path)));
      await this.ops.touch(path, { ...options, __internal: true });
      this.recordStep(
        step,
        backupPath
          ? {
              stepId: step.id,
              operation: 'copy',
              source: backupPath,
              dest: path,
              timestamp: new Date(),
            }
          : {
              stepId: step.id,
              operation: 'remove',
              dest: createdParent ?? path,
              timestamp: new Date(),
            }
      );
    } catch (error) {
      this.fail(error);
    }
  }

  /**
   * Run a command inside the transaction. A non-zero exit status throws a
   * COMMAND_FAILED ShellError so that `shell.transaction()` rolls back.
   * Commands themselves cannot be undone; they are recorded for auditing.
   */
  public async exec(command: string, options: ExecOptions = {}): Promise<CommandResult> {
    this.assertActive('exec');
    const step: TransactionStep = {
      id: this.generateStepId(),
      operation: 'exec',
      command,
      options,
      timestamp: new Date(),
    };
    if (this.recordDryRun(step)) {
      return { stdout: '[DRY RUN]', stderr: '', code: 0, signal: null, success: true, duration: 0 };
    }

    try {
      const result: CommandResult = await this.ops.exec(command, { ...options, __internal: true });
      if (!result.success) {
        throw ShellError.commandFailed(command, result.code, result.stderr);
      }
      this.recordStep(step);
      return result;
    } catch (error) {
      this.fail(error);
    }
  }

  /** Like {@link exec}: a non-zero exit status throws so the transaction rolls back. */
  public async spawn(
    command: string,
    args: readonly string[] = [],
    options: SpawnOptions = {}
  ): Promise<CommandResult> {
    this.assertActive('spawn');
    const step: TransactionStep = {
      id: this.generateStepId(),
      operation: 'spawn',
      command,
      args,
      options,
      timestamp: new Date(),
    };
    if (this.recordDryRun(step)) {
      return { stdout: '[DRY RUN]', stderr: '', code: 0, signal: null, success: true, duration: 0 };
    }

    try {
      const result: CommandResult = await this.ops.spawn(command, args, {
        ...options,
        __internal: true,
      });
      if (!result.success) {
        throw ShellError.commandFailed([command, ...args].join(' '), result.code, result.stderr);
      }
      this.recordStep(step);
      return result;
    } catch (error) {
      this.fail(error);
    }
  }

  public async writeFile(path: string, content: string): Promise<void> {
    this.assertActive('writeFile');
    const step: TransactionStep = {
      id: this.generateStepId(),
      operation: 'write',
      dest: path,
      content,
      timestamp: new Date(),
    };
    if (this.recordDryRun(step)) return;

    try {
      const backupPath = await this.createBackup(path);
      await writeFile(path, content, 'utf-8');
      this.recordStep(
        step,
        backupPath
          ? {
              stepId: step.id,
              operation: 'copy',
              source: backupPath,
              dest: path,
              timestamp: new Date(),
            }
          : { stepId: step.id, operation: 'remove', dest: path, timestamp: new Date() }
      );
    } catch (error) {
      this.fail(error);
    }
  }

  public async readFile(path: string): Promise<string> {
    return await readFile(path, 'utf-8');
  }

  public async commit(): Promise<void> {
    if (this.state === 'timedout' || this.timedOut) {
      throw ShellError.timeout('transaction', this.options.timeout || 0);
    }

    if (this.state !== 'running' && this.state !== 'pending') {
      throw new ShellError(
        'Cannot commit transaction in current state',
        'INVALID_OPERATION',
        'transaction.commit',
        undefined,
        undefined,
        undefined,
        { state: this.state },
        false
      );
    }

    this.state = 'committed';
    this.endTime = new Date();
    this.clearTimer();

    await this.removeBackups();

    this.emit('committed', this.getResult());
  }

  private async removeBackups(): Promise<void> {
    if (!this.options.backupDir) return;
    const backupPath = resolve(this.options.backupDir, this.id);
    try {
      if (await pathExists(backupPath)) {
        await this.ops.remove(backupPath, { recursive: true, force: true, __internal: true });
      }
    } catch (error) {
      if (this.listenerCount('cleanupError') > 0) {
        this.emit('cleanupError', { path: backupPath, error });
      }
    }
  }

  /**
   * Undo every completed step, newest first. Steps that fail to roll back are
   * reported through 'rollbackError' events and collected in the returned
   * result's `rollbackErrors`; backups are kept on disk when anything failed so
   * the data can still be recovered manually.
   */
  public async rollback(): Promise<void> {
    if (this.state === 'rolled_back') {
      return; // Already rolled back
    }

    if (this.state === 'committed') {
      throw new ShellError(
        'Cannot rollback committed transaction',
        'INVALID_OPERATION',
        'transaction.rollback',
        undefined,
        undefined,
        undefined,
        { state: this.state },
        false
      );
    }

    this.state = 'failed';
    this.endTime = new Date();
    this.clearTimer();

    // Execute rollback steps in reverse order
    // A throwing onRollback or listener must not keep a step from being undone,
    // count as a failed step, or stop the remaining steps: it is printed.
    for (const rollbackStep of this.rollbackSteps) {
      reportCallbackError(() => this.options.onRollback?.(rollbackStep), 'onRollback');
      try {
        await this.executeRollbackStep(rollbackStep);
      } catch (error) {
        this.rollbackErrors.push({ step: rollbackStep, error });
        reportCallbackError(
          () => this.emit('rollbackError', { step: rollbackStep, error }),
          "'rollbackError' listener"
        );
        // Continue with other rollback steps even if one fails
        continue;
      }
      reportCallbackError(() => this.emit('rollbackStep', rollbackStep), "'rollbackStep' listener");
    }

    if (this.rollbackErrors.length === 0) {
      await this.removeBackups();
    }

    this.state = 'rolled_back';
    this.emit('rolledBack', this.getResult());
  }

  private readonly rollbackErrors: { step: RollbackStep; error: unknown }[] = [];

  /** Rollback steps that could not be undone (empty when rollback fully succeeded). */
  public getRollbackErrors(): readonly { step: RollbackStep; error: unknown }[] {
    return [...this.rollbackErrors];
  }

  private async restore(backupPath: string, target: string): Promise<void> {
    if (await lexists(target)) {
      await this.ops.remove(target, { recursive: true, force: true, __internal: true });
    }
    await this.ops.copy(backupPath, target, {
      recursive: true,
      preserve: true,
      followSymlinks: false,
      __internal: true,
    });
  }

  private async executeRollbackStep(step: RollbackStep): Promise<void> {
    switch (step.operation) {
      case 'copy':
        // Restore a backup over the current path.
        if (step.source && step.dest) {
          await this.restore(step.source, step.dest);
        }
        break;

      case 'move':
        // Move back, then restore anything the move had overwritten.
        if (step.source && step.dest) {
          await this.ops.move(step.source, step.dest, { __internal: true });
          if (step.backupPath) {
            await this.restore(step.backupPath, step.source);
          }
        }
        break;

      case 'remove':
        // Delete what the step created, then restore anything it had overwritten.
        if (step.dest) {
          if (await lexists(step.dest)) {
            await this.ops.remove(step.dest, { recursive: true, force: true, __internal: true });
          }
          if (step.backupPath) {
            await this.restore(step.backupPath, step.dest);
          }
        }
        break;

      case 'write':
        if (step.dest && step.originalContent !== undefined) {
          await writeFile(step.dest, step.originalContent, 'utf-8');
        }
        break;

      default:
        // Unknown operation, skip
        break;
    }
  }

  public getSteps(): readonly TransactionStep[] {
    return [...this.steps];
  }

  public getState(): TransactionState {
    return this.state;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- public API: the default keeps `result` usable without a type argument
  public getResult<T = any>(): TransactionResult<T> {
    return {
      id: this.id,
      ...(this.rollbackErrors.length > 0 ? { rollbackErrors: this.getRollbackErrors() } : {}),
      state: this.state,
      steps: this.getSteps(),
      rollbackSteps: [...this.rollbackSteps],
      duration: this.endTime
        ? this.endTime.getTime() - this.startTime.getTime()
        : Date.now() - this.startTime.getTime(),
      startTime: this.startTime,
      endTime: this.endTime,
    };
  }
}

/**
 * Transaction manager for handling multiple transactions
 */
export class TransactionManager extends EventEmitter {
  private transactions = new Map<string, Transaction>();

  constructor(private shell: unknown) {
    super();
  }

  public begin(options?: TransactionOptions): Transaction {
    const transaction = new Transaction(this.shell, options);
    this.transactions.set(transaction.getResult().id, transaction);

    // Forward transaction events
    transaction.on('step', (step) =>
      this.emit('transactionStep', transaction.getResult().id, step)
    );
    transaction.on('committed', (result: TransactionResult) => {
      this.emit('transactionCommitted', result);
      this.transactions.delete(result.id);
    });
    transaction.on('rolledBack', (result: TransactionResult) => {
      this.emit('transactionRolledBack', result);
      this.transactions.delete(result.id);
    });
    transaction.on('error', (error) =>
      this.emit('transactionError', transaction.getResult().id, error)
    );

    this.emit('transactionStarted', transaction.getResult());
    return transaction;
  }

  public getTransaction(id: string): Transaction | undefined {
    return this.transactions.get(id);
  }

  public getActiveTransactions(): Transaction[] {
    return Array.from(this.transactions.values());
  }

  public async rollbackAll(): Promise<void> {
    const promises = Array.from(this.transactions.values()).map(
      (tx) => tx.rollback().catch(() => {}) // Ignore individual rollback errors
    );
    await Promise.all(promises);
  }

  public async commitAll(): Promise<void> {
    const promises = Array.from(this.transactions.values()).map((tx) => tx.commit());
    await Promise.all(promises);
  }
}

/**
 * Create a new transaction manager
 */
export function createTransactionManager(shell: unknown): TransactionManager {
  return new TransactionManager(shell);
}
