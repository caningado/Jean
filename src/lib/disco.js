// Espaço no disco de dados (/data no Render). Quando o disco enche, nenhuma foto nova é
// gravada (aconteceu em 07/12/2026). Aqui: medir o espaço, reconhecer o erro de disco cheio
// e avisar o dono no WhatsApp, sem repetir o aviso toda hora.
import fs from 'node:fs';
import { HttpError } from './util.js';

// Avisa quando sobra menos que isso (o que vier primeiro).
const WARN_PCT = 90;
const WARN_FREE = 300 * 1024 * 1024;
// No máximo um aviso a cada 6 horas.
const WARN_EVERY = 6 * 3600 * 1000;

export function diskInfo(dir) {
  try {
    const s = fs.statfsSync(dir);
    const total = s.blocks * s.bsize;
    const free = s.bavail * s.bsize;
    if (!total) return null;
    return { total, free, used_pct: Math.round(((total - free) / total) * 100) };
  } catch {
    return null;
  }
}

export const isDiskFull = (err) => err?.code === 'ENOSPC' || err?.code === 'EDQUOT' || /SQLITE_FULL|database or disk is full/i.test(String(err?.message || ''));

export const DISK_FULL_MESSAGE = 'O disco do servidor está cheio: a foto não foi salva. Aumente o disco no Render (veja Menu › Backup).';

const gb = (bytes) => (bytes / 1024 ** 3).toFixed(bytes < 10 * 1024 ** 3 ? 1 : 0).replace('.', ',');

export function diskLow(info) {
  return Boolean(info) && (info.used_pct >= WARN_PCT || info.free < WARN_FREE);
}

const lastWarn = new WeakMap();
// Manda o aviso ao dono (exceção ao Jay em silêncio, como o VIN). full = já deu erro de disco cheio.
export async function warnOwner(ctx, { full = false, now = Date.now() } = {}) {
  const last = lastWarn.get(ctx) || 0;
  if (now - last < WARN_EVERY) return false;
  lastWarn.set(ctx, now);
  const info = diskInfo(ctx.config.dataDir);
  const size = info ? ` (${gb(info.total - info.free)} GB de ${gb(info.total)} GB usados, ${info.used_pct}%)` : '';
  const text = [
    full ? '⚠️ *Disco do servidor cheio*: fotos e arquivos novos NÃO estão sendo salvos.' : '⚠️ *Disco do servidor quase cheio*: logo as fotos novas não vão ser salvas.',
    `Espaço${size}.`,
    'Para resolver: entre no Render › serviço do guincho › Disks e aumente o tamanho do disco (cada GB a mais custa cerca de US$ 0,25 por mês). Os dados continuam lá.',
  ].join('\n');
  ctx.log(full ? 'Disco cheio' : 'Disco quase cheio', info ? `${info.used_pct}%` : '');
  if (!ctx.send) return false;
  const owners = ctx.db.prepare("SELECT phone FROM users WHERE active = 1 AND role = 'dono'").all();
  for (const o of owners) await ctx.send(o.phone, text, { excecao: true }).catch(() => {});
  return true;
}

// Grava um arquivo na pasta de dados. Disco cheio: avisa o dono e devolve um erro claro.
export function writeData(ctx, file, buffer) {
  try {
    fs.writeFileSync(file, buffer);
  } catch (err) {
    if (!isDiskFull(err)) throw err;
    fs.rmSync(file, { force: true });
    warnOwner(ctx, { full: true }).catch(() => {});
    throw new HttpError(507, DISK_FULL_MESSAGE);
  }
}
