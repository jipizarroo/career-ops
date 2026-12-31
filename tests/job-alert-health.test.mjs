import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { reportPipelineHealth } from '../lib/job-alert-health.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-health-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'data'));
  const sent = [];
  let clock = Date.parse('2026-12-30T12:00:00.000Z');
  const fit = (entries) => writeFileSync(join(root, 'data/job-alert-fit.json'), JSON.stringify({ version: 1, entries }));
  const run = (overrides = {}) => {
    const since = new Date(clock);
    clock += 5 * 60 * 60_000;
    return reportPipelineHealth({
      root, source: 'linkedin', scanError: null, since, settings: { enabled: true }, now: () => new Date(clock),
      send: async (_settings, message) => { sent.push(message); }, portOpen: async () => true, ...overrides,
    });
  };
  // An entry checked during the pass that is about to run.
  const entry = (extra) => ({ checked_at: new Date(clock + 60_000).toISOString(), ...extra });
  return { root, sent, fit, run, entry };
}

const failedScan = { scanError: new Error('LinkedIn respondió HTTP 429') };

test('a scan that keeps failing is reported on the third run, once a day, and a good run clears it', async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.run(failedScan), []);
  assert.deepEqual(await f.run(failedScan), []);
  assert.deepEqual(await f.run(failedScan), ['scan:linkedin']);
  assert.match(f.sent[0].body, /"linkedin" lleva 3 corridas seguidas fallando.*HTTP 429/);
  assert.deepEqual(await f.run(failedScan), []);
  for (let i = 0; i < 4; i += 1) await f.run(failedScan);
  assert.equal(f.sent.length, 2);
  await f.run();
  assert.equal(JSON.parse(readFileSync(join(f.root, 'data/job-alert-health.json'))).scan_failures.linkedin, 0);
  assert.deepEqual(await f.run(failedScan), []);
});

test('a dead evaluator is reported at once; a flaky one only after two passes without a single evaluation', async (t) => {
  const down = fixture(t);
  down.fit({ 'https://jobs.example.com/a': down.entry({ retryable: true, description: 'JD', error: 'codex: evaluación no disponible' }) });
  assert.deepEqual(await down.run({ portOpen: async () => false }), ['evaluator']);
  assert.match(down.sent[0].body, /evaluador de ofertas está caído.*8317/);

  const flaky = fixture(t);
  flaky.fit({ 'https://jobs.example.com/a': flaky.entry({ retryable: true, description: 'JD', error: 'Cita de la oferta no verificable: role' }) });
  assert.deepEqual(await flaky.run(), []);
  flaky.fit({ 'https://jobs.example.com/a': flaky.entry({ retryable: true, description: 'JD', error: 'Cita de la oferta no verificable: role' }) });
  assert.deepEqual(await flaky.run(), ['evaluator']);
  assert.match(flaky.sent[0].body, /últimas 2 pasadas.*Cita de la oferta no verificable/);

  const mixed = fixture(t);
  mixed.fit({
    'https://jobs.example.com/a': mixed.entry({ retryable: true, description: 'JD', error: 'x' }),
    'https://jobs.example.com/b': mixed.entry({ verdict: 'reject', description: 'JD' }),
  });
  assert.deepEqual(await mixed.run({ portOpen: async () => false }), []);
});

test('a board whose descriptions stop being readable is reported after three passes', async (t) => {
  const f = fixture(t);
  for (const expected of [[], [], ['unreadable:getonbrd.com']]) {
    f.fit({ 'https://www.getonbrd.com/jobs/x': f.entry({ retryable: true }), 'https://jobs.example.com/b': f.entry({ verdict: 'reject', description: 'JD' }) });
    assert.deepEqual(await f.run(), expected);
  }
  assert.match(f.sent[0].body, /ninguna oferta de getonbrd\.com en las últimas 3 pasadas/);
});

test('nothing is sent while alerts are disabled', async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 4; i += 1) assert.deepEqual(await f.run({ ...failedScan, settings: { enabled: false } }), []);
  assert.equal(f.sent.length, 0);
});

test('a LinkedIn rate limit is reported only once a query has gone eight attempts without an answer', async (t) => {
  const f = fixture(t);
  const state = (attempts) => writeFileSync(join(f.root, 'data/linkedin-query-state.json'), JSON.stringify({ version: 1, queries: {
    'frontend | chile': { failed_attempts: attempts, last_failure: { at: '2026-12-31T14:00:00.000Z', reason: 'rate_limited' } },
    'full stack | chile': { last_completed_at: '2026-12-31T13:00:00.000Z', last_checked_at: '2026-12-31T13:00:00.000Z' },
  } }));
  state(7);
  assert.deepEqual(await f.run(), []);
  state(8);
  assert.deepEqual(await f.run(), ['linkedin-blocked']);
  assert.match(f.sent[0].body, /LinkedIn lleva 8 intentos seguidos sin responder la búsqueda "frontend \| chile"\. Motivo: límite de peticiones \(HTTP 429\)/);
  // Still blocked: no second email within the day. Answered: nothing to report.
  state(9);
  assert.deepEqual(await f.run(), []);
  state(0);
  assert.deepEqual(await f.run(), []);
  assert.equal(f.sent.length, 1);
});
