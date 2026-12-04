import { open, readFile, writeFile } from 'fs/promises';
import { createReadStream } from 'fs';
import { createInterface } from 'readline';
import type { GrepOptions } from './types.js';
import { ShellError } from './errors.js';
import { resolvePath, validatePath, pathExists, getFileInfo } from './utils.js';

export interface SedOptions {
  readonly inPlace?: boolean;
  readonly backup?: string;
  /**
   * Replace every match of a string pattern in the file instead of only the first match
   * in the whole file (not per line, unlike GNU sed). Ignored for a `RegExp` pattern,
   * whose own flags decide.
   */
  readonly global?: boolean;
}

export interface SortOptions {
  readonly numeric?: boolean;
  readonly reverse?: boolean;
  readonly unique?: boolean;
  readonly ignoreCase?: boolean;
  readonly randomize?: boolean;
  readonly compareFn?: (a: string, b: string) => number;
}

export interface HeadTailOptions {
  readonly lines?: number;
  readonly bytes?: number;
  readonly quiet?: boolean;
  readonly verbose?: boolean;
}

/**
 * Options for `uniq()`. Duplicates are counted over the whole input, not only between
 * adjacent lines as in GNU uniq.
 */
export interface UniqOptions {
  readonly count?: boolean;
  readonly repeated?: boolean;
  readonly unique?: boolean;
  readonly ignoreCase?: boolean;
  readonly skipFields?: number;
  readonly skipChars?: number;
}

/**
 * Copy of `regex` without the stateful `g`/`y` flags. RegExp#test() on a global
 * regex advances `lastIndex`, which made every other matching line be skipped.
 */
export function statelessRegex(regex: RegExp, extraFlags = ''): RegExp {
  const flags = new Set((regex.flags + extraFlags).replace(/[gy]/g, ''));
  return new RegExp(regex.source, [...flags].join(''));
}

export class TextOperations {
  public async grep(
    pattern: string | RegExp,
    files: string | readonly string[],
    options: GrepOptions = {}
  ): Promise<string[]> {
    const fileList = (Array.isArray(files) ? files : [files]) as readonly string[];
    const results: string[] = [];

    const regex =
      typeof pattern === 'string'
        ? new RegExp(pattern, `${options.ignoreCase ? 'i' : ''}${options.multiline ? 'ms' : 'm'}`)
        : statelessRegex(pattern, options.ignoreCase ? 'i' : '');

    for (const file of fileList) {
      const resolvedFile = resolvePath(file);
      validatePath(resolvedFile, 'grep');

      if (!(await pathExists(resolvedFile))) {
        if (!options.count) {
          throw new ShellError(`File not found: ${resolvedFile}`, 'ENOENT', 'grep', resolvedFile);
        }
        continue;
      }

      // maxMatches is a total across all files, not a per-file limit.
      const remaining =
        options.maxMatches && !options.count ? options.maxMatches - results.length : undefined;
      const fileResults = await this.grepFile(
        resolvedFile,
        regex,
        remaining ? { ...options, maxMatches: remaining } : options
      );
      results.push(...fileResults);

      if (options.maxMatches && results.length >= options.maxMatches) {
        break;
      }
    }

    return results;
  }

  private async grepFile(file: string, regex: RegExp, options: GrepOptions): Promise<string[]> {
    const results: string[] = [];

    try {
      if (options.multiline) {
        // For multiline patterns, read entire file
        const content = await readFile(file, 'utf-8');
        const matches =
          content.match(new RegExp(regex.source, statelessRegex(regex).flags + 'g')) || [];

        if (options.count) {
          results.push(`${file}:${matches.length}`);
        } else {
          matches.forEach((match) => {
            const formatted = options.lineNumber ? `${file}:${match}` : match;
            results.push(options.invert ? '' : formatted);
          });
        }
      } else {
        // Line-by-line processing for memory efficiency
        const fileStream = createReadStream(file);
        const rl = createInterface({
          input: fileStream,
          crlfDelay: Infinity,
        });

        let lineNumber = 0;
        let matchCount = 0;

        for await (const line of rl) {
          lineNumber++;
          const isMatch = regex.test(line);

          if (options.invert ? !isMatch : isMatch) {
            matchCount++;

            if (!options.count) {
              let result = line;

              if (options.lineNumber) {
                result = `${file}:${lineNumber}:${line}`;
              }

              // Add context lines if requested
              if (options.context || options.beforeContext || options.afterContext) {
                // This would require more complex buffering - simplified for now
                result = `${file}:${lineNumber}:${line}`;
              }

              results.push(result);
            }

            if (options.maxMatches && matchCount >= options.maxMatches) {
              break;
            }
          }
        }

        if (options.count) {
          results.push(`${file}:${matchCount}`);
        }
      }
    } catch (error) {
      throw ShellError.fromNodeError(error as NodeJS.ErrnoException, 'grep', file);
    }

    return results;
  }

  /**
   * Replaces `pattern` in each file with one `String#replace` over the whole content (not
   * line by line like GNU sed). A string pattern is a regular expression without the `m`
   * flag (`^`/`$` match only at the start/end of the file) and replaces only the first match
   * in the file unless `global` is set. A `RegExp` pattern is used as given (`global` is
   * ignored). Returns the new contents, or `Modified: <file>` lines with `inPlace`.
   */
  public async sed(
    pattern: string | RegExp,
    replacement: string,
    files: string | readonly string[],
    options: SedOptions = {}
  ): Promise<string[]> {
    const fileList = (Array.isArray(files) ? files : [files]) as readonly string[];
    const results: string[] = [];

    const regex =
      typeof pattern === 'string' ? new RegExp(pattern, options.global ? 'g' : '') : pattern;

    for (const file of fileList) {
      const resolvedFile = resolvePath(file);
      validatePath(resolvedFile, 'sed');

      if (!(await pathExists(resolvedFile))) {
        throw new ShellError(`File not found: ${resolvedFile}`, 'ENOENT', 'sed', resolvedFile);
      }

      try {
        const content = await readFile(resolvedFile, 'utf-8');
        const modifiedContent = content.replace(regex, replacement);

        if (options.inPlace) {
          // Create backup if requested
          if (options.backup) {
            const backupFile = `${resolvedFile}${options.backup}`;
            await writeFile(backupFile, content);
          }

          await writeFile(resolvedFile, modifiedContent);
          results.push(`Modified: ${resolvedFile}`);
        } else {
          results.push(modifiedContent);
        }
      } catch (error) {
        throw ShellError.fromNodeError(error as NodeJS.ErrnoException, 'sed', resolvedFile);
      }
    }

    return results;
  }

  public async head(file: string, options: HeadTailOptions = {}): Promise<string[]> {
    const resolvedFile = resolvePath(file);
    validatePath(resolvedFile, 'head');

    if (!(await pathExists(resolvedFile))) {
      throw new ShellError(`File not found: ${resolvedFile}`, 'ENOENT', 'head', resolvedFile);
    }

    const lines = options.lines ?? 10;
    const results: string[] = [];

    try {
      if (options.bytes) {
        return [(await readRange(resolvedFile, 0, options.bytes)).toString('utf-8')];
      }

      const fileStream = createReadStream(resolvedFile);
      const rl = createInterface({
        input: fileStream,
        crlfDelay: Infinity,
      });

      let count = 0;
      if (lines > 0) {
        for await (const line of rl) {
          results.push(line);
          count++;
          if (count >= lines) break;
        }
      }
      rl.close();
      fileStream.destroy();
    } catch (error) {
      throw ShellError.fromNodeError(error as NodeJS.ErrnoException, 'head', resolvedFile);
    }

    return results;
  }

  public async tail(file: string, options: HeadTailOptions = {}): Promise<string[]> {
    const resolvedFile = resolvePath(file);
    validatePath(resolvedFile, 'tail');

    if (!(await pathExists(resolvedFile))) {
      throw new ShellError(`File not found: ${resolvedFile}`, 'ENOENT', 'tail', resolvedFile);
    }

    const lines = options.lines ?? 10;

    try {
      const fileInfo = await getFileInfo(resolvedFile);

      if (options.bytes) {
        const start = Math.max(0, fileInfo.size - options.bytes);
        return [(await readRange(resolvedFile, start, fileInfo.size - start)).toString('utf-8')];
      }

      return await tailLines(resolvedFile, fileInfo.size, lines);
    } catch (error) {
      throw ShellError.fromNodeError(error as NodeJS.ErrnoException, 'tail', resolvedFile);
    }
  }

  public async sort(input: string[] | string, options: SortOptions = {}): Promise<string[]> {
    let lines: string[];

    if (typeof input === 'string') {
      const resolvedFile = resolvePath(input);
      validatePath(resolvedFile, 'sort');

      if (!(await pathExists(resolvedFile))) {
        throw new ShellError(`File not found: ${resolvedFile}`, 'ENOENT', 'sort', resolvedFile);
      }

      try {
        const content = await readFile(resolvedFile, 'utf-8');
        lines = splitLines(content).filter((line) => line.length > 0);
      } catch (error) {
        throw ShellError.fromNodeError(error as NodeJS.ErrnoException, 'sort', resolvedFile);
      }
    } else {
      lines = [...input];
    }

    if (options.randomize) {
      // Fisher-Yates shuffle
      for (let i = lines.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [lines[i], lines[j]] = [lines[j]!, lines[i]!];
      }
      return lines;
    }

    let compareFn = options.compareFn;

    if (!compareFn) {
      if (options.numeric) {
        compareFn = (a: string, b: string): number => {
          const numA = parseFloat(a);
          const numB = parseFloat(b);
          return numA - numB;
        };
      } else {
        compareFn = (a: string, b: string): number => {
          const strA = options.ignoreCase ? a.toLowerCase() : a;
          const strB = options.ignoreCase ? b.toLowerCase() : b;
          // Use simple string comparison for ASCII ordering
          if (strA < strB) return -1;
          if (strA > strB) return 1;
          return 0;
        };
      }
    }

    lines.sort(compareFn);

    if (options.reverse) {
      lines.reverse();
    }

    if (options.unique) {
      lines = [...new Set(lines)];
    }

    return lines;
  }

  /**
   * Removes repeated lines from a file (path) or an array of lines. Unlike GNU uniq, every
   * repeat is removed, not only adjacent ones (`a, b, a` gives `a, b`): lines keep the order
   * of their first occurrence, and `count`, `repeated` and `unique` use the total count.
   */
  public async uniq(input: string[] | string, options: UniqOptions = {}): Promise<string[]> {
    let lines: string[];

    if (typeof input === 'string') {
      const resolvedFile = resolvePath(input);
      validatePath(resolvedFile, 'uniq');

      if (!(await pathExists(resolvedFile))) {
        throw new ShellError(`File not found: ${resolvedFile}`, 'ENOENT', 'uniq', resolvedFile);
      }

      try {
        const content = await readFile(resolvedFile, 'utf-8');
        lines = splitLines(content);
      } catch (error) {
        throw ShellError.fromNodeError(error as NodeJS.ErrnoException, 'uniq', resolvedFile);
      }
    } else {
      lines = [...input];
    }

    const processLine = (line: string): string => {
      let processed = line;

      if (options.skipFields) {
        const fields = processed.split(/\s+/);
        processed = fields.slice(options.skipFields).join(' ');
      }

      if (options.skipChars) {
        processed = processed.substring(options.skipChars);
      }

      if (options.ignoreCase) {
        processed = processed.toLowerCase();
      }

      return processed;
    };

    const results: string[] = [];
    const counts = new Map<string, { original: string; count: number }>();

    for (const line of lines) {
      const key = processLine(line);
      const existing = counts.get(key);

      if (existing) {
        existing.count++;
      } else {
        counts.set(key, { original: line, count: 1 });
      }
    }

    for (const [_, { original, count }] of counts) {
      const include =
        (!options.repeated && !options.unique) ||
        (options.repeated && count > 1) ||
        (options.unique && count === 1);

      if (include) {
        if (options.count) {
          results.push(`${count} ${original}`);
        } else {
          results.push(original);
        }
      }
    }

    return results;
  }

  public async wc(
    files: string | readonly string[]
  ): Promise<{ lines: number; words: number; chars: number; bytes: number; file: string }[]> {
    const fileList = (Array.isArray(files) ? files : [files]) as readonly string[];
    const results: { lines: number; words: number; chars: number; bytes: number; file: string }[] =
      [];

    for (const file of fileList) {
      const resolvedFile = resolvePath(file);
      validatePath(resolvedFile, 'wc');

      if (!(await pathExists(resolvedFile))) {
        throw new ShellError(`File not found: ${resolvedFile}`, 'ENOENT', 'wc', resolvedFile);
      }

      try {
        const content = await readFile(resolvedFile, 'utf-8');
        const bytes = Buffer.byteLength(content, 'utf-8');
        const lines =
          content.length === 0 ? 0 : content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
        const words = content.split(/\s+/).filter((word) => word.length > 0).length;
        const chars = content.length;

        results.push({
          lines,
          words,
          chars,
          bytes,
          file: resolvedFile,
        });
      } catch (error) {
        throw ShellError.fromNodeError(error as NodeJS.ErrnoException, 'wc', resolvedFile);
      }
    }

    return results;
  }

  public cut(
    input: string,
    options: {
      readonly fields?: string;
      readonly characters?: string;
      readonly delimiter?: string;
      readonly outputDelimiter?: string;
    } = {}
  ): string[] {
    const lines = input.split('\n');
    const delimiter = options.delimiter ?? '\t';
    const outputDelimiter = options.outputDelimiter ?? delimiter;
    const results: string[] = [];

    for (const line of lines) {
      if (options.fields) {
        const fields = line.split(delimiter);
        const selectedFields: string[] = [];

        // BUG-013 FIX: Parse field selection (e.g., "1,3-5,7") with validation
        const ranges = options.fields.split(',');
        for (const range of ranges) {
          if (range.includes('-')) {
            const parts = range.split('-');
            const start = parseInt(parts[0] ?? '', 10) - 1;
            const end = parseInt(parts[1] ?? '', 10) - 1;

            // Validate parsed numbers
            if (isNaN(start) || isNaN(end)) {
              continue; // Skip invalid ranges
            }

            for (let i = start; i <= end && i < fields.length; i++) {
              if (i >= 0) selectedFields.push(fields[i]!);
            }
          } else {
            const index = parseInt(range, 10) - 1;
            // Validate parsed number
            if (!isNaN(index) && index >= 0 && index < fields.length) {
              selectedFields.push(fields[index]!);
            }
          }
        }

        results.push(selectedFields.join(outputDelimiter));
      } else if (options.characters) {
        // Parse character selection (e.g., "1,3-5,7")
        const selectedChars: string[] = [];
        const ranges = options.characters.split(',');

        for (const range of ranges) {
          if (range.includes('-')) {
            // BUG-013 FIX: Validate range parsing
            const parts = range.split('-');
            const start = parseInt(parts[0] ?? '', 10) - 1;
            const end = parseInt(parts[1] ?? '', 10) - 1;

            // Validate parsed numbers
            if (isNaN(start) || isNaN(end)) {
              continue; // Skip invalid ranges
            }

            for (let i = start; i <= end && i < line.length; i++) {
              if (i >= 0) selectedChars.push(line[i]!);
            }
          } else {
            const index = parseInt(range, 10) - 1;
            // Validate parsed number
            if (!isNaN(index) && index >= 0 && index < line.length) {
              selectedChars.push(line[index]!);
            }
          }
        }

        results.push(selectedChars.join(''));
      } else {
        results.push(line);
      }
    }

    return results;
  }
}

/**
 * Lines of a file's content, like head()/tail() read them: `\n` or `\r\n`
 * separated, and a final line break ends the last line instead of adding an empty one.
 */
function splitLines(content: string): string[] {
  if (content === '') return [];
  const text = content.endsWith('\n') ? content.slice(0, -1) : content;
  return text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
}

/** Read `length` bytes starting at `position` without loading the whole file. */
async function readRange(file: string, position: number, length: number): Promise<Buffer> {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(Math.max(0, length));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        buffer.length - offset,
        position + offset
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

/**
 * Last `count` lines of a file, reading backwards in chunks so large files are not
 * loaded into memory. A trailing newline terminates the last line; it does not
 * start an extra empty one (`tail -n 2` of "a\nb\nc\n" is ["b", "c"]).
 */
async function tailLines(file: string, size: number, count: number): Promise<string[]> {
  if (count <= 0 || size === 0) return [];
  const chunkSize = 64 * 1024;
  const chunks: Buffer[] = [];
  let position = size;
  let newlines = 0;

  while (position > 0 && newlines <= count) {
    const start = Math.max(0, position - chunkSize);
    const chunk = await readRange(file, start, position - start);
    chunks.unshift(chunk);
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] === 0x0a) newlines++;
    }
    position = start;
  }

  let text = Buffer.concat(chunks).toString('utf-8');
  if (text.endsWith('\n')) text = text.slice(0, -1);
  const lines = text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  return lines.slice(-count);
}
