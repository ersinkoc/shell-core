// Runs against the installed package archive (scripts/check-package.mjs).
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createShell, ShellError, Transaction } = require('@oxog/shell-core');

(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shell-core-smoke-cjs-'));
  try {
    const shell = createShell({ silent: true, retries: 0 });
    writeFileSync(join(dir, 'f.txt'), 'original');
    await assert.rejects(
      shell.transaction(
        async (tx) => {
          assert.ok(tx instanceof Transaction);
          await tx.writeFile(join(dir, 'f.txt'), 'changed');
          throw new Error('boom');
        },
        { backupDir: join(dir, '.backups') }
      ),
      /boom/
    );
    assert.equal(readFileSync(join(dir, 'f.txt'), 'utf8'), 'original');
    const tail = await shell.tail(join(dir, 'f.txt'), { lines: 1 });
    assert.equal(tail, 'original');
    assert.ok(new ShellError('x', 'EINVAL', 'op') instanceof Error);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log('CJS smoke ok');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
