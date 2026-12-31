import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import {
  autoEvalSettings, autoEvaluateMatches, buildEvaluationMessage, claimNext, evaluateOffer, findExistingReport, renderCv, runWorker,
} from '../lib/job-alert-auto-eval.mjs';
import { fenceArgs } from '../web/src/lib/cli-fencing.mjs';

const linkedin = { url: 'https://www.linkedin.com/jobs/view/4506544444', title: 'Frontend Developer', company: 'Acme', location: 'Chile' };
const board = { url: 'https://jobs.example.com/full-stack-1', title: 'Full Stack Developer', company: 'Globex', location: 'Remoto' };
const third = { url: 'https://jobs.example.com/react-2', title: 'React Engineer', company: 'Initech', location: 'Remoto' };
const settings = { auto_evaluate: { enabled: true } };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-auto-eval-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const directory of ['config', 'data', 'reports']) mkdirSync(join(root, directory));
  writeFileSync(join(root, 'config/profile.yml'), 'candidate:\n  full_name: Ada Lovelace\nlanguage:\n  output: es\n');
  const sent = [];
  let clock = Date.parse('2026-12-30T12:00:00.000Z');
  const now = () => new Date(clock += 60_000);
  const state = () => JSON.parse(readFileSync(join(root, 'data/job-alert-auto-eval.json'))).entries;
  const pass = (matches, overrides = {}) => autoEvaluateMatches({
    root, matches, settings, now, send: async (_settings, message) => { sent.push(message); },
    descriptionFor: () => 'Buscamos una persona con React y TypeScript.', ...overrides,
  });
  return { root, sent, state, pass, advance: (hours) => { clock += hours * 3_600_000; } };
}

const report = (score) => [
  '# Evaluation: Acme — Frontend Developer', '', `**Score:** ${score}/5`, '',
  '## Machine Summary', '', '```yaml', 'company: Acme', 'role: Frontend Developer', `score: ${score}`, '```',
].join('\n');
const said = (score) => ({ text: `Listo.\n<<report-md>>\n${report(score)}\n<</report-md>>\nVERDICT: ${score}/5 — calza`, tokens: 100, costUsd: 0.5, cleanExit: true, error: null, timedOut: false, stderr: '' });
const cv = { text: '<<cv-html format="a4">>\n<html><body>CV</body></html>\n<</cv-html>>\nVERDICT: 5/5 — listo', tokens: 50, costUsd: 0.2, cleanExit: true, error: null, timedOut: false, stderr: '' };

// The collaborators evaluateOffer hands the writing to, as the project scripts would behave.
function collaborators(root, workerAnswers) {
  const prompts = [];
  return {
    prompts,
    worker: async ({ kind, prompt }) => { prompts.push({ kind, prompt }); return workerAnswers[kind]; },
    runScript: async (_root, _script, args) => {
      writeFileSync(args[args.indexOf('--out') + 1], readFileSync(args[args.indexOf('--in') + 1]));
      return { code: 0, stdout: '{"verdict":"clean"}', stderr: '' };
    },
    persist: async ({ markdown }) => {
      writeFileSync(join(root, 'reports/016-acme-2026-12-30.md'), markdown);
      return { ok: true, num: '016', reportFile: '016-acme-2026-12-30.md', warnings: [] };
    },
    render: async ({ paths }) => ({ pdf: paths.finalPdf, warnings: [] }),
    cvTemplate: async () => 'templates/cv-template.html',
  };
}

test('the feature stays off until the profile enables it, and rejects settings it cannot honour', () => {
  assert.equal(autoEvalSettings({}), null);
  assert.equal(autoEvalSettings({ auto_evaluate: { enabled: false } }), null);
  assert.equal(autoEvalSettings(settings).model, 'claude-opus-5-6');
  assert.throws(() => autoEvalSettings({ auto_evaluate: { enabled: true, max_per_run: 0 } }), /max_per_run/);
  assert.throws(() => autoEvalSettings({ auto_evaluate: { enabled: true, model: 'opus --dangerously-skip-permissions' } }), /model/);
});

test('the newest queued offer goes first, within the per-run and per-day budgets', () => {
  const config = autoEvalSettings({ auto_evaluate: { enabled: true, max_per_run: 2, max_per_day: 3 } });
  const now = new Date('2026-12-30T12:00:00.000Z');
  const entry = (hoursAgo, extra = {}) => ({ status: 'pending', attempts: 0, queued_at: new Date(now - hoursAgo * 3_600_000).toISOString(), ...extra });
  const state = { entries: { old: entry(5), fresh: entry(1), stale: entry(60) } };
  assert.equal(claimNext(state, { settings: config, now, runCount: 0 }).url, 'fresh');
  assert.equal(state.entries.stale.status, 'expired');
  assert.equal(state.entries.fresh.status, 'running');
  assert.equal(claimNext({ entries: { old: entry(5) } }, { settings: config, now, runCount: 2 }), null);
  const spent = { entries: { old: entry(5), a: entry(2, { status: 'done', started_at: now.toISOString() }), b: entry(2, { status: 'done', started_at: now.toISOString() }), c: entry(2, { status: 'failed', started_at: now.toISOString() }) } };
  assert.equal(claimNext(spent, { settings: config, now, runCount: 0 }), null);
  assert.equal(claimNext({ entries: { old: entry(5) } }, { settings: config, now, runCount: 0, tried: new Set(['old']) }), null);
});

test('a pass evaluates its matches, reports them in one email and leaves the rest queued', async (t) => {
  const f = fixture(t);
  const evaluated = [];
  const result = await f.pass([linkedin, board, third], {
    evaluate: async (offer) => { evaluated.push(offer.url); return { ok: true, report: 'reports/016-acme.md', number: '016', score: 4.2, pdf: 'output/cv-016.pdf', tokens: 1, costUsd: 1 }; },
  });
  assert.deepEqual(result, { evaluated: 2, failed: 0 });
  assert.equal(evaluated.length, 2);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].subject, /2 evaluaciones listas/);
  assert.match(f.sent[0].body, /Puntaje: 4\.2\/5[\s\S]*CV adaptado: output\/cv-016\.pdf[\s\S]*Informe: reports\/016-acme\.md/);
  const statuses = Object.values(f.state()).map((entry) => entry.status).sort();
  assert.deepEqual(statuses, ['done', 'done', 'pending']);
  // The next pass, with nothing new, takes what stayed queued.
  await f.pass([], { evaluate: async (offer) => { evaluated.push(offer.url); return { ok: true, report: 'reports/017.md', number: '017', score: 3.1, tokens: 1, costUsd: 1 }; } });
  assert.equal(new Set(evaluated).size, 3);
  assert.match(f.sent[1].subject, /evaluación lista — .* \(3\.1\/5\)/);
  assert.match(f.sent[1].body, /Bajo 4\.0: no se recomienda postular/);
});

test('an offer that already has a report is not evaluated again and spends no budget', async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.root, 'reports/014-acme-2026-12-30.md'), '# Evaluation: Acme — Frontend\n\n**URL:** https://acme.example/careers/9 (LinkedIn 4506544444)\n');
  assert.equal(findExistingReport(f.root, linkedin.url), '014-acme-2026-12-30.md');
  const evaluated = [];
  await f.pass([linkedin], { evaluate: async (offer) => { evaluated.push(offer.url); return { ok: true }; } });
  assert.deepEqual(evaluated, []);
  assert.equal(f.sent.length, 0);
  assert.equal(f.state()[linkedin.url].status, 'already-evaluated');
  assert.equal(f.state()[linkedin.url].started_at, undefined);
});

test('a run that broke is retried on the next pass and reported only when it fails for good', async (t) => {
  const f = fixture(t);
  const broken = async () => ({ ok: false, retryable: true, error: 'el agente superó el límite de 30 minutos', tokens: 0, costUsd: 0 });
  assert.deepEqual(await f.pass([board], { evaluate: broken }), { evaluated: 0, failed: 0 });
  assert.equal(f.state()[board.url].status, 'pending');
  assert.equal(f.sent.length, 0);
  assert.deepEqual(await f.pass([], { evaluate: broken }), { evaluated: 0, failed: 1 });
  assert.equal(f.state()[board.url].status, 'failed');
  assert.match(f.sent[0].subject, /no se pudo evaluar/);
  assert.match(f.sent[0].body, /No se pudo evaluar: el agente superó el límite/);
  // An agent that answered without a report is final at once.
  await f.pass([third], { evaluate: async () => ({ ok: false, retryable: false, error: 'sin informe', tokens: 0, costUsd: 0 }) });
  assert.equal(f.state()[third.url].status, 'failed');
  assert.equal(f.sent.length, 2);
});

test('an offer without a saved description fails without launching an agent', async (t) => {
  const f = fixture(t);
  let launched = false;
  await f.pass([board], { descriptionFor: () => null, evaluate: async () => { launched = true; return { ok: true }; } });
  assert.equal(launched, false);
  assert.match(f.sent[0].body, /no quedó guardada la descripción/);
});

test('a second pass only queues while another one is evaluating', async (t) => {
  const f = fixture(t);
  let release;
  const done = { ok: true, report: 'reports/016.md', score: 4.5, pdf: 'output/x.pdf', tokens: 0, costUsd: 0 };
  // The first evaluation waits; the one the second pass queued finishes at once.
  const first = f.pass([board], { evaluate: () => (release ? done : new Promise((resolve) => { release = () => resolve(done); })) });
  while (!release) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(await f.pass([third], { evaluate: async () => { throw new Error('no debe evaluarse aquí'); } }), { evaluated: 0, busy: true });
  release();
  assert.deepEqual(await first, { evaluated: 2, failed: 0 });
});

test('a strong match gets its report, its tracker row and a tailored CV, with the posting read from the saved text', async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.root, 'data/pipeline.md'), `- [ ] ${linkedin.url} | Acme | Frontend Developer | Chile\n- [ ] ${board.url} | Globex | Full Stack Developer | Remoto\n`);
  const c = collaborators(f.root, { evaluate: said('4.2'), pdf: cv });
  const outcome = await evaluateOffer(linkedin, { root: f.root, settings: autoEvalSettings(settings), description: 'React y TypeScript.', today: '2026-12-30', ...c });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.score, 4.2);
  assert.equal(outcome.report, 'reports/016-acme-2026-12-30.md');
  assert.equal(outcome.pdf, 'output/cv-ada-lovelace-016-acme-2026-12-30.pdf');
  assert.equal(outcome.tokens, 150);
  assert.deepEqual(c.prompts.map((call) => call.kind), ['evaluate', 'pdf']);
  const prompt = c.prompts[0].prompt;
  assert.match(prompt, /Read that file with the Read tool/);
  assert.match(prompt, /Do NOT fetch any linkedin\.com URL/);
  const jdFile = prompt.match(/"(jds\/alert-[0-9a-f]+\.txt)"/)[1];
  assert.equal(readFileSync(join(f.root, jdFile), 'utf8'), 'React y TypeScript.');
  assert.equal(existsSync(join(f.root, jdFile.replace('.txt', '.raw.txt'))), false);
  const pipeline = readFileSync(join(f.root, 'data/pipeline.md'), 'utf8');
  assert.match(pipeline, /- \[x\] https:\/\/www\.linkedin\.com\/jobs\/view\/4506544444 .* \| evaluado en reports\/016/);
  assert.match(pipeline, /- \[ \] https:\/\/jobs\.example\.com\/full-stack-1/);
});

test('a score under the threshold saves the report and stops before the CV', async (t) => {
  const f = fixture(t);
  const c = collaborators(f.root, { evaluate: said('3.4'), pdf: cv });
  const outcome = await evaluateOffer(board, { root: f.root, settings: autoEvalSettings(settings), description: 'Java y Angular.', today: '2026-12-30', ...c });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.score, 3.4);
  assert.equal(outcome.pdf, undefined);
  assert.deepEqual(c.prompts.map((call) => call.kind), ['evaluate']);
  assert.match(c.prompts[0].prompt, /You may WebFetch the posting URL once/);
});

test('nothing is saved when the agent writes no report, and only a broken run is retryable', async (t) => {
  const f = fixture(t);
  let persisted = false;
  const run = (answer) => {
    const c = collaborators(f.root, { evaluate: answer });
    return evaluateOffer(board, { root: f.root, settings: autoEvalSettings(settings), description: 'Texto.', today: '2026-12-30', ...c, persist: async () => { persisted = true; return { ok: true }; } });
  };
  const closed = await run({ ...said('4.0'), text: 'La oferta aparece cerrada.\nVERDICT: 1/5 — cerrada' });
  assert.deepEqual([closed.ok, closed.retryable], [false, false]);
  assert.match(closed.error, /no <<report-md>> envelope/);
  assert.match(closed.said, /aparece cerrada/);
  const timedOut = await run({ ...said('4.0'), text: '', cleanExit: false, timedOut: true });
  assert.deepEqual([timedOut.ok, timedOut.retryable], [false, true]);
  assert.match(timedOut.error, /límite de 30 minutos/);
  const apiError = await run({ ...said('4.0'), error: 'error_during_execution' });
  assert.deepEqual([apiError.ok, apiError.retryable], [false, true]);
  assert.equal(persisted, false);
});

test('a CV that fails leaves the saved evaluation standing and says why', async (t) => {
  const f = fixture(t);
  const c = collaborators(f.root, { evaluate: said('4.5'), pdf: { ...cv, text: 'No pude.' } });
  const outcome = await evaluateOffer(board, { root: f.root, settings: autoEvalSettings(settings), description: 'Texto.', today: '2026-12-30', ...c });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.pdf, undefined);
  assert.match(outcome.cvError, /no <<cv-html>> envelope/);
  const message = buildEvaluationMessage([{ ...board, ...outcome }], autoEvalSettings(settings));
  assert.match(message.body, /No se pudo generar el CV adaptado/);
  assert.match(message.body, /Nada se envió/);
});

test('the worker runs read-only, on the configured model, and cannot fetch LinkedIn', async () => {
  let launched;
  const spawnCli = (command, args, options, fencing) => {
    launched = { command, args: fenceArgs({ ...fencing, args }).args, options };
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    const event = (payload) => `${JSON.stringify(payload)}\n`;
    setImmediate(() => {
      child.stdout.write(event({ type: 'stream_event', event: { type: 'content_block_delta', delta: { text: 'Leyendo.' } } }));
      child.stdout.write(event({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'Read' } } }));
      child.stdout.write(event({ type: 'stream_event', event: { type: 'content_block_delta', delta: { text: '<<report-md>>' } } }));
      child.stdout.end(JSON.stringify({ type: 'result', usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 0.25 }));
      child.stdout.once('end', () => child.emit('close', 0));
    });
    return child;
  };
  const run = await runWorker({ kind: 'evaluate', prompt: 'Evalúa.', root: '/tmp', settings: autoEvalSettings(settings), timeoutMs: 5_000, spawnCli });
  assert.equal(run.text, 'Leyendo.\n<<report-md>>');
  assert.equal(run.cleanExit, true);
  assert.equal(run.costUsd, 0.25);
  assert.ok(run.tokens > 0);
  const flag = (name) => launched.args[launched.args.indexOf(name) + 1];
  assert.equal(flag('--model'), 'claude-opus-5-6');
  assert.equal(flag('--allowedTools'), 'Read,WebFetch,WebSearch,Glob,Grep');
  for (const denied of ['Write', 'Edit', 'MultiEdit', 'Bash', 'WebFetch(domain:www.linkedin.com)']) {
    assert.ok(flag('--disallowedTools').split(',').includes(denied), `${denied} must be denied`);
  }
  assert.ok(launched.args.includes('--strict-mcp-config'));
  assert.ok(!launched.args.some((arg) => /skip-permissions|yolo|bypass/i.test(arg) && arg.startsWith('--')));
});

test('a CV the renderer rejects is corrected from the saved version, and a draft is never the deliverable', async (t) => {
  const f = fixture(t);
  const c = collaborators(f.root, { evaluate: said('4.5'), pdf: cv });
  const renders = [];
  const render = async ({ paths, format }) => {
    renders.push(readFileSync(paths.html, 'utf8'));
    return renders.length === 1 ? { rejected: 'CV is 3 pages; the allowed maximum is 2 pages' } : { pdf: paths.finalPdf, warnings: ['unsourced tool claim: rest api integration'] };
  };
  const outcome = await evaluateOffer(board, { root: f.root, settings: autoEvalSettings(settings), description: 'Texto.', today: '2026-12-30', ...c, render });
  assert.equal(outcome.pdf, 'output/cv-ada-lovelace-016-acme-2026-12-30.pdf');
  assert.deepEqual(c.prompts.map((call) => call.kind), ['evaluate', 'pdf', 'pdf']);
  assert.doesNotMatch(c.prompts[1].prompt, /ORCHESTRATOR NOTE/);
  assert.match(c.prompts[2].prompt, /saved at "\.career-ops-web\/pdf-tmp\/cv-web-016\.html", in a4 format\. The renderer rejected it with this message: "CV is 3 pages; the allowed maximum is 2 pages"/);
  assert.equal(existsSync(join(f.root, '.career-ops-web/pdf-tmp/cv-web-016.html')), false);
  assert.match(buildEvaluationMessage([{ ...board, ...outcome }], autoEvalSettings(settings)).body, /Aviso del CV: unsourced tool claim/);

  const stuck = await evaluateOffer(board, {
    root: f.root, settings: autoEvalSettings(settings), description: 'Texto.', today: '2026-12-30',
    ...collaborators(f.root, { evaluate: said('4.5'), pdf: cv }), render: async () => ({ rejected: 'Fact check failed: tool=ssg/isr' }),
  });
  assert.equal(stuck.ok, true);
  assert.equal(stuck.pdf, undefined);
  assert.match(stuck.cvError, /rechazó el CV incluso después de corregirlo: Fact check failed: tool=ssg\/isr/);
});

test('a render counts only when the PDF lands at its final path, and only then is the tracker marked', async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.root, 'output'));
  mkdirSync(join(f.root, 'scratch'));
  const paths = { reportNum: '016', html: join(f.root, 'scratch/cv-web-016.html'), finalPdf: join(f.root, 'output/cv-016.pdf') };
  writeFileSync(paths.html, '<html></html>');
  const marks = [];
  const mark = async (input) => { marks.push(input.reportNum); return { ok: true, data: null, stderr: '' }; };
  const overflowing = async () => {
    writeFileSync(join(f.root, 'output/cv-016.overflow.pdf'), 'draft');
    return { ok: true, stderr: '⚠️  CV is 3 pages; the allowed maximum is 2 pages. Trim.\n⚠️  Overflow draft: output/cv-016.overflow.pdf' };
  };
  assert.deepEqual(await renderCv({ root: f.root, paths, format: 'letter', generate: overflowing, mark }), { rejected: 'CV is 3 pages; the allowed maximum is 2 pages' });
  assert.deepEqual(marks, []);
  assert.equal(existsSync(join(f.root, 'output/cv-016.overflow.pdf')), false);
  const landing = async () => { writeFileSync(paths.finalPdf, 'pdf'); return { ok: true, stderr: '⚠️  CV fact check warning: cv.html\n  - unsourced tool claim: rest api integration' }; };
  const done = await renderCv({ root: f.root, paths, format: 'a4', generate: landing, mark });
  assert.equal(done.pdf, paths.finalPdf);
  assert.deepEqual(done.warnings, ['⚠️  CV fact check warning: cv.html', '- unsourced tool claim: rest api integration']);
  assert.deepEqual(marks, ['016']);
  assert.equal(existsSync(join(f.root, 'output/cv-016.html')), true);
  assert.match((await renderCv({ root: f.root, paths, format: 'a4', generate: async () => ({ ok: false, stderr: 'Chromium no abrió' }), mark })).error, /Chromium/);
  const factGate = async () => ({ ok: false, stderr: '⚠️  Output filename is 78 characters\n❌ PDF generation failed: Fact check failed for cv-web-016.html: non-metric facts absent from sources: tool=ssg/isr).' });
  assert.match((await renderCv({ root: f.root, paths, format: 'a4', generate: factGate, mark })).rejected, /^❌ PDF generation failed: Fact check failed .* tool=ssg\/isr/);
});
