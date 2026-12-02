// Type fixture: a pipeline keeps its input type through map(), so execute() takes the input.
import { createShell, type Pipeline, type FileInfo } from '@oxog/shell-core';

declare function fetchStatus(url: string): Promise<number>;

const shell = createShell({ silent: true });
const statuses: Pipeline<number, string> = shell.pipeline().map(async (url) => fetchStatus(url));
const run: Promise<unknown[]> = statuses.execute(['https://example.com']);
const info: Pipeline<FileInfo, string> = shell.filePipeline().getInfo();
const legacy: Pipeline<number> = statuses;

export { run, info, legacy };
