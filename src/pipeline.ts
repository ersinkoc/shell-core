import { EventEmitter } from 'events';
import type { ErrorCode, ProgressCallback, FileInfo } from './types.js';
import { ShellError } from './errors.js';
import { getFileInfo, resolvePath, createPathMatcher, joinPaths } from './utils.js';
import { glob, type GlobOptions } from './glob.js';
import { statelessRegex } from './text.js';
import { createReadStream, createWriteStream } from 'fs';
import { pipeline as streamPipeline } from 'stream/promises';
import { createGzip } from 'zlib';
import { mkdir } from 'fs/promises';

export interface PipelineOptions {
  readonly parallel?: number;
  readonly failFast?: boolean;
  readonly dryRun?: boolean;
  readonly verbose?: boolean;
}

export interface PipelineStep<TInput, TOutput> {
  name: string;
  execute(input: TInput): Promise<TOutput> | TOutput;
  condition?(input: TInput): boolean;
  /** Called before every execution so stateful steps start fresh. */
  reset?(): void;
}

export interface TransformStep<T> extends PipelineStep<T, T> {
  type: 'transform';
}

export interface FilterStep<T> extends PipelineStep<T, boolean> {
  type: 'filter';
}

export interface MapStep<TInput, TOutput> extends PipelineStep<TInput, TOutput> {
  type: 'map';
}

export type AnyPipelineStep<T> = TransformStep<T> | FilterStep<T> | MapStep<T, unknown>;

/**
 * A chain of steps run over a list of items by {@link Pipeline.execute}.
 *
 * - `T` is the type of the items at this point of the chain: what the next
 *   `transform`/`filter`/`map` callback receives. `map<U>()` and
 *   `transform<U>()` return a `Pipeline<U, TIn>`.
 * - `TIn` is the type of the items `execute()` accepts. It does not change
 *   along the chain, so `shell.pipeline().map(async (url) => fetchStatus(url))`
 *   still executes over the input URLs. When it is not given (`Pipeline<T>`),
 *   `execute()` accepts any input.
 */
export class Pipeline<T = string, TIn = unknown> extends EventEmitter {
  protected steps: AnyPipelineStep<unknown>[] = [];
  protected readonly options: PipelineOptions;
  protected readonly shellInstance: unknown;

  constructor(shellInstance: unknown, options: PipelineOptions = {}) {
    super();
    this.shellInstance = shellInstance;
    this.options = {
      parallel: 4,
      failFast: true,
      dryRun: false,
      verbose: false,
      ...options,
    };
  }

  public transform<U>(fn: (input: T) => U | Promise<U>, name?: string): Pipeline<U, TIn> {
    const step: AnyPipelineStep<unknown> = {
      type: 'transform' as const,
      name: name ?? `transform-${this.steps.length}`,
      execute: fn as (input: unknown) => unknown,
    };

    this.steps.push(step);
    return this as unknown as Pipeline<U, TIn>;
  }

  public filter(
    predicate: (input: T) => boolean | Promise<boolean>,
    name?: string
  ): Pipeline<T, TIn> {
    const step: FilterStep<T> = {
      type: 'filter',
      name: name ?? `filter-${this.steps.length}`,
      execute: predicate,
    };

    this.steps.push(step);
    return this;
  }

  public map<U>(fn: (input: T) => U | Promise<U>, name?: string): Pipeline<U, TIn> {
    const step: MapStep<T, U> = {
      type: 'map',
      name: name ?? `map-${this.steps.length}`,
      execute: fn,
    };

    this.steps.push(step);
    return this as unknown as Pipeline<U, TIn>;
  }

  public parallel(concurrency: number): Pipeline<T, TIn> {
    (this.options as { parallel?: number }).parallel = concurrency;
    return this;
  }

  public progress(callback: ProgressCallback): Pipeline<T, TIn> {
    this.on('progress', callback);
    return this;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- public API: step outputs are untyped
  public async execute(input: TIn[] | TIn): Promise<any[]> {
    const inputs = Array.isArray(input) ? input : [input];

    if (this.options.dryRun) {
      this.emit('dryRun', {
        steps: this.steps.map((s) => s.name),
        inputs: inputs.length,
        options: this.options,
      });
      return inputs;
    }

    return await this.executeSteps(inputs);
  }

  private async executeSteps(inputs: unknown[]): Promise<unknown[]> {
    let currentData = inputs;
    for (const step of this.steps) step.reset?.();

    // If no steps, just emit progress for the passthrough
    if (this.steps.length === 0) {
      this.emit('progress', inputs.length, inputs.length);
      return currentData;
    }

    for (let stepIndex = 0; stepIndex < this.steps.length; stepIndex++) {
      const step = this.steps[stepIndex]!;

      if (this.options.verbose) {
        this.emit('stepStart', { step: step.name, inputs: currentData.length });
      }

      try {
        currentData = await this.executeStep(step, currentData, stepIndex);

        if (this.options.verbose) {
          this.emit('stepComplete', { step: step.name, outputs: currentData.length });
        }
      } catch (error) {
        this.emit('stepError', { step: step.name, error });

        if (this.options.failFast) {
          // Preserve the original error code if it's a ShellError
          const errorCode = (error as { code?: ErrorCode }).code || 'INVALID_OPERATION';
          throw new ShellError(
            `Pipeline failed at step '${step.name}': ${error instanceof Error ? error.message : String(error)}`,
            errorCode,
            'pipeline',
            undefined,
            undefined,
            undefined,
            { step: step.name, error }
          );
        }
      }
    }

    return currentData;
  }

  private async executeStep(
    step: AnyPipelineStep<unknown>,
    inputs: unknown[],
    _stepIndex: number
  ): Promise<unknown[]> {
    const concurrency = this.options.parallel ?? 4;
    const results: unknown[] = [];
    const errors: Error[] = [];

    if (concurrency === 1 || inputs.length === 1) {
      // Sequential execution
      for (let i = 0; i < inputs.length; i++) {
        const input = inputs[i];

        try {
          const result = await this.executeStepOnInput(step, input);

          if (step.type === 'filter') {
            if (result) {
              results.push(input);
            }
          } else {
            results.push(result);
          }
        } catch (error) {
          errors.push(error as Error);
          this.reportItemError(step, input, error);
          if (this.options.failFast) break;
        }

        this.emit('progress', i + 1, inputs.length);
      }
    } else {
      // Parallel execution
      const chunks = this.chunkArray(inputs, concurrency);

      for (const chunk of chunks) {
        const chunkPromises = chunk.map(async (input, index) => {
          try {
            const result = await this.executeStepOnInput(step, input);
            return { success: true, result, input, index };
          } catch (error) {
            return { success: false, error, input, index };
          }
        });

        const chunkResults = await Promise.all(chunkPromises);

        for (const chunkResult of chunkResults) {
          if (chunkResult.success) {
            if (step.type === 'filter') {
              if (chunkResult.result) {
                results.push(chunkResult.input);
              }
            } else {
              results.push(chunkResult.result);
            }
          } else {
            errors.push(chunkResult.error as Error);
            this.reportItemError(step, chunkResult.input, chunkResult.error);
            if (this.options.failFast) break;
          }
        }

        if (this.options.failFast && errors.length > 0) break;

        this.emit('progress', results.length, inputs.length);
      }
    }

    if (errors.length > 0 && this.options.failFast) {
      throw errors[0]!;
    }

    return results;
  }

  /**
   * With `failFast: false` a failing item is dropped from the output; emit
   * 'itemError' so the failure is observable instead of silently swallowed.
   */
  private reportItemError(step: AnyPipelineStep<unknown>, input: unknown, error: unknown): void {
    if (!this.options.failFast) {
      this.emit('itemError', { step: step.name, input, error });
    }
  }

  private async executeStepOnInput(
    step: AnyPipelineStep<unknown>,
    input: unknown
  ): Promise<unknown> {
    if (step.condition && !step.condition(input)) {
      return step.type === 'filter' ? false : input;
    }

    return await step.execute(input);
  }

  private chunkArray<U>(array: U[], size: number): U[][] {
    const chunks: U[][] = [];
    for (let i = 0; i < array.length; i += size) {
      chunks.push(array.slice(i, i + size));
    }
    return chunks;
  }
}

/**
 * The shell methods file pipelines call. `__internal` makes an error reject the
 * pipeline even when the shell is not `fatal`.
 */
interface PipelineShell {
  move(source: string, dest: string, options: { __internal: true }): Promise<void>;
  copy(
    source: string,
    dest: string,
    options: { preserve?: boolean; noClobber?: boolean; __internal: true }
  ): Promise<void>;
  remove(
    path: string,
    options: { recursive: boolean; force?: boolean; trash?: boolean; __internal: true }
  ): Promise<void>;
}

export class FilePipeline extends Pipeline<string, string> {
  constructor(shellInstance: unknown, options: PipelineOptions = {}) {
    super(shellInstance, options);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- protected API kept for subclasses
  protected get shell(): any {
    return this.shellInstance;
  }

  private get ops(): PipelineShell {
    return this.shell as PipelineShell;
  }

  public find(pattern: string): FilePipeline {
    const matcher = createPathMatcher(pattern);
    return this.filter((path) => {
      // Extract filename from full path for matching
      const filename = path.split(/[/\\]/).pop() || path;
      return matcher(filename);
    }, `find-${pattern}`) as FilePipeline;
  }

  /** Keep files whose size is within [minSize, maxSize] bytes. Also accepts `{ min, max }`. */
  public filterBySize(
    minSize?: number | { min?: number; max?: number },
    maxSize?: number
  ): FilePipeline {
    const range: { min?: number; max?: number } =
      typeof minSize === 'object' && minSize !== null ? minSize : { min: minSize, max: maxSize };
    return this.filter(async (path: string) => {
      try {
        const info = await getFileInfo(path);
        if (range.min !== undefined && info.size < range.min) return false;
        if (range.max !== undefined && info.size > range.max) return false;
        return true;
      } catch {
        return false;
      }
    }, 'filterBySize') as FilePipeline;
  }

  // eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents -- the literals document the accepted type names
  public filterByType(type: 'file' | 'directory' | 'symlink' | string[] | string): FilePipeline {
    return this.filter(
      async (path: string) => {
        try {
          const info = await getFileInfo(path);

          // Handle array of extensions
          if (Array.isArray(type)) {
            if (!info.isFile) return false;
            const filename = path.split(/[/\\]/).pop() || '';
            const ext = filename.split('.').pop()?.toLowerCase() || '';
            return type.some((t) => t.toLowerCase() === ext);
          }

          // Handle single extension
          if (typeof type === 'string' && !['file', 'directory', 'symlink'].includes(type)) {
            if (!info.isFile) return false;
            const filename = path.split(/[/\\]/).pop() || '';
            const ext = filename.split('.').pop()?.toLowerCase() || '';
            return ext === type.toLowerCase();
          }

          // Handle standard file system types
          switch (type) {
            case 'file':
              return info.isFile;
            case 'directory':
              return info.isDirectory;
            case 'symlink':
              return info.isSymlink;
            default:
              return false;
          }
        } catch {
          return false;
        }
      },
      `filterBy-${Array.isArray(type) ? type.join(',') : type}`
    ) as FilePipeline;
  }

  public filterByAge(olderThan?: Date, newerThan?: Date): FilePipeline {
    return this.filter(async (path: string) => {
      try {
        const info = await getFileInfo(path);
        if (olderThan && info.mtime > olderThan) return false;
        if (newerThan && info.mtime < newerThan) return false;
        return true;
      } catch {
        return false;
      }
    }, 'filterByAge') as FilePipeline;
  }

  public rename(fn: (filename: string) => string): FilePipeline {
    return this.transform(async (path: string) => {
      const resolvedPath = resolvePath(path);
      const info = await getFileInfo(resolvedPath);

      if (!info.isFile) return path;

      const parts = resolvedPath.split(/[\\/]/);
      const filename = parts[parts.length - 1]!;
      const newFilename = fn(filename);

      if (newFilename !== filename) {
        parts[parts.length - 1] = newFilename;
        const newPath = parts.join(process.platform === 'win32' ? '\\' : '/');

        // Actually rename the file with __internal flag to ensure errors are thrown
        await this.ops.move(resolvedPath, newPath, { __internal: true });
        return newPath;
      }

      return path;
    }, 'rename') as FilePipeline;
  }

  public moveTo(destination: string): FilePipeline {
    return this.transform(async (path: string) => {
      const resolvedDest = resolvePath(destination);
      const filename = path.split(/[/\\]/).pop() || '';
      const destPath = joinPaths(resolvedDest, filename);
      await mkdir(resolvedDest, { recursive: true });
      // __internal: errors must reject the pipeline even when the shell is non-fatal.
      await this.ops.move(path, destPath, { __internal: true });
      return destPath;
    }, `moveTo-${destination}`) as FilePipeline;
  }

  public copyTo(
    destination: string,
    options?: { preserve?: boolean; noClobber?: boolean }
  ): FilePipeline {
    return this.transform(async (path: string) => {
      const resolvedDest = resolvePath(destination);
      const filename = path.split(/[/\\]/).pop() || '';
      const destPath = joinPaths(resolvedDest, filename);
      await mkdir(resolvedDest, { recursive: true });
      // Pass __internal flag to ensure errors are thrown
      await this.ops.copy(path, destPath, { ...options, __internal: true });
      return destPath; // Return new path after copy
    }, `copyTo-${destination}`) as FilePipeline;
  }

  public remove(options?: { force?: boolean; trash?: boolean }): FilePipeline {
    return this.transform(async (path: string) => {
      await this.ops.remove(path, { recursive: true, ...options, __internal: true });
      return path;
    }, 'remove') as FilePipeline;
  }

  /**
   * Gzip each file to `<path>.gz` (streaming; the original is kept) and pass the
   * compressed path on. Only `'gzip'` is supported; `'zip'` throws, since zip
   * archives cannot be produced without a dependency.
   */
  public compress(algorithm: 'gzip' | 'zip' = 'gzip'): FilePipeline {
    return this.transform(async (path: string) => {
      if (algorithm !== 'gzip') {
        throw new ShellError(
          `Compression algorithm '${algorithm}' is not supported (only 'gzip')`,
          'INVALID_OPERATION',
          'compress',
          path
        );
      }
      const source = resolvePath(path);
      const compressedPath = `${source}.gz`;
      try {
        await streamPipeline(
          createReadStream(source),
          createGzip(),
          createWriteStream(compressedPath)
        );
      } catch (error) {
        throw ShellError.fromNodeError(error as NodeJS.ErrnoException, 'compress', source);
      }
      return compressedPath;
    }, `compress-${algorithm}`) as FilePipeline;
  }

  /**
   * Add the files matching a glob pattern to the pipeline input (resolved when
   * `execute()` runs), e.g.
   * `shell.filePipeline().glob('src/**\/*.ts').filterBySize(100).execute()`.
   * Matched paths are absolute.
   */
  public glob(
    pattern: string | readonly string[],
    options: Omit<GlobOptions, 'absolute'> = {}
  ): FilePipeline {
    this.globSources.push({ pattern, options });
    return this;
  }

  private readonly globSources: {
    pattern: string | readonly string[];
    options: Omit<GlobOptions, 'absolute'>;
  }[] = [];

  /**
   * Run the pipeline. Paths matched by `glob()` sources are appended to `input`
   * (which may be omitted when the pipeline has a glob source).
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- public API: step outputs are untyped
  public override async execute(input?: string[] | string): Promise<any[]> {
    const given = input === undefined ? [] : Array.isArray(input) ? input : [input];
    const found: string[] = [];
    for (const source of this.globSources) {
      found.push(...(await glob(source.pattern, { ...source.options, absolute: true })));
    }
    return await super.execute([...given, ...found]);
  }

  public getInfo(): Pipeline<FileInfo, string> {
    return this.map(async (path: string) => {
      return await getFileInfo(path);
    }, 'getInfo');
  }
}

export class TextPipeline extends Pipeline<string, string> {
  constructor(shellInstance: unknown, options: PipelineOptions = {}) {
    super(shellInstance, options);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- protected API kept for subclasses
  protected get shell(): any {
    return this.shellInstance;
  }

  // Override execute to handle text operations on the entire input array
  public override async execute(input: string[] | string): Promise<string[]> {
    const inputs = Array.isArray(input) ? input : [input];

    if (this.options.dryRun) {
      this.emit('dryRun', {
        steps: this.steps.map((s) => s.name),
        inputs: inputs.length,
        options: this.options,
      });
      return inputs;
    }

    // For text operations, process the entire array as one unit
    let currentData: string[] = inputs;
    for (const step of this.steps) step.reset?.();

    let hasSingleWrappingTransform = false;

    for (const step of this.steps) {
      if (step.type === 'transform') {
        // Transform steps in TextPipeline process the entire array at once
        const result = await step.execute(currentData);

        // Check if this is a wrapping transform that returns [value]
        if (Array.isArray(result) && result.length === 1) {
          // This is a wrapping transform step - unwrap for processing
          currentData = (result as unknown[])[0] as string[];
          // Track if this is the only operation
          if (this.steps.length === 1) {
            hasSingleWrappingTransform = true;
          }
        } else {
          currentData = result as string[];
        }
      } else if (step.type === 'filter') {
        // Predicates may be async: await them instead of treating the Promise as truthy.
        const keep = await Promise.all(
          currentData.map((item) => Promise.resolve(step.execute(item)))
        );
        currentData = currentData.filter((_, i) => Boolean(keep[i]));
      } else if (step.type === 'map') {
        const results = await Promise.all(currentData.map((item) => step.execute(item)));
        currentData = results as string[];
      }
    }

    // Only wrap if there's a single wrapping transform and no other operations
    return hasSingleWrappingTransform ? ([currentData] as unknown as string[]) : currentData;
  }

  public grep(
    pattern: string | RegExp,
    options?: { ignoreCase?: boolean; invert?: boolean }
  ): TextPipeline {
    const regex =
      typeof pattern === 'string'
        ? new RegExp(pattern, options?.ignoreCase ? 'i' : '')
        : statelessRegex(pattern, options?.ignoreCase ? 'i' : '');

    return this.filter((line: string) => {
      const matches = regex.test(line);
      return options?.invert ? !matches : matches;
    }, `grep-${pattern}`) as TextPipeline;
  }

  /** Replaces in each line; a string pattern replaces every match on the line. */
  public sed(pattern: string | RegExp, replacement: string): TextPipeline {
    const regex = typeof pattern === 'string' ? new RegExp(pattern, 'g') : pattern;

    return this.map((line: string) => {
      return line.replace(regex, replacement);
    }, `sed-${pattern}`) as TextPipeline;
  }

  public head(lines: number): TextPipeline {
    // Create a special step that processes the entire input at once
    const step = {
      name: `head-${lines}`,
      type: 'transform' as const,
      execute: (input: string[]) => [input.slice(0, lines)],
    };

    const newPipeline = new TextPipeline(this.shellInstance, this.options);
    newPipeline.steps = [...this.steps, step];
    return newPipeline;
  }

  public tail(lines: number): TextPipeline {
    // Create a special step that processes the entire input at once
    const step = {
      name: `tail-${lines}`,
      type: 'transform' as const,
      execute: (input: string[]) => [input.slice(-lines)],
    };

    const newPipeline = new TextPipeline(this.shellInstance, this.options);
    newPipeline.steps = [...this.steps, step];
    return newPipeline;
  }

  public sort(options?: {
    numeric?: boolean;
    reverse?: boolean;
    ignoreCase?: boolean;
  }): TextPipeline {
    const step = {
      name: 'sort',
      type: 'transform' as const,
      execute: (input: string[]) => {
        const lines = [...input]; // Don't mutate original

        lines.sort((a, b) => {
          let result: number;

          if (options?.numeric) {
            result = parseFloat(a) - parseFloat(b);
          } else {
            if (options?.ignoreCase) {
              result = a.toLowerCase().localeCompare(b.toLowerCase());
            } else {
              // Use default string comparison for consistency with JavaScript's default sort
              result = a < b ? -1 : a > b ? 1 : 0;
            }
          }

          return options?.reverse ? -result : result;
        });

        return [lines];
      },
    };

    const newPipeline = new TextPipeline(this.shellInstance, this.options);
    newPipeline.steps = [...this.steps, step];
    return newPipeline;
  }

  public unique(): TextPipeline {
    // The "seen" set is reset at the start of every execute(); a set shared across
    // runs made a reused pipeline drop every line on its second execution.
    let seen = new Set<string>();
    const step: FilterStep<string> & { reset(): void } = {
      type: 'filter',
      name: 'unique',
      reset: () => {
        seen = new Set<string>();
      },
      execute: (line: string) => {
        if (seen.has(line)) {
          return false;
        }
        seen.add(line);
        return true;
      },
    };

    this.steps.push(step);
    return this;
  }

  public count(): Pipeline<number, string> {
    const step = {
      name: 'count',
      type: 'transform' as const,
      execute: (input: string[]) => [input.length],
    };

    const newPipeline = new TextPipeline(this.shellInstance, this.options);
    newPipeline.steps = [...this.steps, step];
    return newPipeline as unknown as Pipeline<number, string>;
  }

  public join(separator = '\n'): Pipeline<string, string> {
    const step = {
      name: 'join',
      type: 'transform' as const,
      execute: (input: string[]) => [input.join(separator)],
    };

    const newPipeline = new TextPipeline(this.shellInstance, this.options);
    newPipeline.steps = [...this.steps, step];
    return newPipeline;
  }
}
