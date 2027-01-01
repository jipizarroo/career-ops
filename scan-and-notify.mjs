#!/usr/bin/env node

import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dump, load } from 'js-yaml';
import { getCareerOpsRoot, getProfilePath } from './path-resolver.mjs';
import { withPipelineLock } from './pipeline-lock.mjs';
import { atomicWriteFile, buildTitleFilter, loadBlacklist, findBlacklistEntry } from './scan.mjs';
import { canonicalLinkedInUrl } from './scan-linkedin.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { autoEvaluateMatches } from './lib/job-alert-auto-eval.mjs';
import { fitVerdicts, selectProfileMatches } from './lib/job-alert-fit.mjs';
import { reportPipelineHealth } from './lib/job-alert-health.mjs';
import { processedHeadingFor, sectionKind } from './lib/pipeline-sections.mjs';

const CODE_ROOT = dirname(fileURLToPath(import.meta.url));
const executeFile = promisify(execFile);
const SCANS = {
  getonboard: ['scan.mjs', '--since', '1'],
  linkedin: ['scan-linkedin.mjs', '--hours', '24'],
  // Only the companies tracked in portals.yml: their own boards are public APIs that
  // answer without limits, so this pass runs far more often than the job boards'.
  companies: ['scan.mjs', '--since', '1'],
};

// Writes portals.yml without its job boards and search queries, for the `companies`
// pass: the same filters and tracked companies, nothing else to ask.
export function writeCompanyPortals(root) {
  const source = process.env.CAREER_OPS_PORTALS || join(root, 'portals.yml');
  const { job_boards: boards, search_queries: queries, ...rest } = load(readFileSync(source, 'utf8')) ?? {};
  const target = join(root, 'data/portals-companies.yml');
  atomicWriteFile(target, `# Generado desde portals.yml en cada pasada "companies" de scan-and-notify.mjs. No editar.\n${dump(rest)}`);
  return target;
}
const MAIL_SCRIPT = `
on run argv
  set senderAddress to item 1 of argv
  set recipientAddress to item 2 of argv
  set subjectText to item 3 of argv
  set bodyText to read (POSIX file (item 4 of argv)) as «class utf8»
  with timeout of 45 seconds
    tell application "Mail"
      set accountFound to false
      repeat with mailAccount in accounts
        if (enabled of mailAccount) and ((email addresses of mailAccount) contains senderAddress) then
          set accountFound to true
          exit repeat
        end if
      end repeat
      if not accountFound then error "La cuenta remitente no está habilitada en Mail."
      set outgoingMessage to make new outgoing message with properties {sender:senderAddress, subject:subjectText, content:bodyText, visible:false}
      tell outgoingMessage
        make new to recipient at end of to recipients with properties {address:recipientAddress}
      end tell
      if not (send outgoingMessage) then error "Mail no aceptó el envío."
      return "accepted"
    end tell
  end timeout
end run
`;

function pathsFor(root) {
  return {
    pipeline: resolve(root, process.env.CAREER_OPS_PIPELINE || 'data/pipeline.md'),
    state: join(root, 'data/job-email-alerts.json'),
  };
}

function canonicalUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('La oferta contiene una URL inválida'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('La oferta debe tener una URL pública HTTP o HTTPS');
  }
  if (url.hostname === 'linkedin.com' || url.hostname.endsWith('.linkedin.com')) {
    return canonicalLinkedInUrl(value);
  }
  url.hash = '';
  return url.href;
}

export function parseAlertOffers(text, { includeProcessed = false } = {}) {
  const offers = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const match = line.match(/^- \[([ x!])\] (.+)$/);
    if (!match || (!includeProcessed && match[1] !== ' ')) continue;
    const cells = match[2].split('|').map((cell) => cell.trim());
    const index = cells.findIndex((cell) => /^https?:\/\/\S+$/.test(cell));
    if (index < 0) continue;
    const url = canonicalUrl(cells[index]);
    const location = cells[index + 3] || '';
    offers.set(url, {
      url,
      company: cells[index + 1] || 'Empresa por confirmar',
      title: cells[index + 2] || 'Cargo por confirmar',
      location: /^\w+:\s/.test(location) ? '' : location,
    });
  }
  return [...offers.values()];
}

// When each offer was published (board date, day precision only) and when
// career-ops first detected it (LinkedIn ledger timestamp, else scan-history day).
export function offerDates(root, pipelineText) {
  const posted = new Map();
  const detected = new Map();
  const key = (url) => { try { return canonicalUrl(url); } catch { return null; } };
  const isDate = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value);
  for (const line of String(pipelineText).split(/\r?\n/)) {
    const url = key(line.match(/^- \[[ x!]\] (https?:\/\/\S+)/)?.[1] ?? '');
    const date = line.match(/\|\s*posted:\s*(\d{4}-\d{2}-\d{2})/)?.[1];
    if (url && date) posted.set(url, date);
  }
  const ledger = join(root, 'data/linkedin-jobs.jsonl');
  if (existsSync(ledger)) {
    for (const line of readFileSync(ledger, 'utf8').split('\n')) {
      let job;
      try { job = JSON.parse(line); } catch { continue; }
      const url = key(job.url);
      if (!url) continue;
      if (isDate(job.published_date)) posted.set(url, job.published_date.slice(0, 10));
      if (isDate(job.first_seen_at)) detected.set(url, job.first_seen_at);
    }
  }
  const history = join(root, 'data/scan-history.tsv');
  if (existsSync(history)) {
    const [header, ...rows] = readFileSync(history, 'utf8').split('\n');
    const columns = header.split('\t');
    const at = (name) => columns.indexOf(name);
    for (const row of rows) {
      const cells = row.split('\t');
      const url = key(cells[at('url')] ?? '');
      if (!url) continue;
      if (isDate(cells[at('posted_at')]) && !posted.has(url)) posted.set(url, cells[at('posted_at')].slice(0, 10));
      if (isDate(cells[at('first_seen')]) && !detected.has(url)) detected.set(url, cells[at('first_seen')].slice(0, 10));
    }
  }
  return { posted, detected };
}

function santiagoDay(date) {
  return date.toLocaleDateString('en-CA', { timeZone: 'America/Santiago' });
}

// First-detection timestamp for an offer that has none recorded yet. A
// day-only history date before today means an old backlog entry (midnight
// UTC of that day); anything else was found by the scan that just ran.
export function initialStamp(detected, now) {
  if (!detected) return now.toISOString();
  if (detected.length > 10) return detected;
  return detected < now.toISOString().slice(0, 10) ? `${detected}T00:00:00.000Z` : now.toISOString();
}

// Fresh = detected within maxHours and, when the board reports a posting day,
// published today or yesterday (Santiago time): boards only give the day.
export function isFresh({ stamp, posted }, maxHours, now) {
  if (now.getTime() - Date.parse(stamp) > maxHours * 3_600_000) return false;
  if (!posted) return true;
  const yesterday = santiagoDay(new Date(now.getTime() - 86_400_000));
  return posted >= yesterday;
}

// An offer whose description or evaluation failed was never judged. It stays in play
// this long after its detection, past the freshness window, so an evaluator that was
// down for a night does not silently cost the offers found meanwhile.
const RETRY_GRACE_HOURS = 72;

export function buildAlertMessage(offers) {
  const recommended = offers.filter((offer) => !offer.review_reason);
  const review = offers.filter((offer) => offer.review_reason);
  const blocks = (items) => items.map((offer, index) => [
    `${index + 1}. ${offer.title}`,
    `Empresa: ${offer.company}`,
    ...(offer.location ? [`Ubicación: ${offer.location}`] : []),
    ...(offer.fit_reason ? [`Por qué encaja: ${offer.fit_reason}`] : []),
    ...(offer.fit_warnings?.length ? [`Por confirmar: ${offer.fit_warnings.join('; ')}`] : []),
    ...(offer.review_reason ? [`Motivo de revisión: ${offer.review_reason}`] : []),
    offer.url,
  ].join('\n'));
  return {
    subject: review.length
      ? recommended.length
        ? `career-ops: ${recommended.length} ${recommended.length === 1 ? 'recomendada' : 'recomendadas'} y ${review.length} por revisar`
        : `career-ops: ${review.length} ${review.length === 1 ? 'oferta para revisar manualmente' : 'ofertas para revisar manualmente'}`
      : `career-ops: ${offers.length} ${offers.length === 1 ? 'oferta nueva' : 'ofertas nuevas'}`,
    body: [
      ...(recommended.length ? [
        recommended.every((offer) => offer.fit_reason)
          ? 'Ofertas recomendadas\n\nEstas ofertas coinciden con tu perfil de career-ops después de revisar sus descripciones. Las condiciones pendientes aparecen en cada caso. La vigencia debe confirmarse antes de postular.'
          : 'Estas ofertas nuevas pasaron los filtros configurados. Todavía no se ha evaluado su encaje detallado.',
        ...blocks(recommended),
      ] : []),
      ...(review.length ? [
        `Necesitan tu revisión\n\nTienes ${review.length} ${review.length === 1 ? 'oferta para revisar manualmente' : 'ofertas para revisar manualmente'}. No se pudo confirmar su encaje con tu perfil.`,
        ...blocks(review),
      ] : []),
      'Para revisarlas a fondo y preparar una postulación, pide "revisa las ofertas nuevas" en career-ops. Las postulaciones requieren tu revisión.',
    ].join('\n\n'),
  };
}

function readSettings(root) {
  const profile = load(readFileSync(getProfilePath(root), 'utf8'));
  const settings = profile?.job_alerts;
  if (!settings || settings.transport !== 'macos-mail') throw new Error('Configura job_alerts en config/profile.yml');
  for (const key of ['recipient', 'sender']) {
    if (typeof settings[key] !== 'string' || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(settings[key])) {
      throw new Error(`job_alerts.${key} debe contener una dirección válida`);
    }
  }
  return settings;
}

function readState(file) {
  if (!existsSync(file)) throw new Error('Inicializa las alertas con node scan-and-notify.mjs --init');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  if (state.version !== 1 || !Array.isArray(state.seen_urls) || !state.seen_urls.every((url) => typeof url === 'string')) {
    throw new Error('El registro de alertas no tiene un formato válido');
  }
  if (state.review_notified_urls !== undefined && (!Array.isArray(state.review_notified_urls)
      || !state.review_notified_urls.every((url) => typeof url === 'string'))) {
    throw new Error('El registro de avisos de revisión no tiene un formato válido');
  }
  return state;
}

export async function initializeAlerts({ root = getCareerOpsRoot() } = {}) {
  const paths = pathsFor(root);
  await withPipelineLock(paths.state, async () => {
    if (existsSync(paths.state)) return;
    const text = existsSync(paths.pipeline) ? readFileSync(paths.pipeline, 'utf8') : '';
    atomicWriteFile(paths.state, `${JSON.stringify({
      version: 1,
      initialized_at: new Date().toISOString(),
      seen_urls: parseAlertOffers(text, { includeProcessed: true }).map((offer) => offer.url),
    }, null, 2)}\n`);
  });
}

export async function sendMailMessage(settings, message) {
  const directory = mkdtempSync(join(tmpdir(), 'career-ops-mail-'));
  const bodyPath = join(directory, 'body.txt');
  try {
    writeFileSync(bodyPath, message.body, { mode: 0o600 });
    const result = await executeFile('/usr/bin/osascript', [
      '-e', MAIL_SCRIPT, settings.sender, settings.recipient, message.subject, bodyPath,
    ], { timeout: 60_000, maxBuffer: 128 * 1024 });
    if (result.stdout.trim() !== 'accepted') throw new Error('Mail no confirmó la aceptación del correo');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function notifyNewOffers({
  root = getCareerOpsRoot(),
  send = sendMailMessage,
  preview = false,
  selectMatches = selectProfileMatches,
  now = () => new Date(),
} = {}) {
  const settings = readSettings(root);
  if (!settings.enabled) return { count: 0, disabled: true };
  const portalsPath = resolve(root, process.env.CAREER_OPS_PORTALS || 'portals.yml');
  const portals = existsSync(portalsPath) ? load(readFileSync(portalsPath, 'utf8')) : {};
  const titleMatches = buildTitleFilter(portals?.title_filter);
  const blacklist = loadBlacklist(join(root, 'data/blacklist.md'));
  const paths = pathsFor(root);
  return withPipelineLock(paths.state, async () => {
    const state = readState(paths.state);
    const seen = new Set(state.seen_urls);
    const reviewNotified = new Set(state.review_notified_urls ?? []);
    const text = existsSync(paths.pipeline) ? readFileSync(paths.pipeline, 'utf8') : '';
    const maxHours = settings.max_offer_age_hours;
    if (maxHours !== undefined && (!Number.isInteger(maxHours) || maxHours < 1)) throw new Error('job_alerts.max_offer_age_hours debe ser un entero positivo');
    const pending = parseAlertOffers(text);
    let fresh = () => true;
    let owed = () => false;
    let stamps = null;
    let postedDays = new Map();
    if (maxHours) {
      const current = now();
      const { posted, detected } = offerDates(root, text);
      postedDays = posted;
      stamps = {};
      for (const offer of pending) stamps[offer.url] = state.first_seen_at?.[offer.url] ?? initialStamp(detected.get(offer.url), current);
      state.first_seen_at = stamps;
      if (!preview) atomicWriteFile(paths.state, `${JSON.stringify(state, null, 2)}\n`);
      fresh = (offer) => isFresh({ stamp: stamps[offer.url], posted: posted.get(offer.url) }, maxHours, current);
      if (settings.require_profile_fit) {
        const verdicts = fitVerdicts(root);
        owed = (offer) => verdicts.get(offer.url)?.retryable === true
          && current.getTime() - Date.parse(stamps[offer.url]) <= RETRY_GRACE_HOURS * 3_600_000;
      }
    }
    let offers = pending.filter((offer) => !seen.has(offer.url)
      && titleMatches(offer.title) && !findBlacklistEntry(blacklist, offer.company, offer.url) && (fresh(offer) || owed(offer)));
    // Newest first: the per-pass evaluation budget goes to the offers just detected,
    // and they lead the email.
    if (stamps) offers.sort((a, b) => Date.parse(stamps[b.url]) - Date.parse(stamps[a.url]));
    if (settings.require_profile_fit && offers.length) offers = await selectMatches(offers, { root, settings });
    offers = offers.filter((offer) => !offer.review_reason || !reviewNotified.has(offer.url));
    if (offers.length === 0) return { count: 0 };
    const message = buildAlertMessage(offers);
    if (preview) return { count: offers.length, message };
    await send(settings, message);
    atomicWriteFile(paths.state, `${JSON.stringify({
      ...state,
      last_sent_at: new Date().toISOString(),
      seen_urls: [...seen, ...offers.filter((offer) => !offer.review_reason).map((offer) => offer.url)],
      review_notified_urls: [...reviewNotified, ...offers.filter((offer) => offer.review_reason).map((offer) => offer.url)],
    }, null, 2)}\n`);
    // The offers the evaluator confirmed as a match go on to a full evaluation.
    const matches = offers.filter((offer) => offer.fit_reason && !offer.review_reason)
      .map((offer) => ({ ...offer, posted: postedDays.get(offer.url) }));
    return { count: offers.length, matches };
  }, { timeoutMs: settings.require_profile_fit ? 20 * 60_000 : 60_000, maxWaitMs: settings.require_profile_fit ? 30 * 60_000 : 120_000 });
}

// Pending rows the alerts will never act on again move to "Processed" with the
// reason, so "Pending" holds the offers still in play instead of every posting
// ever scanned. Two kinds of row go: one the profile fit rejected, once it is out
// of the alert window, and one detected more than `max_age_days` ago. A match
// stays, and so does an offer still owed an evaluation. Opt-in through
// job_alerts.prune_pending in config/profile.yml.
export async function prunePending({ root = getCareerOpsRoot(), now = () => new Date(), dryRun = false } = {}) {
  const settings = readSettings(root);
  const rule = settings.prune_pending;
  if (!rule?.enabled) return { moved: 0, disabled: true };
  const maxAgeDays = rule.max_age_days ?? 30;
  if (!Number.isInteger(maxAgeDays) || maxAgeDays < 1) throw new Error('job_alerts.prune_pending.max_age_days debe ser un entero positivo');
  const windowHours = settings.max_offer_age_hours ?? 24;
  const paths = pathsFor(root);
  if (!existsSync(paths.pipeline) || !existsSync(paths.state)) return { moved: 0 };
  const stamps = readState(paths.state).first_seen_at ?? {};
  const verdicts = fitVerdicts(root);
  return withPipelineLock(paths.pipeline, async () => {
    const lines = readFileSync(paths.pipeline, 'utf8').split('\n');
    const current = now().getTime();
    const kept = [];
    const moved = [];
    let section = null;
    let pendingHeading = null;
    let processedAt = -1;
    let blanks = 0;
    for (const line of lines) {
      const kind = line.startsWith('## ') ? sectionKind(line) : undefined;
      if (kind !== undefined) {
        section = kind;
        if (kind === 'pending') pendingHeading ??= line;
        if (kind === 'processed' && processedAt < 0) processedAt = kept.length;
      }
      const reason = section === 'pending' ? pruneReason(line, { stamps, verdicts, current, windowHours, maxAgeDays }) : null;
      if (reason) moved.push(`${line.replace(/^- \[ \]/, '- [x]').trimEnd()} | skipped: ${reason}`);
      // The rows that left would otherwise leave their blank separators piled up.
      else if (section === 'pending' && line.trim() === '' && kept.at(-1)?.trim() === '') blanks += 1;
      else kept.push(line);
    }
    if (dryRun || (moved.length === 0 && blanks === 0)) return { moved: moved.length, lines: moved };
    if (moved.length === 0) {
      // Only blank lines to tidy.
    } else if (processedAt < 0) {
      while (kept.length && kept.at(-1) === '') kept.pop();
      kept.push('', processedHeadingFor(pendingHeading ?? '## Pending'), '', ...moved, '');
    } else {
      const after = kept[processedAt + 1] === '' ? processedAt + 2 : processedAt + 1;
      kept.splice(after, 0, ...moved);
      if (kept.at(-1) !== '') kept.push('');
    }
    atomicWriteFile(paths.pipeline, kept.join('\n'));
    return { moved: moved.length, lines: moved };
  });
}

function pruneReason(line, { stamps, verdicts, current, windowHours, maxAgeDays }) {
  const cell = line.match(/^- \[ \] (https?:\/\/\S+)/)?.[1];
  if (!cell) return null;
  let url;
  try { url = canonicalUrl(cell); } catch { return null; }
  // A row the alert pass has not stamped yet (just scanned, or added by hand) is left alone.
  const age = current - Date.parse(stamps[url]);
  if (!Number.isFinite(age)) return null;
  const verdict = verdicts.get(url);
  if (verdict?.verdict === 'match') return null;
  if (verdict?.retryable && age <= RETRY_GRACE_HOURS * 3_600_000) return null;
  if (age > maxAgeDays * 86_400_000) return `sin gestión en ${maxAgeDays} días`;
  if (verdict?.verdict === 'reject' && age > windowHours * 3_600_000) return 'no calza con el perfil';
  return null;
}

// With the lid closed the Mac wakes for a few seconds every few minutes. A pass
// started then has its requests and evaluations cut by the next sleep, so it is
// skipped: the next pass with the machine awake picks everything up. A closed lid
// with an external display in use keeps the graphics on and is not asleep.
export async function machineAsleep(run = executeFile) {
  try {
    const [state, lid] = await Promise.all([
      run('/usr/bin/pmset', ['-g', 'systemstate'], { timeout: 5000 }),
      run('/usr/sbin/ioreg', ['-r', '-k', 'AppleClamshellState', '-d', '4'], { timeout: 5000 }),
    ]);
    return /Current System Capabilities are:/.test(state.stdout) && !/\bGraphics\b/.test(state.stdout)
      && /"AppleClamshellState" = Yes/.test(lid.stdout);
  } catch {
    return false;
  }
}

// Keeps the Mac from idle-sleeping while this pass runs; it ends with the pass.
function stayAwakeDuringPass() {
  try {
    const child = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
    child.once('error', () => {});
    child.unref();
  } catch {
    // Without caffeinate the pass runs as before.
  }
}

async function runScan(source, root = getCareerOpsRoot()) {
  const [script, ...args] = SCANS[source];
  const env = source === 'companies' ? { ...process.env, CAREER_OPS_PORTALS: writeCompanyPortals(root) } : process.env;
  await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [join(CODE_ROOT, script), ...args], {
      cwd: CODE_ROOT,
      env,
      stdio: 'inherit',
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`El escaneo ${source} terminó con ${signal || code}; las alertas pendientes se procesaron igual.`));
    });
  });
}

// A failed scan does not hold back alerts for offers that earlier runs already
// queued. The scan error is still reported once the alerts are out.
// The pass then reports on its own health, so a pipeline that keeps failing
// reaches the inbox instead of only the log. Last, with the alert already sent,
// the matches get their full evaluation.
export async function scanThenNotify(source, {
  scan = runScan, notify = notifyNewOffers, health = reportPipelineHealth, autoEvaluate = autoEvaluateMatches,
  prune = prunePending, root = getCareerOpsRoot(), now = () => new Date(),
} = {}) {
  const since = now();
  let scanError = null;
  try { await scan(source, root); } catch (error) { scanError = error; }
  let result;
  let notifyError = null;
  try { result = await notify({ root }); } catch (error) { notifyError = error; }
  try {
    await health({ root, source, scanError, since, settings: readSettings(root), send: sendMailMessage });
  } catch (error) {
    console.error(`Aviso: no se pudo revisar la salud de las alertas: ${error.message}`);
  }
  try {
    const pruned = await prune({ root });
    if (pruned.moved) console.log(`Pendientes: ${pruned.moved} ofertas sin gestión pasaron a procesadas.`);
  } catch (error) {
    console.error(`Aviso: no se pudieron ordenar las ofertas pendientes: ${error.message}`);
  }
  try {
    const evaluation = await autoEvaluate({ root, matches: result?.matches, settings: readSettings(root), send: sendMailMessage });
    if (evaluation.busy) console.log('Evaluación automática: otra corrida está evaluando; las ofertas quedaron en cola.');
    else if (!evaluation.disabled) console.log(`Evaluación automática: ${evaluation.evaluated} listas, ${evaluation.failed} fallidas.`);
  } catch (error) {
    console.error(`Aviso: la evaluación automática falló: ${error.message}`);
  }
  if (notifyError) throw notifyError;
  return { ...result, scanError };
}

const USAGE = `Uso: node scan-and-notify.mjs getonboard|linkedin|companies|--init|--preview|--test-email|--prune|--prune-preview

  getonboard | linkedin  Escanea esa fuente, envía las alertas y evalúa las ofertas que calzan.
  companies              Lo mismo, solo con las empresas seguidas en portals.yml (sin las bolsas).
  --init                 Inicializa el registro: las ofertas ya pendientes no se alertan.
  --preview              Evalúa las ofertas pendientes y muestra el correo, sin enviarlo.
  --test-email           Envía un correo de prueba.
  --prune                Mueve a "Processed" las pendientes rechazadas o antiguas (job_alerts.prune_pending).
  --prune-preview        Muestra cuántas se moverían, sin tocar data/pipeline.md.
  --help                 Muestra esta ayuda.`;

async function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return;
  }
  if (argv.length !== 1 || !['getonboard', 'linkedin', 'companies', '--init', '--preview', '--test-email', '--prune', '--prune-preview'].includes(argv[0])) {
    throw new Error(USAGE.split('\n')[0]);
  }
  const root = getCareerOpsRoot();
  if (argv[0].startsWith('--prune')) {
    const dryRun = argv[0] === '--prune-preview';
    const result = await prunePending({ root, dryRun });
    if (result.disabled) { console.log('Activa job_alerts.prune_pending.enabled en config/profile.yml.'); return; }
    const reasons = {};
    for (const line of result.lines ?? []) { const reason = line.split(' | skipped: ').at(-1); reasons[reason] = (reasons[reason] ?? 0) + 1; }
    for (const [reason, count] of Object.entries(reasons)) console.log(`${count}\t${reason}`);
    console.log(`Pendientes: ${result.moved} ofertas ${dryRun ? 'pasarían' : 'pasaron'} a procesadas.`);
    return;
  }
  if (argv[0] === '--init') {
    await initializeAlerts({ root });
    console.log('Registro de alertas inicializado. Las ofertas existentes no se enviarán de nuevo.');
    return;
  }
  if (argv[0] === '--test-email') {
    await sendMailMessage(readSettings(root), {
      subject: 'career-ops: prueba de alertas de ofertas',
      body: 'Este es un email de prueba de career-ops. Las alertas avisarán cuando los escaneos de Get on Board o LinkedIn encuentren ofertas nuevas que pasen los filtros. Las bolsas se escanean a las 10:00, 15:00, 19:00 y 23:00 de Santiago de Chile, y los portales de las empresas seguidas cada hora. LinkedIn se revisa cada media hora: las búsquedas de Chile cada dos horas y las de Latinoamérica cada doce. No se envían postulaciones automáticamente.',
    });
    console.log('Mail aceptó el email de prueba.');
    return;
  }
  if (SCANS[argv[0]]) {
    if (await machineAsleep()) {
      console.log('Equipo en reposo con la tapa cerrada: se omite esta pasada.');
      return;
    }
    stayAwakeDuringPass();
  }
  const result = SCANS[argv[0]]
    ? await scanThenNotify(argv[0], { root })
    : await notifyNewOffers({ root, preview: true });
  if (result.message) console.log(JSON.stringify(result.message, null, 2));
  console.log(`Alertas: ${result.count} ofertas${result.disabled ? ' (deshabilitadas)' : ''}.`);
  if (result.scanError) throw result.scanError;
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`Error de alertas: ${error.stderr?.trim() || error.message}`);
    process.exitCode = 1;
  });
}
