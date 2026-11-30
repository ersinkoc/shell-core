import { 
  copyFile, 
  mkdir as fsMkdir, 
  readdir, 
  unlink, 
  rmdir, 
  rename, 
  utimes, 
  chmod,
  writeFile,
  symlink,
  readlink,
  realpath,
  stat as fsStat
} from 'fs/promises';
import type { Stats } from 'fs';
import { homedir } from 'os';
import { createReadStream, createWriteStream } from 'fs';
import { pipeline } from 'stream/promises';
import { basename, join, parse, resolve as resolveNative } from 'path';
import type { 
  CopyOptions, 
  MoveOptions, 
  RemoveOptions, 
  MkdirOptions, 
  TouchOptions
} from './types.js';
import { ShellError, withRetry } from './errors.js';
import { 
  resolvePath, 
  validatePath, 
  pathExists, 
  getFileInfo, 
  isSubpath,
  getParentDir,
  isWindows
} from './utils.js';

/** Strip trailing path separators (but keep a filesystem root such as `/` or `C:/`). */
function stripTrailingSeparators(path: string): string {
  const root = parse(path).root;
  let result = path;
  while (result.length > root.length && /[\\/]$/.test(result)) {
    result = result.slice(0, -1);
  }
  return result;
}

function samePath(a: string, b: string): boolean {
  const left = resolveNative(a);
  const right = resolveNative(b);
  return isWindows() ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * Refuse to remove targets whose loss is almost always a bug: the filesystem root,
 * the user's home directory, and the current working directory or any of its
 * ancestors (`rm -rf .`, `rm -rf ..`). Use `fs.rm` directly if you really mean it.
 */
function assertSafeRemoveTarget(path: string): void {
  const target = resolveNative(path);
  const reason =
    samePath(target, parse(target).root) ? 'the filesystem root' :
    samePath(target, homedir()) ? 'the home directory' :
    samePath(target, process.cwd()) || isSubpath(target, process.cwd()) ? 'the current working directory or one of its parents' :
    undefined;

  if (reason) {
    throw new ShellError(
      `Refusing to remove ${reason}: ${target}`,
      'INVALID_OPERATION',
      'remove',
      target
    );
  }
}

export class FileSystemOperations {
  public async copy(source: string, dest: string, options: CopyOptions = {}): Promise<void> {
    const resolvedSource = stripTrailingSeparators(resolvePath(source));
    let resolvedDest = stripTrailingSeparators(resolvePath(dest));
    
    validatePath(resolvedSource, 'copy');
    validatePath(resolvedDest, 'copy');
    
    // Prevent copying to subdirectory of source
    if (isSubpath(resolvedSource, resolvedDest)) {
      throw new ShellError(
        'Cannot copy a directory into itself',
        'INVALID_OPERATION',
        'copy',
        resolvedSource
      );
    }

    // Like `cp file dir`: a file copied onto an existing directory lands inside it.
    resolvedDest = await this.intoDirectory(resolvedSource, resolvedDest);
    
    const operation = async (): Promise<void> => {
      await this.copyImpl(resolvedSource, resolvedDest, options);
    };
    
    if (options.retry) {
      await withRetry(operation, options.retry, 'copy');
    } else {
      await operation();
    }
  }

  /**
   * When `source` is not a directory and `dest` is an existing directory, return
   * `dest/<basename(source)>` (cp/mv semantics); otherwise return `dest` unchanged.
   */
  private async intoDirectory(source: string, dest: string): Promise<string> {
    let destStats: Stats;
    let sourceStats: Stats;
    try {
      destStats = await fsStat(dest);
      sourceStats = await fsStat(source);
    } catch {
      return dest;
    }
    if (destStats.isDirectory() && !sourceStats.isDirectory()) {
      return join(dest, basename(source));
    }
    return dest;
  }

  private async copyImpl(source: string, dest: string, options: CopyOptions): Promise<void> {
    const sourceInfo = await getFileInfo(source, options.followSymlinks ?? true);
    
    if (!sourceInfo.isFile && !sourceInfo.isDirectory && !sourceInfo.isSymlink) {
      throw new ShellError(
        `Unsupported file type: ${source}`,
        'INVALID_OPERATION',
        'copy',
        source
      );
    }
    
    // Check if destination exists and handle noClobber option
    if (options.noClobber && await pathExists(dest)) {
      return;
    }
    
    // Handle update option
    if (options.update && await pathExists(dest)) {
      const destInfo = await getFileInfo(dest);
      if (destInfo.mtime >= sourceInfo.mtime) {
        return;
      }
    }
    
    if (sourceInfo.isDirectory) {
      if (!options.recursive) {
        throw new ShellError(
          'Cannot copy directory without recursive option',
          'EISDIR',
          'copy',
          source
        );
      }
      await this.copyDirectory(source, dest, options, new Set());
    } else if (sourceInfo.isSymlink && !options.followSymlinks) {
      await this.copySymlink(source, dest);
    } else {
      await this.copyFileWithProgress(source, dest, sourceInfo.size, options);
      await this.preserveAttributes(dest, sourceInfo, options);
    }
  }

  /**
   * Best-effort copy of timestamps and permission bits (`preserve: true`).
   * Failures (e.g. a filesystem without chmod support) do not fail the copy.
   */
  private async preserveAttributes(
    dest: string,
    sourceInfo: { atime: Date; mtime: Date; mode: number },
    options: CopyOptions
  ): Promise<void> {
    if (!options.preserve) return;
    try {
      await chmod(dest, sourceInfo.mode & 0o7777);
    } catch {
      // best effort
    }
    try {
      await utimes(dest, sourceInfo.atime, sourceInfo.mtime);
    } catch {
      // best effort
    }
  }

  private async copyDirectory(
    source: string,
    dest: string,
    options: CopyOptions,
    ancestors: Set<string>
  ): Promise<void> {
    // Detect symlink cycles when following links (a -> link -> a ...).
    const real = await realpath(source);
    if (ancestors.has(real)) {
      throw new ShellError(
        `Symbolic link cycle detected while copying: ${source}`,
        'ELOOP',
        'copy',
        source
      );
    }
    const chain = new Set(ancestors).add(real);

    // Create destination directory
    try {
      await fsMkdir(dest, { recursive: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw ShellError.fromNodeError(error as NodeJS.ErrnoException, 'mkdir', dest);
      }
    }
    
    const entries = await readdir(source, { withFileTypes: true });
    
    for (const entry of entries) {
      const sourcePath = join(source, entry.name);
      const destPath = join(dest, entry.name);
      
      if (entry.isSymbolicLink() && !options.followSymlinks) {
        await this.copySymlink(sourcePath, destPath);
        continue;
      }

      // Directories, regular files, and (when following links) link targets.
      const entryInfo = entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())
        ? await getFileInfo(sourcePath, true)
        : undefined;
      const isDirectory = entryInfo ? entryInfo.isDirectory : entry.isDirectory();
      const isFile = entryInfo ? entryInfo.isFile : entry.isFile();

      if (isDirectory) {
        await this.copyDirectory(sourcePath, destPath, options, chain);
      } else if (isFile) {
        const fileInfo = entryInfo ?? await getFileInfo(sourcePath, true);
        await this.copyFileWithProgress(sourcePath, destPath, fileInfo.size, options);
        await this.preserveAttributes(destPath, fileInfo, options);
      } else {
        // FIFOs, sockets and devices would block or fail inside copyFile.
        throw new ShellError(
          `Unsupported file type: ${sourcePath}`,
          'INVALID_OPERATION',
          'copy',
          sourcePath
        );
      }
    }

    // Directory timestamps last: copying entries into it updates its mtime.
    if (options.preserve) {
      await this.preserveAttributes(dest, await getFileInfo(source, true), options);
    }
  }

  private async copySymlink(source: string, dest: string): Promise<void> {
    try {
      const linkTarget = await readlink(source);
      await symlink(linkTarget, dest);
    } catch (error) {
      throw ShellError.fromNodeError(error as NodeJS.ErrnoException, 'symlink', dest);
    }
  }

  private async copyFileWithProgress(
    source: string, 
    dest: string, 
    totalSize: number, 
    options: CopyOptions
  ): Promise<void> {
    // For small files, use the fast copyFile API
    if (totalSize < 1024 * 1024 || !options.onProgress) {
      try {
        await copyFile(source, dest);
        if (options.onProgress) {
          options.onProgress(totalSize, totalSize);
        }
        return;
      } catch (error) {
        throw ShellError.fromNodeError(error as NodeJS.ErrnoException, 'copyFile', source);
      }
    }
    
    // For large files or when progress is needed, use streams
    let bytesTransferred = 0;
    
    const sourceStream = createReadStream(source);
    const destStream = createWriteStream(dest);
    
    sourceStream.on('data', (chunk: Buffer | string) => {
      const bufferChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytesTransferred += bufferChunk.length;
      if (options.onProgress) {
        options.onProgress(bytesTransferred, totalSize);
      }
    });
    
    try {
      await pipeline(sourceStream, destStream);
    } catch (error) {
      throw ShellError.fromNodeError(error as NodeJS.ErrnoException, 'copy', source);
    }
  }

  public async move(source: string, dest: string, options: MoveOptions = {}): Promise<void> {
    const resolvedSource = stripTrailingSeparators(resolvePath(source));
    let resolvedDest = stripTrailingSeparators(resolvePath(dest));
    
    validatePath(resolvedSource, 'move');
    validatePath(resolvedDest, 'move');
    
    if (resolvedSource === resolvedDest) {
      return; // No-op
    }

    // Like `mv file dir`: a file moved onto an existing directory lands inside it.
    resolvedDest = await this.intoDirectory(resolvedSource, resolvedDest);
    
    // Check if destination exists and handle noClobber option
    if (options.noClobber && await pathExists(resolvedDest)) {
      return;
    }
    
    const operation = async (): Promise<void> => {
      await this.moveImpl(resolvedSource, resolvedDest, options);
    };
    
    if (options.retry) {
      await withRetry(operation, options.retry, 'move');
    } else {
      await operation();
    }
  }

  private async moveImpl(source: string, dest: string, options: MoveOptions): Promise<void> {
    try {
      // Try atomic rename first (fastest option)
      await rename(source, dest);
      if (options.onProgress) {
        const sourceInfo = await getFileInfo(dest); // source is now dest
        options.onProgress(sourceInfo.size, sourceInfo.size);
      }
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      
      // If rename fails due to cross-device move, fall back to copy + delete
      if (nodeError.code === 'EXDEV') {
        await this.copy(source, dest, { 
          recursive: true, 
          preserve: true,
          ...(options.onProgress && { onProgress: options.onProgress })
        });
        await this.remove(source, { recursive: true, force: true });
      } else {
        throw ShellError.fromNodeError(nodeError, 'move', source);
      }
    }
  }

  public async remove(path: string, options: RemoveOptions = {}): Promise<void> {
    // Trailing separators are stripped so that `remove('link/')` removes the symlink
    // itself instead of resolving through it and deleting the link target's contents.
    const resolvedPath = stripTrailingSeparators(resolvePath(path));
    validatePath(resolvedPath, 'remove');
    assertSafeRemoveTarget(resolvedPath);
    
    if (!await this.lexists(resolvedPath)) {
      if (!options.force) {
        throw new ShellError(
          `Path does not exist: ${resolvedPath}`,
          'ENOENT',
          'remove',
          resolvedPath
        );
      }
      return;
    }
    
    const operation = async (): Promise<void> => {
      await this.removeImpl(resolvedPath, options);
    };
    
    if (options.retry) {
      await withRetry(operation, options.retry, 'remove');
    } else {
      await operation();
    }
  }

  /** Like pathExists, but true for dangling symlinks as well. */
  private async lexists(path: string): Promise<boolean> {
    try {
      await getFileInfo(path, false);
      return true;
    } catch {
      return false;
    }
  }

  private async removeImpl(path: string, options: RemoveOptions): Promise<void> {
    const fileInfo = await getFileInfo(path, false);
    
    if (fileInfo.isDirectory) {
      if (!options.recursive) {
        throw new ShellError(
          'Cannot remove directory without recursive option',
          'EISDIR',
          'remove',
          path
        );
      }
      
      await this.removeDirectory(path, options);
    } else {
      await this.removeFile(path, options);
    }
  }

  // Symlinks are never followed: Dirent.isDirectory() is false for a link, so a
  // link to a directory is unlinked rather than descended into.
  // `force` only ignores entries that have already disappeared (ENOENT); other
  // failures (EACCES, EPERM, ENOTEMPTY, ...) are always reported.
  private async removeDirectory(path: string, options: RemoveOptions): Promise<void> {
    let entries;
    try {
      entries = await readdir(path, { withFileTypes: true });
    } catch (error) {
      if (options.force && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw ShellError.fromNodeError(error as NodeJS.ErrnoException, 'readdir', path);
    }
    
    for (const entry of entries) {
      const entryPath = join(path, entry.name);
      
      if (entry.isDirectory()) {
        await this.removeDirectory(entryPath, options);
      } else {
        await this.removeFile(entryPath, options);
      }
      
      if (options.onProgress) {
        options.onProgress(1, entries.length);
      }
    }
    
    try {
      await rmdir(path);
    } catch (error) {
      if (!(options.force && (error as NodeJS.ErrnoException).code === 'ENOENT')) {
        throw ShellError.fromNodeError(error as NodeJS.ErrnoException, 'rmdir', path);
      }
    }
  }

  private async removeFile(path: string, options: RemoveOptions): Promise<void> {
    try {
      await unlink(path);
      if (options.onProgress) {
        options.onProgress(1, 1);
      }
    } catch (error) {
      if (!(options.force && (error as NodeJS.ErrnoException).code === 'ENOENT')) {
        throw ShellError.fromNodeError(error as NodeJS.ErrnoException, 'unlink', path);
      }
    }
  }

  public async mkdir(path: string, options: MkdirOptions = {}): Promise<void> {
    const resolvedPath = resolvePath(path);
    validatePath(resolvedPath, 'mkdir');
    
    const operation = async (): Promise<void> => {
      try {
        await fsMkdir(resolvedPath, {
          recursive: options.recursive ?? false,
          mode: options.mode
        });
      } catch (error) {
        const nodeError = error as NodeJS.ErrnoException;
        if (nodeError.code !== 'EEXIST') {
          throw ShellError.fromNodeError(nodeError, 'mkdir', resolvedPath);
        }
      }
    };
    
    if (options.retry) {
      await withRetry(operation, options.retry, 'mkdir');
    } else {
      await operation();
    }
  }

  public async touch(path: string, options: TouchOptions = {}): Promise<void> {
    const resolvedPath = resolvePath(path);
    validatePath(resolvedPath, 'touch');
    
    const operation = async (): Promise<void> => {
      const now = new Date();
      const atime = options.atime ?? now;
      const mtime = options.mtime ?? now;
      
      try {
        // If file doesn't exist, create it
        if (!await pathExists(resolvedPath)) {
          // Ensure parent directory exists
          const parentDir = getParentDir(resolvedPath);
          if (parentDir !== resolvedPath) {
            await fsMkdir(parentDir, { recursive: true });
          }
          
          await writeFile(resolvedPath, '');
          
          if (options.mode !== undefined) {
            await chmod(resolvedPath, options.mode);
          }
        }
        
        // Update timestamps
        await utimes(resolvedPath, atime, mtime);
      } catch (error) {
        throw ShellError.fromNodeError(error as NodeJS.ErrnoException, 'touch', resolvedPath);
      }
    };
    
    if (options.retry) {
      await withRetry(operation, options.retry, 'touch');
    } else {
      await operation();
    }
  }
}