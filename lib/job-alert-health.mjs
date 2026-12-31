// Tells the owner by email when the alert pipeline itself is failing, so a dead
// evaluator or a board that stopped answering does not go unnoticed for days.
// A problem is reported once it persists (a single bad pass is normal) and then
// at most once every 24 hours while it lasts.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import net from 'node:net';
import { atomicWriteFile } from '../scan.mjs';

const SCAN_FAILURES_BEFORE_ALERT = 3;
const EVALUATOR_PASSES_BEFORE_ALERT = 2;
const UNREADABLE_PASSES_BEFORE_ALERT = 3;
// LinkedIn limits requests per address. A limited run is not a failed scan: the
// next pass asks again. It is a problem once a query has gone this many attempts
// in a row without an answer (four hours of passes every half hour).
const LINKEDIN_ATTEMPTS_BEFORE_ALERT = 8;
const REPEAT_AFTER_MS = 24 * 60 * 60_000;
const EVALUATOR_PORT = 8317;

function readJson(path, fallback) {
  try { return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback; } catch { return fallback; }
}

export function isPortOpen(port, host = '127.0.0.1') {
  return new Promise((done) => {
    const socket = net.connect({ port, host });
    socket.setTimeout(2000);
    socket.once('connect', () => { socket.destroy(); done(true); });
    for (const event of ['error', 'timeout']) socket.once(event, () => { socket.destroy(); done(false); });
  });
}

// What the profile-fit pass did since `since`: evaluations that reached the
// evaluator, and descriptions asked for, per board.
export function passActivity(root, since) {
  const entries = readJson(join(root, 'data/job-alert-fit.json'), {}).entries ?? {};
  const activity = { evaluated: 0, evaluatorFailed: 0, lastError: '', boards: {} };
  for (const [url, entry] of Object.entries(entries)) {
    if (!entry?.checked_at || Date.parse(entry.checked_at) < since.getTime()) continue;
    let host = '';
    try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { continue; }
    const board = activity.boards[host] ??= { read: 0, unreadable: 0 };
    const hasDescription = typeof entry.description === 'string';
    if (hasDescription) board.read += 1; else board.unreadable += 1;
    if (hasDescription && entry.retryable) { activity.evaluatorFailed += 1; activity.lastError = entry.error ?? activity.lastError; }
    else if (hasDescription) activity.evaluated += 1;
  }
  return activity;
}

export async function reportPipelineHealth({
  root, source, scanError, since, settings, send, now = () => new Date(), portOpen = isPortOpen,
}) {
  if (!settings?.enabled) return [];
  const statePath = join(root, 'data/job-alert-health.json');
  const saved = readJson(statePath, {});
  const state = {
    version: 1,
    scan_failures: { ...saved.scan_failures },
    evaluator_failed_passes: saved.evaluator_failed_passes ?? 0,
    unreadable_passes: { ...saved.unreadable_passes },
    last_alert_at: { ...saved.last_alert_at },
  };
  const problems = [];

  state.scan_failures[source] = scanError ? (state.scan_failures[source] ?? 0) + 1 : 0;
  if (state.scan_failures[source] >= SCAN_FAILURES_BEFORE_ALERT) {
    problems.push({ key: `scan:${source}`, text: `El escaneo "${source}" lleva ${state.scan_failures[source]} corridas seguidas fallando. Último error: ${String(scanError.message).slice(0, 200)}` });
  }

  const queries = readJson(join(root, 'data/linkedin-query-state.json'), {}).queries;
  const blocked = Object.entries(queries && typeof queries === 'object' ? queries : {})
    .filter(([, query]) => (query?.failed_attempts ?? 0) >= LINKEDIN_ATTEMPTS_BEFORE_ALERT);
  if (blocked.length) {
    const attempts = Math.max(...blocked.map(([, query]) => query.failed_attempts));
    const reason = blocked[0][1].last_failure?.reason === 'rate_limited' ? 'límite de peticiones (HTTP 429)' : String(blocked[0][1].last_failure?.reason ?? 'sin detalle');
    problems.push({ key: 'linkedin-blocked', text: `LinkedIn lleva ${attempts} intentos seguidos sin responder la búsqueda ${blocked.map(([name]) => `"${name}"`).join(', ')}. Motivo: ${reason}. Sus ofertas no entran mientras tanto.` });
  }

  const activity = passActivity(root, since);
  if (activity.evaluated > 0) state.evaluator_failed_passes = 0;
  else if (activity.evaluatorFailed > 0) {
    state.evaluator_failed_passes += 1;
    const proxyUp = await portOpen(EVALUATOR_PORT);
    if (!proxyUp) {
      problems.push({ key: 'evaluator', text: `El evaluador de ofertas está caído: el servicio local del puerto ${EVALUATOR_PORT} no responde. Ninguna oferta se evalúa ni genera alerta hasta que vuelva.` });
    } else if (state.evaluator_failed_passes >= EVALUATOR_PASSES_BEFORE_ALERT) {
      problems.push({ key: 'evaluator', text: `El evaluador falló en todas las ofertas de las últimas ${state.evaluator_failed_passes} pasadas. Último error: ${activity.lastError || 'sin detalle'}` });
    }
  }

  for (const [host, board] of Object.entries(activity.boards)) {
    if (board.read > 0) state.unreadable_passes[host] = 0;
    else if (board.unreadable > 0) state.unreadable_passes[host] = (state.unreadable_passes[host] ?? 0) + 1;
    if (state.unreadable_passes[host] >= UNREADABLE_PASSES_BEFORE_ALERT) {
      problems.push({ key: `unreadable:${host}`, text: `No se pudo leer la descripción de ninguna oferta de ${host} en las últimas ${state.unreadable_passes[host]} pasadas. Puede que el sitio haya cambiado su página; sus ofertas no generan alertas mientras tanto.` });
    }
  }

  const current = now();
  const due = problems.filter((problem) => {
    const last = state.last_alert_at[problem.key];
    return !last || current.getTime() - Date.parse(last) >= REPEAT_AFTER_MS;
  });
  if (due.length) {
    await send(settings, {
      subject: 'career-ops: las alertas de ofertas tienen un problema',
      body: [
        'El sistema de alertas de ofertas detectó problemas que no se resolvieron solos:',
        '',
        ...due.map((problem) => `- ${problem.text}`),
        '',
        'Mientras duren, pueden estar perdiéndose ofertas. Este aviso se repite como máximo una vez al día por problema.',
      ].join('\n'),
    });
    for (const problem of due) state.last_alert_at[problem.key] = current.toISOString();
  }
  atomicWriteFile(statePath, `${JSON.stringify(state, null, 2)}\n`);
  return due.map((problem) => problem.key);
}
