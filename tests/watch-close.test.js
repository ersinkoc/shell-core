import { test, describe, vi, beforeEach, afterEach } from 'vitest';
import { strict as assert } from 'node:assert';
import { EventEmitter } from 'events';

// fs.watch and fs/promises.stat are replaced so a stat can be held open while
// close() runs (the race cannot be ordered with real files).
const fakeWatchers = [];
vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    watch: () => {
      const watcher = new EventEmitter();
      watcher.close = () => {};
      fakeWatchers.push(watcher);
      return watcher;
    },
  };
});

let pendingStat = null;
let holdStat = false;
const fileStats = (size) => ({
  isFile: () => true,
  isDirectory: () => false,
  size,
  mtime: new Date(0),
});
vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    stat: () =>
      holdStat
        ? new Promise((resolve) => {
            pendingStat = resolve;
          })
        : Promise.resolve(fileStats(1)),
  };
});

const { createWatcher } = await import('../src/watch.ts');

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

async function readyWatcher() {
  const watcher = createWatcher('/virtual/file.txt', {
    cwd: '/',
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 10 },
  });
  await flush();
  assert.equal(fakeWatchers.length, 1);
  return watcher;
}

describe('FileWatcher close() with awaitWriteFinish', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fakeWatchers.length = 0;
    holdStat = false;
    pendingStat = null;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('close() clears a pending stability timer', async () => {
    const watcher = await readyWatcher();
    fakeWatchers[0].emit('change', 'change');
    await flush();
    assert.equal(vi.getTimerCount(), 1);
    await watcher.close();
    assert.equal(vi.getTimerCount(), 0);
  });

  test('a change whose stat settles after close() schedules no timer', async () => {
    const watcher = await readyWatcher();
    holdStat = true;
    fakeWatchers[0].emit('change', 'change');
    await flush();
    assert.ok(pendingStat, 'stat should be in flight');
    await watcher.close();
    pendingStat(fileStats(1));
    await flush();
    assert.equal(vi.getTimerCount(), 0);
  });

  test('a stability check whose stat settles after close() schedules no timer', async () => {
    const watcher = await readyWatcher();
    fakeWatchers[0].emit('change', 'change');
    await flush();
    holdStat = true;
    vi.advanceTimersByTime(100);
    await flush();
    assert.ok(pendingStat, 'stability stat should be in flight');
    await watcher.close();
    pendingStat(fileStats(2)); // the file was still changing
    await flush();
    assert.equal(vi.getTimerCount(), 0);
  });
});
