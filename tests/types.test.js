/**
 * Type-level regressions: TypeScript sources are compiled (strict,
 * noUncheckedIndexedAccess) against the package source with the TypeScript
 * compiler, and must produce no errors. `check<Equal<A, B>>()` pins a type;
 * `@ts-expect-error` pins a call that must not compile.
 */
import { describe, test, expect } from 'vitest';
import { resolve } from 'node:path';
import ts from 'typescript';

// vitest runs from the package root
const projectDir = process.cwd();

const prelude = `
  import { createShell, Pipeline, type FileInfo } from '@oxog/shell-core';
  type Equal<A, B> = (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false;
  const check = <T extends true>(): T => true as T;
  const shell = createShell();
`;

/** The type errors of `source` (prefixed with the prelude), as `line TSxxxx message`. */
function typeErrors(source) {
  const fileName = resolve(projectDir, 'tests/__type-regressions__.ts');
  const preludeLines = prelude.split('\n').length - 1;
  const options = {
    strict: true,
    noUncheckedIndexedAccess: true,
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
  host.getSourceFile = (name, languageVersion) =>
    name === fileName
      ? ts.createSourceFile(name, `${prelude}${source}\nexport {};\n`, languageVersion)
      : getSourceFile(name, languageVersion);
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (name) => name === fileName || fileExists(name);
  const program = ts.createProgram([fileName], options, host);
  return ts
    .getPreEmitDiagnostics(program)
    .filter((d) => d.file?.fileName === fileName)
    .map((d) => {
      const { line } = d.file.getLineAndCharacterOfPosition(d.start ?? 0);
      const text = ts.flattenDiagnosticMessageText(d.messageText, ' ');
      return `${line + 1 - preludeLines} TS${d.code} ${text}`;
    });
}

describe('Pipeline input and output types', () => {
  test('map() changes the item type, not the type execute() accepts', () => {
    const source = `
      declare function fetchStatus(url: string): Promise<number>;
      const urls: string[] = ['https://example.com'];
      const statuses = shell.pipeline().map(async (url) => fetchStatus(url));
      check<Equal<typeof statuses, Pipeline<number, string>>>();
      void statuses.execute(urls);
      void statuses.execute('https://example.com');
      // @ts-expect-error the input is still a URL, not a status
      void statuses.execute([200]);

      const lengths = shell
        .pipeline()
        .transform((line) => line.length)
        .filter((n) => n > 1)
        .parallel(2)
        .progress(() => {});
      check<Equal<typeof lengths, Pipeline<number, string>>>();
      void lengths.execute(['a', 'bb']);
    `;
    expect(typeErrors(source)).toEqual([]);
  });

  test('getInfo() and count() execute over their string input', () => {
    const source = `
      const info = shell.filePipeline().getInfo();
      check<Equal<typeof info, Pipeline<FileInfo, string>>>();
      void info.execute(['a.txt']);
      const count = shell.textPipeline().count();
      check<Equal<typeof count, Pipeline<number, string>>>();
      void count.execute(['a', 'b']);
      void shell.textPipeline().join(', ').execute(['a', 'b']);
    `;
    expect(typeErrors(source)).toEqual([]);
  });

  test('Pipeline<T> written by hand still compiles', () => {
    const source = `
      const annotated: Pipeline<number> = shell.pipeline().map((line) => line.length);
      const plain: Pipeline = shell.pipeline();
      const files: Pipeline<string> = shell.filePipeline();
      const info: Pipeline<FileInfo> = shell.filePipeline().getInfo();
      const count: Pipeline<number> = shell.textPipeline().count();
      function lengths(source: Pipeline<string>): Pipeline<number> {
        return source.map((line) => line.length);
      }
      void annotated.execute([1]);
      void lengths(plain).execute(['a']);
      void [files, info, count];
      class Custom<T> extends Pipeline<T> {}
      void new Custom<string>(shell).map((line) => line.length);
    `;
    expect(typeErrors(source)).toEqual([]);
  });
});
