/**
 * Glob matching and directory walking for @oxog/shell-core.
 *
 * Matching works segment by segment without building one large regular
 * expression, so patterns such as `*a*a*a*a*b` or `** /** /** /x` cannot cause
 * catastrophic backtracking: a segment match is O(pattern × text) and the
 * `**` handling is memoised over (pattern segment, path segment) pairs.
 *
 * Supported syntax: `*` (any characters except `/`), `?` (one character except
 * `/`), `**` as a whole segment (zero or more directories) and `{a,b}` brace
 * alternatives. Other characters, including `[`, `(` and `+`, match literally.
 */
import { readdir, realpath, stat } from 'fs/promises';
import { isAbsolute, join, relative, resolve } from 'path';

/** Upper bound on alternatives produced by brace expansion (`{a,b}{c,d}` = 4). */
const MAX_BRACE_EXPANSIONS = 1024;

export interface PathMatcherOptions {
  /** Case-insensitive matching (default: false). */
  readonly nocase?: boolean;
}

export interface GlobOptions {
  /** Directory the pattern is relative to (default: `process.cwd()`). */
  readonly cwd?: string;
  /** Let wildcards match names starting with `.` (default: false). */
  readonly dot?: boolean;
  /** Return absolute paths instead of paths relative to `cwd` (default: false). */
  readonly absolute?: boolean;
  /** Only return files, not directories (default: true). */
  readonly onlyFiles?: boolean;
  /** Descend into symlinked directories (default: false). Cycles are detected and skipped. */
  readonly followSymlinks?: boolean;
  /** Patterns (relative to `cwd`) to exclude, e.g. `['node_modules/**']`. */
  readonly ignore?: string | readonly string[];
  /** Case-insensitive matching (default: false). */
  readonly nocase?: boolean;
}

function toSlashes(path: string): string {
  return path.replace(/\\/g, '/');
}

/** Expand `{a,b}` alternatives. Unbalanced braces are treated literally. */
export function expandBraces(pattern: string): string[] {
  const results: string[] = [];
  const queue = [pattern];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const open = findBraceGroup(current);
    if (!open) {
      results.push(current);
    } else {
      const { start, end, options } = open;
      for (const option of options) {
        queue.push(current.slice(0, start) + option + current.slice(end + 1));
      }
    }
    if (results.length + queue.length > MAX_BRACE_EXPANSIONS) {
      throw new RangeError(
        `Brace expansion of "${pattern}" exceeds ${MAX_BRACE_EXPANSIONS} alternatives`
      );
    }
  }

  return results;
}

function findBraceGroup(
  pattern: string
): { start: number; end: number; options: string[] } | undefined {
  for (let start = 0; start < pattern.length; start++) {
    if (pattern[start] !== '{') continue;
    let depth = 0;
    const commas: number[] = [];
    for (let i = start; i < pattern.length; i++) {
      const ch = pattern[i];
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          if (commas.length === 0) break; // `{x}` is literal
          const bounds = [start, ...commas, i];
          const options: string[] = [];
          for (let k = 0; k < bounds.length - 1; k++) {
            options.push(pattern.slice(bounds[k]! + 1, bounds[k + 1]));
          }
          return { start, end: i, options };
        }
      } else if (ch === ',' && depth === 1) {
        commas.push(i);
      }
    }
  }
  return undefined;
}

/**
 * Wildcard match of a single path segment (`*` and `?`). Classic two-pointer
 * algorithm with a single backtrack point: O(pattern × text) worst case.
 */
function matchSegment(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let starP = -1;
  let starT = 0;

  while (t < text.length) {
    const pc = pattern[p];
    if (pc === '*') {
      starP = p++;
      starT = t;
    } else if (p < pattern.length && (pc === '?' || pc === text[t])) {
      p++;
      t++;
    } else if (starP !== -1) {
      p = starP + 1;
      t = ++starT;
    } else {
      return false;
    }
  }

  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

function splitPattern(pattern: string): string[] {
  let normalized = toSlashes(pattern).replace(/\/+/g, '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  const segments = normalized.split('/');
  // A trailing slash does not add an empty segment that must match.
  if (segments.length > 1 && segments[segments.length - 1] === '') segments.pop();
  // Collapse runs of `**`; they are equivalent to a single `**`.
  return (
    segments
      .filter((segment, i) => !(segment === '**' && segments[i - 1] === '**'))
      // A `**` that is not a whole segment behaves like `*`.
      .map((segment) =>
        segment !== '**' && segment.includes('**') ? segment.replace(/\*{2,}/g, '*') : segment
      )
  );
}

/**
 * @param dot - Let `*`, `?` and `**` match names starting with `.`. When false, a
 *   hidden path segment only matches a pattern segment that itself starts with `.`.
 */
function matchSegments(
  patternSegments: readonly string[],
  pathSegments: readonly string[],
  dot = true
): boolean {
  const memo = new Map<number, boolean>();
  const width = pathSegments.length + 1;

  const visit = (pi: number, si: number): boolean => {
    const key = pi * width + si;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    let result: boolean;
    if (pi === patternSegments.length) {
      result = si === pathSegments.length;
    } else if (patternSegments[pi] === '**') {
      // Zero segments, or consume one (never a hidden one without `dot`) and stay on `**`.
      result =
        visit(pi + 1, si) ||
        (si < pathSegments.length &&
          (dot || !pathSegments[si]!.startsWith('.')) &&
          visit(pi, si + 1));
    } else {
      result =
        si < pathSegments.length &&
        (dot || !pathSegments[si]!.startsWith('.') || patternSegments[pi]!.startsWith('.')) &&
        matchSegment(patternSegments[pi]!, pathSegments[si]!) &&
        visit(pi + 1, si + 1);
    }

    memo.set(key, result);
    return result;
  };

  return visit(0, 0);
}

/** Compile glob pattern(s) into a predicate over `/`- or `\`-separated paths. */
export function compileGlob(
  patterns: string | readonly string[],
  options: PathMatcherOptions = {}
): (path: string) => boolean {
  return compileMatcher(patterns, options, true);
}

function compileMatcher(
  patterns: string | readonly string[],
  options: PathMatcherOptions,
  dot: boolean
): (path: string) => boolean {
  const list = (Array.isArray(patterns) ? patterns : [patterns]) as readonly string[];
  const fold = (value: string): string => (options.nocase ? value.toLowerCase() : value);
  const compiled = list
    .flatMap((pattern) => expandBraces(pattern))
    .map((pattern) => splitPattern(fold(pattern)));

  if (compiled.length === 0) {
    return () => false;
  }

  return (path: string): boolean => {
    let normalized = fold(toSlashes(path)).replace(/\/+/g, '/');
    while (normalized.startsWith('./')) normalized = normalized.slice(2);
    if (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1);
    const segments = normalized.split('/');
    return compiled.some((patternSegments) => matchSegments(patternSegments, segments, dot));
  };
}

function hasMagic(segment: string): boolean {
  return /[*?{]/.test(segment);
}

/**
 * Find paths matching a glob pattern by walking the filesystem.
 *
 * - Symlinked directories are not descended into unless `followSymlinks` is set;
 *   when it is, directory cycles are detected (by real path) and skipped.
 * - Names starting with `.` are only matched when `dot: true` or when the pattern
 *   segment itself starts with `.`.
 * - Results use `/` separators and are sorted.
 */
export async function glob(
  patterns: string | readonly string[],
  options: GlobOptions = {}
): Promise<string[]> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const onlyFiles = options.onlyFiles ?? true;
  const list = (Array.isArray(patterns) ? patterns : [patterns]) as readonly string[];
  const ignore = options.ignore
    ? compileGlob(options.ignore, { nocase: options.nocase })
    : undefined;
  const results = new Set<string>();

  for (const expanded of list.flatMap((pattern) => expandBraces(pattern))) {
    const absolutePattern = isAbsolute(expanded);
    const segments = splitPattern(absolutePattern ? expanded : toSlashes(expanded));
    // Hidden names are matched per segment: `**/.env` does not search inside `.git`.
    const matcher = compileMatcher(expanded, { nocase: options.nocase }, options.dot === true);
    const allowDot =
      options.dot === true ||
      segments.some((segment) => segment.startsWith('.') && segment !== '.' && segment !== '..');

    // Walk from the longest literal prefix of the pattern.
    let prefixLength = 0;
    while (
      prefixLength < segments.length - 1 &&
      !hasMagic(segments[prefixLength]!) &&
      segments[prefixLength] !== '**'
    ) {
      prefixLength++;
    }
    const prefix = segments.slice(0, prefixLength).join('/');
    const base = absolutePattern ? prefix || '/' : join(cwd, prefix);
    const maxDepth = segments.includes('**') ? Infinity : segments.length - prefixLength;

    const report = (absolutePath: string, isDirectory: boolean): void => {
      if (onlyFiles && isDirectory) return;
      const relativePath = toSlashes(relative(cwd, absolutePath));
      const candidate = absolutePattern ? toSlashes(absolutePath) : relativePath;
      if (!matcher(candidate)) return;
      if (ignore && ignore(relativePath)) return;
      results.add(options.absolute || absolutePattern ? toSlashes(absolutePath) : relativePath);
    };

    // Pattern without wildcards: just check existence.
    if (!segments.some((segment) => hasMagic(segment) || segment === '**')) {
      const target = absolutePattern ? expanded : join(cwd, expanded);
      try {
        const info = await stat(target);
        report(target, info.isDirectory());
      } catch {
        // no match
      }
      continue;
    }

    const walk = async (
      dir: string,
      depth: number,
      ancestors: ReadonlySet<string>
    ): Promise<void> => {
      if (depth >= maxDepth) return;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return; // unreadable or vanished directory: nothing to match
      }

      for (const entry of entries) {
        if (!allowDot && entry.name.startsWith('.')) continue;
        const entryPath = join(dir, entry.name);
        let isDirectory = entry.isDirectory();
        let descend = isDirectory;

        if (entry.isSymbolicLink()) {
          try {
            const info = await stat(entryPath);
            isDirectory = info.isDirectory();
          } catch {
            isDirectory = false; // dangling link
          }
          descend = false;
          if (isDirectory && options.followSymlinks) {
            const real = await realpath(entryPath).catch(() => undefined);
            descend = real !== undefined && !ancestors.has(real);
          }
        }

        report(entryPath, isDirectory);

        if (descend) {
          const real = await realpath(entryPath).catch(() => entryPath);
          await walk(entryPath, depth + 1, new Set(ancestors).add(real));
        }
      }
    };

    const realBase = await realpath(base).catch(() => undefined);
    if (realBase !== undefined) {
      await walk(base, 0, new Set([realBase]));
    }
  }

  return [...results].sort();
}
