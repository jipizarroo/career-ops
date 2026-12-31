// Runs the Python suites of the alert pipeline (tests/*.test.py), so test-all.mjs,
// which discovers only *.test.mjs, covers them too. They need the pinned
// environment scan-linkedin.mjs prepares (requests, BeautifulSoup); without it
// they are skipped, not failed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const tests = dirname(fileURLToPath(import.meta.url));
const python = join(dirname(tests), '.venv-linkedin/bin/python');

for (const file of readdirSync(tests).filter((name) => name.endsWith('.test.py')).sort()) {
  test(`python: ${file}`, { skip: existsSync(python) ? false : 'falta .venv-linkedin (lo crea scan-linkedin.mjs)' }, async () => {
    const result = await run(python, ['-B', join(tests, file)], { timeout: 120_000 }).catch((error) => error);
    assert.equal(result.code ?? 0, 0, `${file}\n${result.stderr ?? ''}`);
    assert.match(result.stderr, /\nOK\n?$/);
  });
}
