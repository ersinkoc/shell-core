// Errors thrown by user callbacks (listeners, onRollback, the watcher's `ignored`
// predicate) must not undo or fail the library's own work, and must not vanish.
import { test, describe, afterAll, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createShell, createWatcher } from '../src/index.ts';

const dirs = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-callback-errors-'));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('errors from user callbacks', () => {
  test('a throwing onRollback or rollback listener does not stop the rollback', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dir = temp();
    const existing = join(dir, 'existing.txt');
    writeFileSync(existing, 'old');
    let transaction;
    await assert.rejects(
      createShell({ silent: true }).transaction(
        async (tx) => {
          transaction = tx;
          tx.on('rollbackStep', () => {
            throw new Error('listener failed');
          });
          await tx.writeFile(existing, 'new');
          await tx.writeFile(join(dir, 'created.txt'), 'x');
          throw new Error('abort');
        },
        {
          onRollback: () => {
            throw new Error('callback failed');
          },
        }
      ),
      /abort/
    );
    const printed = error.mock.calls.length;
    error.mockRestore();

    assert.equal(readFileSync(existing, 'utf8'), 'old');
    assert.equal(existsSync(join(dir, 'created.txt')), false);
    assert.equal(transaction.getState(), 'rolled_back');
    assert.deepEqual(transaction.getRollbackErrors(), []);
    assert.equal(printed, 4);
  });

  test('a throwing operationComplete listener does not fail a successful operation', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dir = temp();
    const shell = createShell({ fatal: true });
    shell.on('operationComplete', () => {
      throw new Error('listener failed');
    });
    writeFileSync(join(dir, 'a.txt'), 'a');

    await shell.copy(join(dir, 'a.txt'), join(dir, 'b.txt'));
    await shell.writeFile(join(dir, 'c.txt'), 'c');
    const result = await shell.exec('node -e "process.stdout.write(\'hi\')"', { silent: true });
    const printed = error.mock.calls.map((call) => call[1].message);
    error.mockRestore();

    assert.equal(readFileSync(join(dir, 'b.txt'), 'utf8'), 'a');
    assert.equal(result.stdout, 'hi');
    assert.deepEqual(printed, ['listener failed', 'listener failed', 'listener failed']);
  });

  test("a throwing watcher listener or `ignored` predicate is reported on 'error'", async () => {
    const dir = temp();
    const errors = [];
    let ignoredCalled;
    const predicateRan = new Promise((resolve) => (ignoredCalled = resolve));
    const watcher = createWatcher(dir, {
      ignoreInitial: true,
      ignored: () => {
        ignoredCalled();
        throw new Error('predicate failed');
      },
    });
    watcher.on('error', (e) => errors.push(e.message));
    await new Promise((resolve) => {
      watcher.on('ready', () => {
        resolve();
        throw new Error('listener failed');
      });
    });
    await predicateRan;
    await new Promise((resolve) => setImmediate(resolve));
    await watcher.close();

    assert.equal(errors.includes('listener failed'), true);
    assert.equal(errors.includes('predicate failed'), true);
    assert.equal(
      errors.some((m) => m.startsWith('Failed to setup')),
      false
    );
  });
});
