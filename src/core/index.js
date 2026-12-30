// Núcleo: equipe, contatos (agenda) e serviços. Todos os outros módulos se apoiam nele.
import fs from 'node:fs';
import express from 'express';
import { FlowError } from './bot.js';
import { repairEncodedNames } from './data.js';
import { hashPin, verifyPin, signToken } from '../lib/auth.js';
import { collectAlerts, servicesBlocked } from '../lib/daily.js';
import { priceSuggestion } from './preco.js';
import { routeMiles, routeLines } from '../lib/rotas.js';
import { checkName, checkPhone, checkLocation, checkVehicle, checkPlate, checkMiles, checkServicePrice, FREE, isMapReference } from '../lib/validate.js';
import { normalizePhone, parseMoney, formatMoney, simplify, HttpError, startOfDayIso, startOfWeekIso, startOfMonthIso, startOfYearIso, formatPhone, dayFormatter, weeksOfYear, weekYear, monthsOfYear, addDays } from '../lib/util.js';
import { speak, toWav, textoParaFala, MAX_FALA } from '../lib/tts.js';
import { zonedMidnight } from '../modules/planilha/index.js';

const migrations = [
  `CREATE TABLE users (
     id INTEGER PRIMARY KEY,
     name TEXT NOT NULL,
     phone TEXT NOT NULL UNIQUE,
     role TEXT NOT NULL CHECK (role IN ('dono', 'motorista')),
     pin_hash TEXT,
     active INTEGER NOT NULL DEFAULT 1,
     active_service_id INTEGER,
     created_at TEXT NOT NULL
   );
   CREATE TABLE contacts (
     id INTEGER PRIMARY KEY,
     name TEXT NOT NULL,
     phone TEXT UNIQUE,
     email TEXT,
     notes TEXT,
     source TEXT,
     created_at TEXT NOT NULL
   );
   CREATE TABLE services (
     id INTEGER PRIMARY KEY,
     driver_id INTEGER REFERENCES users(id),
     contact_id INTEGER REFERENCES contacts(id),
     pickup TEXT,
     dropoff TEXT,
     vehicle TEXT,
     plate TEXT,
     vin TEXT,
     vin_info TEXT,
     miles REAL,
     price_cents INTEGER,
     notes TEXT,
     status TEXT NOT NULL DEFAULT 'aberto' CHECK (status IN ('aberto', 'concluido', 'cancelado')),
     created_at TEXT NOT NULL,
     completed_at TEXT
   );
   CREATE INDEX services_driver ON services(driver_id, created_at);
   CREATE INDEX services_contact ON services(contact_id);
   CREATE TABLE conversations (
     user_id INTEGER PRIMARY KEY REFERENCES users(id),
     flow TEXT NOT NULL,
     step INTEGER NOT NULL,
     data TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );`,
  // Valores soltos do sistema (ex.: dia do último aviso da manhã).
  `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);`,
  // Status "pendente": serviço na fila, sem motorista trabalhando nele ainda.
  // O SQLite não muda um CHECK com ALTER TABLE; só acrescentar um valor permitido
  // não mexe nos dados gravados, então dá para trocar o texto da tabela direto.
  (db) => {
    const row = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'services'").get();
    if (row.sql.includes("'pendente'")) return;
    const OLD = "CHECK (status IN ('aberto', 'concluido', 'cancelado'))";
    if (!row.sql.includes(OLD)) throw new Error('Tabela de serviços diferente do esperado.');
    const version = db.prepare('PRAGMA schema_version').get().schema_version;
    db.exec('PRAGMA writable_schema = ON');
    try {
      db.prepare("UPDATE sqlite_schema SET sql = ? WHERE type = 'table' AND name = 'services'").run(
        row.sql.replace(OLD, "CHECK (status IN ('pendente', 'aberto', 'concluido', 'cancelado'))")
      );
      db.exec(`PRAGMA schema_version = ${version + 1}`);
    } finally {
      db.exec('PRAGMA writable_schema = OFF');
    }
  },
  // Endereços com apelido (oficinas, lojas...): "ribas" vira o endereço completo.
  `CREATE TABLE saved_places (
     id INTEGER PRIMARY KEY,
     nickname TEXT NOT NULL,
     key TEXT NOT NULL UNIQUE,
     address TEXT NOT NULL,
     created_at TEXT NOT NULL
   );`,
  // Empresa do motorista: Towing J&J (jj) ou Towing VIP (vip). Os serviços dele contam para ela.
  `ALTER TABLE users ADD COLUMN firm TEXT NOT NULL DEFAULT 'jj';`,
  // Número do serviço para o motorista: 1, 2, 3... recomeçando todo dia, contado na ordem em que
  // o serviço foi dado para ele. Os serviços antigos ganham o número pelo dia em que foram criados.
  (db) => {
    db.exec('ALTER TABLE services ADD COLUMN driver_ref INTEGER; ALTER TABLE services ADD COLUMN driver_ref_day TEXT;');
    const day = dayFormatter(process.env.TIME_ZONE || 'America/New_York');
    const count = new Map();
    const set = db.prepare('UPDATE services SET driver_ref = ?, driver_ref_day = ? WHERE id = ?');
    for (const s of db.prepare('SELECT id, driver_id, created_at FROM services WHERE driver_id IS NOT NULL ORDER BY id').all()) {
      const d = day(s.created_at);
      const key = `${s.driver_id}:${d}`;
      count.set(key, (count.get(key) || 0) + 1);
      set.run(count.get(key), d, s.id);
    }
  },
  // ADM que também faz serviço: aparece nas listas de motorista.
  `ALTER TABLE users ADD COLUMN drives INTEGER NOT NULL DEFAULT 0;`,
  // Apelido do cliente (ex.: "Luan mecânico"), para achar entre vários com o mesmo nome.
  `ALTER TABLE contacts ADD COLUMN nickname TEXT;`,
];

// As duas empresas do dono. O nome da J&J vem dos dados da invoice.
export const FIRM_IDS = ['jj', 'vip'];
export function firmName(ctx, id) {
  if (id === 'vip') return 'Towing VIP LLC';
  return ctx.api.invoice?.getCompany()?.name || ctx.config.companyName;
}

function checkFirm(value) {
  if (value === undefined || value === null || value === '') return null;
  if (!FIRM_IDS.includes(value)) throw new HttpError(400, 'Empresa inválida.');
  return value;
}

function publicUser(u) {
  if (!u) return null;
  return { id: u.id, name: u.name, phone: u.phone, role: u.role, drives: u.role === 'dono' && !!u.drives, active: !!u.active, firm: u.firm || 'jj' };
}

function requireOwner(req) {
  if (req.user.role !== 'dono') throw new HttpError(403, 'Só o ADM pode fazer isso.');
}

// O motorista só vê os próprios serviços; o dono vê todos (inclusive a fila).
function canSee(user, service) {
  return service && (user.role === 'dono' || service.driver_id === user.id);
}

// Grava uma mudança no serviço com as regras da fila, do limite em andamento, do fechamento e do
// cancelamento. Usado pela tela Editar/botões (PATCH) e pelos comandos de voz.
function saveServiceChange(ctx, user, service, body, motivoRaw = '') {
  const { data, db } = ctx;
  if (user.role !== 'dono') delete body.driver_id;
  // Fila: só o dono põe e tira serviço da fila geral (é ele quem escolhe o motorista).
  // O motorista mexe nos da fila dele: começa um, ou volta um em andamento para a fila dele.
  if (user.role !== 'dono') {
    if (service.status === 'pendente' && service.driver_id !== user.id) throw new HttpError(403, 'Só o ADM escolhe o motorista do serviço.');
    if (body.status === 'pendente' && service.status !== 'pendente') {
      if (service.status !== 'aberto') throw new HttpError(403, 'Serviço entregue ou cancelado não volta para Pendente. Fale com o ADM.');
      body.driver_id = user.id; // continua com ele, na fila dele
    }
  }
  if (service.status === 'pendente' && body.status === 'aberto' && !body.driver_id) body.driver_id = service.driver_id || user.id;
  // Volta para a fila geral: sem motorista (só o dono).
  if (body.status === 'pendente' && body.driver_id === undefined) body.driver_id = null;
  // Dono tirou o motorista de um serviço em andamento: volta para a fila geral (Pendente, sem motorista).
  if (body.driver_id === null && service.driver_id && (body.status ?? service.status) === 'aberto') body.status = 'pendente';
  // Começar (ou reabrir): no máximo config.maxActive em andamento por motorista.
  const starting = body.status === 'aberto' && service.status !== 'aberto';
  if (starting) checkCanStart(ctx, body.driver_id || service.driver_id || user.id, service.id);
  // Fechar: confere as regras da empresa (ex.: VIN obrigatório).
  const finishing = body.status === 'concluido' && service.status !== 'concluido';
  if (finishing) {
    const blocked = blockDone(ctx, { ...service, ...body });
    if (blocked) throw new HttpError(400, blocked.replace(/\*/g, ''));
  }
  // Cancelar: guarda o motivo nas observações e, se foi o motorista, avisa o dono.
  const cancelling = body.status === 'cancelado' && service.status !== 'cancelado';
  const motivo = cancelling ? String(motivoRaw || '').trim().slice(0, 300) : '';
  if (motivo) body.notes = [body.notes ?? service.notes, `Cancelado: ${motivo}`].filter(Boolean).join('\n');
  let updated = data.services.update(service.id, body, user.id);
  let notices = [];
  if (finishing) {
    notices = ctx.loaded.flatMap((mod) => mod.afterDone?.({ ctx, service: updated, user }) || []);
    updated = data.services.get(service.id);
  }
  if (cancelling && user.role !== 'dono' && ctx.send) {
    const text = `❌ ${user.name} cancelou o serviço #${ctx.data.services.code(service)}${service.contact_name ? ` (${service.contact_name})` : ''}.${motivo ? `\nMotivo: ${motivo}` : ''}`;
    for (const o of db.prepare("SELECT phone FROM users WHERE active = 1 AND role = 'dono'").all()) ctx.send(o.phone, text).catch(() => {});
  }
  if (service.status === 'pendente' && updated.status === 'aberto' && updated.driver_id) {
    if (!data.services.active({ id: updated.driver_id })) data.services.setActive(updated.driver_id, service.id);
  }
  // Dono passou para a fila de um motorista (ou trocou o motorista da fila): avisa.
  if (updated.status === 'pendente' && updated.driver_id && updated.driver_id !== service.driver_id) notifyAssigned(ctx, updated, user);
  // Saiu da mão de um motorista (ficou sem motorista ou foi para outro): deixa de ser o "em mãos" dele e ele é avisado.
  if (service.driver_id && updated.driver_id !== service.driver_id) {
    db.prepare('UPDATE users SET active_service_id = NULL WHERE id = ? AND active_service_id = ?').run(service.driver_id, service.id);
    if (['pendente', 'aberto'].includes(service.status)) notifyUnassigned(ctx, service, user);
  }
  if (body.status && body.status !== 'aberto') {
    db.prepare('UPDATE users SET active_service_id = NULL WHERE active_service_id = ?').run(service.id);
  }
  return { updated, notices };
}

// Algum módulo impede fechar o serviço? (ex.: empresa que exige o VIN)
function blockDone(ctx, service) {
  for (const mod of ctx.loaded) {
    const msg = mod.blockDone?.({ ctx, service });
    if (msg) return msg;
  }
  return null;
}

// Fila do motorista: serviço "pendente" que já tem motorista. Ele escolhe qual começa;
// em andamento ao mesmo tempo, no máximo config.maxActive (padrão 2).
const maxActive = (ctx) => ctx.config.maxActive || 2;
function activeCount(ctx, driverId, exceptId = 0) {
  return ctx.db.prepare("SELECT COUNT(*) AS n FROM services WHERE driver_id = ? AND status = 'aberto' AND id <> ?").get(driverId, exceptId).n;
}
function checkCanStart(ctx, driverId, serviceId = 0) {
  if (activeCount(ctx, driverId, serviceId) < maxActive(ctx)) return;
  const name = ctx.data.users.get(driverId)?.name || 'O motorista';
  throw new HttpError(409, `${name} já tem ${maxActive(ctx)} serviços em andamento. Entregue um antes de começar outro.`);
}

// O dono passa um serviço para um motorista: entra na fila dele (ainda não começa).
function assignService(ctx, service, driverId, by = null) {
  return ctx.data.services.update(service.id, { status: 'pendente', driver_id: driverId }, by);
}

// O motorista começa um serviço da fila dele: vira "em andamento" (respeitando o limite).
function takeService(ctx, service, driverId) {
  checkCanStart(ctx, driverId, service.id);
  const updated = ctx.data.services.update(service.id, { status: 'aberto', driver_id: driverId }, driverId);
  // Vira o serviço "em mãos" do motorista, se ele não está com outro.
  const current = ctx.data.services.active({ id: driverId });
  if (!current) ctx.data.services.setActive(driverId, service.id);
  return updated;
}

// Avisa o motorista que o dono passou um serviço da fila para ele (se o WhatsApp estiver ligado).
async function notifyAssigned(ctx, service, byUser) {
  if (!ctx.send || service.driver_id === byUser.id) return;
  const driver = ctx.data.users.get(service.driver_id);
  if (!driver) return;
  try {
    await ctx.send(driver.phone, [`🚚 ${byUser.name} passou um serviço para a sua fila.`, ctx.data.services.describe(service, driver), `Para começar, mande *abrir ${ctx.data.services.ref(service, driver)}* (ou toque em Começar no painel).`].join('\n\n'));
  } catch (err) {
    ctx.log(`Não consegui avisar ${driver.name} do serviço #${service.id}`, err);
  }
}

// Avisa o motorista que o dono tirou um serviço dele (deixou sem motorista ou passou para outro).
async function notifyUnassigned(ctx, before, byUser) {
  if (!ctx.send || before.driver_id === byUser.id) return;
  const driver = ctx.data.users.get(before.driver_id);
  if (!driver) return;
  const who = before.contact_name || before.vehicle;
  try {
    await ctx.send(driver.phone, `↩️ ${byUser.name} tirou o serviço #${ctx.data.services.ref(before, driver)}${who ? ` (${who})` : ''} de você. Não precisa fazer esse.`);
  } catch (err) {
    ctx.log(`Não consegui avisar ${driver.name} do serviço #${before.id}`, err);
  }
}

function periodStart(ctx, period) {
  return period === 'mes' ? startOfMonthIso(ctx.config.timeZone) : startOfDayIso(ctx.config.timeZone);
}

// Junta o resumo do núcleo com o que cada módulo acrescenta (pagamentos, despesas...).
function buildSummary(ctx, { since, userId }) {
  // Pendente sem motorista (pode ser só cotação) não entra nos totais.
  const list = ctx.data.services.list({ since, driverId: userId, hideCancelled: true, hideQuotes: true, limit: 10000 });
  const summary = {
    services: list.length,
    delivered: list.filter((s) => s.status === 'concluido').length,
    billed_cents: list.reduce((sum, s) => sum + (s.price_cents || 0), 0),
    miles: list.reduce((sum, s) => sum + (s.miles || 0), 0),
  };
  for (const mod of ctx.loaded) {
    if (mod.summary) Object.assign(summary, mod.summary({ ctx, since, userId }));
  }
  return summary;
}

function summaryText(ctx, summary, title) {
  const lines = [
    `*${title}*`,
    `Serviços: ${summary.services} (${summary.delivered} entregues)`,
    `Faturado: ${formatMoney(summary.billed_cents)}`,
  ];
  if (summary.miles) lines.push(`Milhas: ${Math.round(summary.miles * 10) / 10}`);
  for (const mod of ctx.loaded) {
    if (mod.summaryLines) lines.push(...mod.summaryLines(summary));
  }
  return lines.join('\n');
}

// Palavras que são comandos: se o motorista mandar uma delas no meio do cadastro,
// o robô avisa em vez de salvar "ajuda" como endereço, por exemplo.
function rejectCommand(ctx, text) {
  const word = simplify(text).split(/\s+/)[0];
  if (word && ctx.commands.some((c) => c.names.includes(word))) {
    throw new FlowError('Você está no meio do cadastro de um serviço. Responda a pergunta, ou mande *cancelar*.');
  }
}

// Procura o endereço digitado no mapa. Link de mapa e localização 📍 já são exatos.
// Se o serviço de mapa estiver fora do ar, aceita como foi digitado.
// Apelido de endereço salvo ("ribas" → "643 Barry St..."). Sem acento e sem diferença de maiúscula.
export function savedPlace(ctx, text) {
  const key = simplify(text).replace(/\s+/g, ' ').trim();
  if (!key) return null;
  const found = ctx.db.prepare('SELECT * FROM saved_places WHERE key = ? OR address = ?').get(key, String(text).trim());
  if (found) return found;
  // Endereço de oficina/dealer: vale também o nome da empresa ("Moving"), não só o apelido dela.
  return placesWithNames(ctx).find((p) => p.company_name && simplify(p.company_name).replace(/\s+/g, ' ').trim() === key) || null;
}

// Endereços com apelido + o nome da empresa dona do endereço (quando é de uma oficina/dealer).
function placesWithNames(ctx) {
  const withCompanies = ctx.has('empresas');
  return ctx.db
    .prepare(
      withCompanies
        ? 'SELECT p.*, c.name AS company_name FROM saved_places p LEFT JOIN companies c ON c.place_id = p.id ORDER BY p.nickname COLLATE NOCASE'
        : 'SELECT p.*, NULL AS company_name FROM saved_places p ORDER BY p.nickname COLLATE NOCASE'
    )
    .all();
}

// Lista de endereços com apelido para o Claude: busca pelo apelido, nome da empresa ou parte do endereço.
function findPlaces(ctx, query) {
  const key = simplify(query || '').replace(/\s+/g, ' ').trim();
  const all = placesWithNames(ctx);
  if (!key) return all;
  const norm = (v) => simplify(v || '').replace(/\s+/g, ' ').trim();
  const exact = all.filter((p) => p.key === key || norm(p.company_name) === key);
  const rest = all.filter((p) => !exact.includes(p) && [p.nickname, p.company_name, p.address].some((v) => norm(v).includes(key)));
  return [...exact, ...rest];
}

// Cadastra um apelido novo ou muda o endereço de um que já existe (mesmas regras do painel).
// Endereço de oficina/dealer (vem da empresa): muda o endereço da empresa, que atualiza o apelido.
async function savePlace(ctx, { nickname: rawNick, address: rawAddress, addressOk = false }) {
  const nickname = checkName(rawNick, 'O apelido');
  const key = simplify(nickname).replace(/\s+/g, ' ').trim();
  let address = checkLocation(rawAddress, 'O endereço');
  const saved = savedPlace(ctx, address);
  if (saved && saved.key !== key) address = saved.address;
  else if (!addressOk) {
    const place = await resolvePlace(ctx, address);
    if (place.value) address = place.value;
    else {
      const { options } = place.check;
      if (!options.some((o) => o.toLowerCase() === address.toLowerCase())) {
        const err = new HttpError(
          400,
          options.length
            ? `Achei mais de um endereço no mapa para "${address}". Pergunte ao dono qual é e mande de novo o escolhido.`
            : `Não achei "${address}" no mapa. Confira com o dono; se ele confirmar que está certo, mande de novo com endereco_conferido = true.`
        );
        err.options = options;
        throw err;
      }
    }
  }
  const existing = ctx.db.prepare('SELECT * FROM saved_places WHERE key = ?').get(key);
  const company = existing && ctx.has('empresas') ? ctx.db.prepare('SELECT * FROM companies WHERE place_id = ?').get(existing.id) : null;
  if (company && ctx.api.empresas?.setAddress) {
    ctx.api.empresas.setAddress(company.id, address);
  } else if (existing) {
    ctx.db.prepare('UPDATE saved_places SET address = ? WHERE id = ?').run(address, existing.id);
  } else {
    ctx.db.prepare('INSERT INTO saved_places (nickname, key, address, created_at) VALUES (?, ?, ?, ?)').run(nickname, key, address, new Date().toISOString());
  }
  const place = placesWithNames(ctx).find((p) => p.key === key) || ctx.db.prepare('SELECT * FROM saved_places WHERE key = ?').get(key);
  return { place, created: !existing, before: existing?.address || null };
}

async function resolvePlace(ctx, location) {
  const saved = savedPlace(ctx, location);
  if (saved) return { value: saved.address, notice: saved.address === String(location).trim() ? undefined : `📍 ${saved.nickname}: *${saved.address}*` };
  if (!ctx.geo || isMapReference(location)) return { value: location };
  const found = await ctx.geo.lookup(location);
  if (found.status === 'erro') return { value: location };
  // Um endereço só: aceita direto quando a pessoa já disse a cidade ou o CEP; senão pergunta se é esse.
  if (found.matches.length === 1 && sameCity(location, found.matches[0].label)) return { value: found.matches[0].label, notice: `📍 Achei no mapa: *${found.matches[0].label}*` };
  return { check: { query: location, options: found.matches.map((m) => m.label) } };
}

// "2775 Old Dixie Hwy Kissimmee" e "2775 Old Dixie Hwy, Kissimmee, FL 34744": mesma cidade.
function sameCity(typed, label) {
  const text = simplify(typed);
  const zip = String(label).match(/\b(\d{5})\b(?!.*\d{5})/)?.[1];
  if (zip && text.includes(zip)) return true;
  const parts = String(label).split(',').map((p) => simplify(p.trim()));
  const city = parts.length >= 3 ? parts[parts.length - 2] : null;
  return Boolean(city && text.includes(city));
}

// Dois passos para um local (retirada ou destino): o local e, se precisar, a escolha
// entre os endereços achados no mapa (ou o aviso de que não achou).
function placeSteps(key, what, askText, { optional = false } = {}) {
  const checkKey = `${key}_check`;
  const resolve = async (ctx, data, text) => {
    rejectCommand(ctx, text);
    // Apelido curto ("SS") não passa na conferência de endereço: troca antes.
    const place = await resolvePlace(ctx, savedPlace(ctx, text) ? text : checkLocation(text, what));
    if (place.check) return place.check;
    data[key] = place.value;
    if (place.notice) data._notice = place.notice;
    return null;
  };
  return [
    {
      key,
      optional,
      ask: () => askText,
      async parse(text, { ctx, data }) {
        data[checkKey] = await resolve(ctx, data, text);
        return data[key] ?? null;
      },
    },
    {
      key: checkKey,
      skip: (data) => !data[checkKey],
      again: (data) => Boolean(data[checkKey]),
      ask(data) {
        const { query, options } = data[checkKey];
        if (!options.length) {
          return (
            `⚠️ Não achei "${query}" no mapa.\n` +
            'Confira o número, a rua e a cidade e mande de novo, cole o link do mapa ou envie a localização 📍.\n' +
            'Se estiver certo assim, mande *0* para usar como digitei.'
          );
        }
        const lines = options.map((label, i) => `*${i + 1}* ${label}`);
        if (options.length === 1) return `📍 Achei no mapa: *${options[0]}*\nÉ esse? Mande *1* para confirmar, *0* para usar como digitei, ou digite o endereço certo (com a cidade).`;
        return `Achei mais de um endereço para "${query}". Qual é?\n${lines.join('\n')}\n*0* usar como digitei\nOu digite o endereço de novo.`;
      },
      async parse(text, { ctx, data }) {
        const { query, options } = data[checkKey];
        const answer = text.trim();
        if (/^\d{1,2}$/.test(answer) && Number(answer) <= options.length) {
          const n = Number(answer);
          data[key] = n === 0 ? query : options[n - 1];
          return null;
        }
        return resolve(ctx, data, text);
      },
    },
  ];
}

// Mostra o cliente escolhido (já existente ou novo) enquanto o serviço não foi salvo.
function draftClient(ctx, data) {
  const c = data.client || {};
  if (c.id) {
    const contact = ctx.data.contacts.get(c.id);
    return `${contact.name}${contact.phone ? ' ' + formatPhone(contact.phone) : ''}`;
  }
  return [c.name, c.phone ? formatPhone(c.phone) : null].filter(Boolean).join(' ') + ' (novo)';
}

function draftSummary(ctx, data) {
  const { vehicle, plate } = splitVehicle(data.vehicle);
  const lines = [`Cliente: ${draftClient(ctx, data)}`, `Retirada: ${data.pickup}`];
  if (data.dropoff) lines.push(`Destino: ${data.dropoff}`);
  if (vehicle) lines.push(`Veículo: ${[vehicle, plate].filter(Boolean).join(' · ')}`);
  if (data.miles != null) lines.push(`Milhas: ${data.miles}`);
  if (data.price_cents != null) lines.push(`Valor: ${data.price_cents === 0 ? 'Free ($0)' : formatMoney(data.price_cents)}`);
  return lines.join('\n');
}

const flows = {
  novo: {
    steps: [
      {
        key: 'client',
        ask: () => 'Novo serviço 🚛\nQual o *telefone* ou o *nome* do cliente? (pode ser só os *4 últimos números* do celular)\n(mande *cancelar* a qualquer momento)',
        parse(text, { ctx }) {
          rejectCommand(ctx, text);
          const { contacts } = ctx.data;
          const digits = text.replace(/\D/g, '');
          // Só os 4 últimos números do celular: procura na agenda.
          if (/^\d{4}$/.test(text.trim())) {
            const ends = ctx.db.prepare("SELECT id FROM contacts WHERE phone LIKE '%' || ? ORDER BY name COLLATE NOCASE").all(digits);
            if (ends.length === 1) return { id: ends[0].id };
            if (ends.length > 1) return { name: null, byDigits: digits, candidates: ends.map((c) => c.id).slice(0, 9) };
            throw new FlowError(`Não achei ninguém na agenda com celular terminando em ${digits}. Mande o telefone completo ou o nome.`);
          }
          // Tem número: precisa ser um telefone completo.
          if (digits.length >= 3) {
            const phone = checkPhone(text);
            const existing = contacts.byPhone(phone);
            if (existing) return { id: existing.id };
            const rest = text.replace(/[\d()+\-.]/g, ' ').trim();
            return { phone, name: rest ? checkName(rest, 'O nome do cliente') : null };
          }
          const name = checkName(text, 'O nome do cliente');
          // Apelido de empresa (ex.: "ss" = Super Speed): quem pede por ela.
          const co = ctx.has('empresas') && ctx.db.prepare('SELECT * FROM companies').all().find((c) => c.nickname && simplify(c.nickname) === simplify(name));
          if (co) {
            const people = ctx.db.prepare('SELECT id FROM contacts WHERE company_id = ? ORDER BY name COLLATE NOCASE').all(co.id);
            if (people.length === 1) return { id: people[0].id };
            if (people.length > 1) return { name: co.name, candidates: people.map((c) => c.id).slice(0, 9) };
            const contact = contacts.create({ name: co.name });
            ctx.db.prepare('UPDATE contacts SET company_id = ? WHERE id = ?').run(co.id, contact.id);
            return { id: contact.id };
          }
          const found = contacts.search(name, 9);
          const exact = found.filter((c) => simplify(c.name) === simplify(name));
          if (exact.length === 1) return { id: exact[0].id };
          if (found.length === 1) return { id: found[0].id };
          // Mais de um cliente com esse nome (ex.: duas Marias): pergunta qual.
          if (found.length > 1) return { name, candidates: found.map((c) => c.id) };
          return { name };
        },
      },
      {
        key: 'client_pick',
        skip: (data) => !data.client.candidates,
        ask(data, ctx) {
          const lines = data.client.candidates.map((id, i) => {
            const c = ctx.data.contacts.get(id);
            return `*${i + 1}* ${c.name}${c.phone ? ' ' + formatPhone(c.phone) : ''}`;
          });
          if (data.client.byDigits) return `Achei mais de um cliente com celular terminando em ${data.client.byDigits}. Qual é?\n${lines.join('\n')}`;
          return `Achei mais de um cliente com esse nome. Qual é?\n${lines.join('\n')}\n*0* outro cliente (novo)`;
        },
        parse(text, { data }) {
          const n = Number(text.trim());
          const list = data.client.candidates;
          const min = data.client.byDigits ? 1 : 0;
          if (!Number.isInteger(n) || n < min || n > list.length) throw new FlowError(`Responda com um número de ${min} a ${list.length}.`);
          data.client = n === 0 ? { name: data.client.name } : { id: list[n - 1] };
          return n;
        },
      },
      {
        key: 'client_name',
        // Cliente novo que veio só com telefone: pergunta o nome.
        skip: (data) => Boolean(data.client.id || data.client.name),
        ask: (data) => `Cliente novo (${formatPhone(data.client.phone)}). Qual o *nome* dele?`,
        parse(text, { ctx, data }) {
          rejectCommand(ctx, text);
          data.client.name = checkName(text, 'O nome do cliente');
          return data.client.name;
        },
      },
      {
        key: 'client_phone',
        optional: true,
        // Cliente novo que veio só com nome: pergunta o telefone.
        skip: (data) => Boolean(data.client.id || data.client.phone),
        ask: (data) => `Cliente novo: *${data.client.name}*. Qual o *telefone* dele? (ou *pular*)`,
        parse(text, { ctx, data }) {
          const phone = checkPhone(text);
          const other = ctx.data.contacts.byPhone(phone);
          if (other) throw new FlowError(`Esse telefone já é do cliente ${other.name}. Mande outro, ou *pular*.`);
          data.client.phone = phone;
          return phone;
        },
      },
      ...placeSteps('pickup', 'O local de retirada', 'Onde vai *pegar* o veículo? Mande o endereço, cole o link do mapa ou envie a localização 📍'),
      ...placeSteps('dropoff', 'O destino', 'Para onde vai *levar*? Mande o endereço, cole o link do mapa ou envie a localização 📍 (ou *pular*)', {
        optional: true,
      }),
      {
        key: 'vehicle',
        optional: true,
        ask: () => 'Qual o *veículo e a placa*? Ex: Honda Civic ABC1234 (ou *pular*)',
        parse(text, { ctx }) {
          rejectCommand(ctx, text);
          return checkVehicle(text);
        },
      },
      {
        key: 'miles',
        optional: true,
        // O Jay não pergunta as milhas (pedido do Caningado 23/10); se vierem no pedido, ficam.
        skip: () => true,
        ask: () => 'Quantas *milhas*? (ou *pular*)',
        parse: (text) => checkMiles(text.replace(/mi(les|lhas)?/i, '')),
      },
      {
        key: 'price_cents',
        optional: true,
        // Antes de perguntar o valor: milhas pelo Google Maps (quando tem a chave e os dois endereços).
        async prepare(data, ctx) {
          if (data.miles != null || data._route_done || !data.pickup || !data.dropoff) return;
          data._route_done = true;
          const r = await routeMiles(ctx, data.pickup, data.dropoff);
          if (r && r.miles > 0 && r.miles <= 1000) Object.assign(data, { miles: r.miles, _route: r });
        },
        ask(data, ctx) {
          const r = data._route;
          const minutes = data._sem_pedagio ? r?.sem_pedagio?.minutes : r?.minutes;
          const s = priceSuggestion(ctx, data.miles, { contactId: data.client?.id, minutes });
          const which = r?.has_tolls && r.sem_pedagio ? (data._sem_pedagio ? '\nUsei as milhas da rota *sem pedágio* (mande *com pedágio* para trocar).' : '\nUsei as milhas da rota *com pedágio* (mande *sem pedágio* para trocar).') : '';
          const route = r ? routeLines(r, '*').join('\n') + which + '\n' : '';
          return s
            ? `${route}Qual o *valor* do serviço? ${s.texto.replace(/^Sugestão (\S+)/, 'Sugiro *$1*')} Mande *ok* para aceitar, outro valor, ou *pular*.`
            : `${route}Qual o *valor* do serviço em dólar? (*free* se não cobrar, ou *pular*)`;
        },
        // Trocou de rota (com/sem pedágio): pergunta o valor de novo com as milhas da outra rota.
        again: (data) => Boolean(data._switch),
        parse(text, { ctx, data }) {
          delete data._switch;
          const r = data._route;
          const t = simplify(text);
          if (r?.sem_pedagio && /^(sem|com) pedagio$/.test(t)) {
            data._sem_pedagio = t.startsWith('sem');
            data.miles = data._sem_pedagio ? r.sem_pedagio.miles : r.miles;
            data._switch = true;
            return null;
          }
          const suggestion = suggestPrice(ctx, data.miles, { contactId: data.client?.id });
          if (simplify(text) === 'ok' && suggestion != null) return suggestion;
          if (!FREE.test(text) && !/^\$?\s*[\d.,]+\s*$/.test(text.trim())) throw new FlowError('Mande só o valor em dólar (Ex: 150 ou 150.50), ou *free* se não cobrar.');
          return checkServicePrice(text);
        },
      },
      {
        key: 'confirmed',
        ask: (data, ctx) => `Confere?\n\n${draftSummary(ctx, data)}\n\nMande *sim* para salvar ou *cancelar* para descartar.`,
        parse(text) {
          if (['sim', 's', 'ok', 'confirmar', 'salvar', 'isso'].includes(simplify(text))) return true;
          throw new FlowError('Mande *sim* para salvar, ou *cancelar* e depois *novo* para começar de novo.');
        },
      },
    ],
    async finish({ ctx, user, data }) {
      // O contato novo só é criado aqui, depois da confirmação.
      const client = data.client;
      const owner = user.role === 'dono';
      const contactId = client.id
        ? client.id
        : ctx.data.contacts.findOrCreate({ phone: client.phone || null, name: client.name, source: 'whatsapp' }).id;
      const { vehicle, plate } = splitVehicle(data.vehicle);
      let service = ctx.data.services.create({
        contact_id: contactId,
        pickup: data.pickup,
        dropoff: data.dropoff,
        vehicle,
        plate,
        miles: data.miles,
        price_cents: data.price_cents,
        // ADM pedindo serviço novo: entra na lista sem motorista (pedido do Caningado 23/10).
        driver_id: owner ? null : user.id,
        status: owner ? 'pendente' : 'aberto',
      }, user.id);
      ctx.data.services.setActive(user.id, service.id);
      // VIN lido de uma foto antes de abrir o serviço.
      const withVin = await ctx.api.vin?.attachPending(user, service);
      if (withVin) service = withVin;
      // Gate pass mandado pelo WhatsApp antes de criar o serviço.
      if (data._notes && !service.notes) service = ctx.data.services.update(service.id, { notes: data._notes });
      if (data._doc && ctx.api.fotos && fs.existsSync(data._doc.file)) {
        ctx.api.fotos.saveDoc({ serviceId: service.id, buffer: fs.readFileSync(data._doc.file), mime: data._doc.mime, name: data._doc.name, userId: user.id });
        fs.rmSync(data._doc.file, { force: true });
      }
      const hints = ctx.serviceHints.length ? '\n\n' + ctx.serviceHints.join('\n') : '';
      if (owner) return `✅ Serviço #${ctx.data.services.ref(service, user)} criado, na lista *sem motorista*.\n\n${ctx.data.services.describe(service, user)}\n\nPara passar a um motorista, abra o serviço no painel e escolha o motorista.`;
      return `✅ Serviço #${ctx.data.services.ref(service, user)} criado.\n\n${ctx.data.services.describe(service, user)}${hints}\nQuando entregar, mande *entregue*.`;
    },
  },
};

// Valor sugerido (aprende com os serviços já feitos; sem histórico, usa a tabela). Só sugestão.
export function suggestPrice(ctx, miles, who = {}) {
  return priceSuggestion(ctx, miles, who)?.cents ?? null;
}

// Milhas de carro pelo Google Maps, prontas para gravar no serviço (null quando não deu).
export async function autoMiles(ctx, pickup, dropoff) {
  const r = await routeMiles(ctx, pickup, dropoff);
  return r && r.miles > 0 && r.miles <= 1000 ? r.miles : null;
}

// "Honda Civic ABC1234" -> veículo "Honda Civic", placa "ABC1234".
export function splitVehicle(text) {
  if (!text) return { vehicle: null, plate: null };
  const parts = text.trim().split(/\s+/);
  const last = parts[parts.length - 1];
  // Placa: 5 a 8 letras/números misturados ("F150" e "F-150" são modelos, não placas).
  if (parts.length > 1 && /^[A-Z0-9]{5,8}$/i.test(last) && /\d/.test(last) && /[A-Z]/i.test(last)) {
    return { vehicle: parts.slice(0, -1).join(' '), plate: last.toUpperCase() };
  }
  return { vehicle: text.trim(), plate: null };
}

const commands = [
  {
    names: ['ajuda', 'menu', 'help'],
    help: '*ajuda* – mostra esta lista',
    run: ({ ctx }) => ['*Comandos*', ...ctx.commands.map((c) => c.help).filter(Boolean)].join('\n'),
  },
  {
    names: ['novo', 'nova', 'chamado'],
    blockable: true, // fica suspenso se o motorista está devendo a milhagem
    help: '*novo* – registrar um serviço',
    run: ({ ctx, user }) => ctx.bot.startFlow(user, 'novo'),
  },
  {
    names: ['atual', 'servico', 'serviço'],
    blockable: true, // fica suspenso se o motorista está devendo a milhagem
    help: '*atual* – ver o serviço em andamento',
    run({ ctx, user }) {
      const service = ctx.data.services.active(user);
      return service ? ctx.data.services.describe(service, user) : 'Nenhum serviço em andamento. Mande *novo* para começar.';
    },
  },
  {
    names: ['entregue', 'fim', 'concluido', 'finalizar'],
    help: '*entregue* – finalizar o serviço em andamento',
    run({ ctx, user }) {
      const service = ctx.data.services.active(user);
      if (!service) return 'Nenhum serviço em andamento.';
      const blocked = blockDone(ctx, service);
      if (blocked) return blocked;
      ctx.data.services.update(service.id, { status: 'concluido' });
      ctx.data.services.setActive(user.id, null);
      const done = ctx.data.services.get(service.id);
      const pending = ctx.loaded.flatMap((m) => [...(m.afterDone?.({ ctx, service: done, user }) || []), ...(m.onServiceDone?.({ ctx, service }) || [])]);
      return [`🏁 Serviço #${ctx.data.services.ref(service, user)} entregue.`, ...pending].join('\n');
    },
  },
  {
    names: ['enderecos', 'endereços', 'apelidos'],
    help: '*endereços* – endereços com apelido (oficinas, lojas...)',
    run({ ctx }) {
      const list = ctx.db.prepare('SELECT * FROM saved_places ORDER BY nickname COLLATE NOCASE').all();
      if (!list.length) return 'Nenhum endereço com apelido ainda. O ADM cadastra no painel, em Menu › 📍 Endereços com apelido.';
      return ['📍 *Endereços com apelido*', ...list.map((p) => `• *${p.nickname}* – ${p.address}`), '', 'Na retirada ou no destino, é só mandar o apelido.'].join('\n');
    },
  },
  {
    names: ['fila'],
    help: '*fila* – serviços esperando (motorista: a sua fila; ADM: os sem motorista)',
    run({ ctx, user }) {
      if (user.role !== 'dono') {
        const mine = ctx.data.services.list({ status: 'pendente', driverId: user.id, limit: 20 }).sort((a, b) => (b.driver_ref_day || '').localeCompare(a.driver_ref_day || '') || (a.driver_seq || 1e9) - (b.driver_seq || 1e9));
        if (!mine.length) return 'Sua fila está vazia. 👍';
        const rows = mine.map((s) => `• *#${ctx.data.services.ref(s, user)}* ${s.contact_name || 'Sem cliente'} – ${String(s.pickup || '').replace(/https?:\/\/\S+/g, 'local no mapa')}${s.vehicle ? ` (${s.vehicle})` : ''}`);
        return [`📋 *Sua fila* (${mine.length})`, ...rows, '', `Para começar um, mande *abrir* e o número (no máximo ${maxActive(ctx)} em andamento).`].join('\n');
      }
      const list = ctx.data.services.list({ status: 'pendente', limit: 50 }).filter((s) => !s.driver_id).slice(0, 20);
      if (!list.length) return 'Nenhum serviço na fila. 👍';
      const lines = list.map((s) => `• *#${ctx.data.services.code(s)}* ${s.contact_name || 'Sem cliente'} – ${String(s.pickup || '').replace(/https?:\/\/\S+/g, 'local no mapa')}${s.vehicle ? ` (${s.vehicle})` : ''}`);
      return [`⏳ *Fila* (${list.length})`, ...lines, '', 'Para escolher o motorista, abra o serviço no painel.'].join('\n');
    },
  },
  {
    names: ['abrir', 'voltar'],
    blockable: true, // fica suspenso se o motorista está devendo a milhagem
    help: '*abrir 12* – voltar a mexer no serviço #12 (ou pelo código, ex.: *abrir K7M4QX*)',
    run({ ctx, user, args }) {
      const id = String(args[0] || '').replace('#', '').trim();
      const service = id && ctx.data.services.byRef(user, id);
      if (!canSee(user, service)) return 'Não achei esse serviço.';
      try {
        if (service.status === 'pendente') takeService(ctx, service, service.driver_id || user.id);
        else if (service.status !== 'aberto') {
          checkCanStart(ctx, service.driver_id || user.id, service.id);
          ctx.data.services.update(service.id, { status: 'aberto' });
        }
      } catch (err) {
        return err.message;
      }
      ctx.data.services.setActive(user.id, service.id);
      return `Ok, agora estou no serviço #${ctx.data.services.ref(service, user)}.`;
    },
  },
  {
    names: ['resumo'],
    help: '*resumo* ou *resumo mes* – números do dia ou do mês',
    run({ ctx, user, args }) {
      const period = simplify(args[0]) === 'mes' ? 'mes' : 'dia';
      const userId = user.role === 'dono' ? null : user.id;
      const summary = buildSummary(ctx, { since: periodStart(ctx, period), userId });
      const who = user.role === 'dono' ? 'empresa' : user.name;
      return summaryText(ctx, summary, `Resumo ${period === 'mes' ? 'do mês' : 'de hoje'} (${who})`);
    },
  },
];

const blank = (v) => v == null || String(v).trim() === '';
const optional = (v, check) => (blank(v) ? null : check(v));
const checkPin = (pin) => {
  if (!/^\d{4,8}$/.test(String(pin ?? ''))) throw new HttpError(400, 'O PIN precisa ter de 4 a 8 números.');
  return String(pin);
};

// Confere os campos de um serviço vindos do painel. Em edição (partial), só os que vieram.
// Painel: confere no mapa a retirada e o destino que mudaram. Troca pelo endereço
// completo quando acha um só; recusa quando não acha (a não ser com address_ok).
// Apelido curto ("SS", "mv") não passa na conferência de endereço: troca pelo endereço antes.
function expandNicknames(ctx, body) {
  for (const key of ['pickup', 'dropoff']) {
    const saved = typeof body[key] === 'string' && body[key].trim() && savedPlace(ctx, body[key]);
    if (saved) body[key] = saved.address;
  }
  return body;
}

async function checkPlaces(ctx, fields, body, current = {}) {
  for (const [key, what] of [['pickup', 'a retirada'], ['dropoff', 'o destino']]) {
    const value = fields[key];
    // Apelido salvo ("ribas"): troca pelo endereço completo.
    const saved = value && savedPlace(ctx, value);
    if (saved) {
      fields[key] = saved.address;
      continue;
    }
    if (!value || value === current[key] || body.address_ok || ctx.suggestedPlaces?.has(value)) continue;
    const place = await resolvePlace(ctx, value);
    if (place.value) {
      fields[key] = place.value;
      continue;
    }
    const { options } = place.check;
    if (options.some((o) => o.toLowerCase() === value.toLowerCase())) continue;
    const err = new HttpError(
      400,
      options.length
        ? `Achei mais de um endereço para ${what} "${value}". Escolha um da lista que aparece ao digitar.`
        : `Não achei ${what} "${value}" no mapa. Confira o número, a rua e a cidade.`
    );
    err.code = options.length ? 'endereco_varios' : 'endereco';
    err.options = options;
    throw err;
  }
}

function serviceFields(body, { partial = false } = {}) {
  const out = {};
  const has = (k) => !partial || body[k] !== undefined;
  if (has('pickup')) out.pickup = partial ? optional(body.pickup, (v) => checkLocation(v, 'O local de retirada')) : checkLocation(body.pickup, 'O local de retirada');
  if (has('dropoff')) out.dropoff = optional(body.dropoff, (v) => checkLocation(v, 'O destino'));
  if (has('vehicle')) out.vehicle = optional(body.vehicle, checkVehicle);
  if (has('plate')) out.plate = optional(body.plate, checkPlate);
  if (has('miles')) out.miles = optional(body.miles, checkMiles);
  if (has('price')) out.price_cents = optional(body.price, checkServicePrice);
  if (has('notes')) out.notes = blank(body.notes) ? null : String(body.notes).trim().slice(0, 1000);
  if (partial && body.status !== undefined) {
    if (!['pendente', 'aberto', 'concluido', 'cancelado'].includes(body.status)) throw new HttpError(400, 'Situação inválida.');
    out.status = body.status;
  }
  if (body.driver_id !== undefined) out.driver_id = Number(body.driver_id) || null;
  return out;
}

// Cria um serviço com as regras do painel (cliente, endereços, fila, motorista, toque duplo).
// Usado pela tela Novo serviço e pelo conector do Claude (MCP).
async function createService(ctx, user, rawBody) {
  const { data } = ctx;
  const blocked = servicesBlocked(ctx, user);
  if (blocked) throw new HttpError(423, blocked.replace(/\*/g, ''));
  const body = expandNicknames(ctx, rawBody || {});
  // Confere tudo antes de criar qualquer coisa.
  const fields = serviceFields(body);
  await checkPlaces(ctx, fields, body);
  // Sem milhas: calcula pelo Google Maps (quando tem a chave). O dono pode editar depois.
  if (fields.miles == null) fields.miles = await autoMiles(ctx, fields.pickup, fields.dropoff);
  let contactName = optional(body.contact_name, (v) => checkName(v, 'O nome do cliente'));
  const contactPhone = optional(body.contact_phone, checkPhone);
  let contactId = Number(body.contact_id) || null;
  // Apelido de empresa no nome do cliente (ex.: "SS"): vira a empresa.
  let companyId = Number(body.company_id) || null;
  if (!contactId && contactName && ctx.has('empresas')) {
    const co = ctx.db.prepare('SELECT * FROM companies').all().find((c) => c.nickname && simplify(c.nickname) === simplify(contactName));
    if (co) {
      contactName = co.name;
      companyId = co.id;
    }
  }
  const chosen = contactId && data.contacts.get(contactId);
  if (contactId && !chosen) throw new HttpError(400, 'Cliente não encontrado.');
  // Cliente escolhido da agenda sem telefone: guarda o telefone digitado.
  if (chosen && !chosen.phone && contactPhone && !data.contacts.byPhone(contactPhone)) data.contacts.update(chosen.id, { phone: contactPhone });
  // Mesmo nome de um contato que já existe: usa ele em vez de duplicar.
  const sameName = () => {
    if (!contactName) return null;
    const same = ctx.db.prepare('SELECT * FROM contacts').all().filter((c) => simplify(c.name) === simplify(contactName));
    return same.length === 1 ? same[0] : null;
  };
  if (!contactId && contactPhone) {
    const twin = !data.contacts.byPhone(contactPhone) && sameName();
    if (twin && !twin.phone) {
      data.contacts.update(twin.id, { phone: contactPhone });
      contactId = twin.id;
    } else contactId = data.contacts.findOrCreate({ phone: contactPhone, name: contactName }).id;
  } else if (!contactId && contactName) contactId = (sameName() || data.contacts.create({ name: contactName })).id;
  // Cliente novo de uma empresa: já fica ligado a ela.
  if (companyId && contactId && ctx.has('empresas') && ctx.db.prepare('SELECT 1 FROM companies WHERE id = ?').get(companyId)) {
    ctx.db.prepare('UPDATE contacts SET company_id = ? WHERE id = ? AND company_id IS NULL').run(companyId, contactId);
  }
  // Toque duplo no "Criar serviço": o MESMO pedido em menos de 30 s devolve o serviço já criado.
  // Só é o mesmo se tudo bate: cliente, retirada, destino, carro, placa e VIN. Vários carros no mesmo
  // lugar (ex.: 4 carros do leilão, 4 VINs) são serviços diferentes (Caningado 18/11).
  const since = new Date(Date.now() - 30 * 1000).toISOString();
  const vin = String(body.vin || '').trim().toUpperCase();
  const twinService = ctx.db
    .prepare(
      `SELECT id FROM services WHERE created_at >= ? AND IFNULL(contact_id, 0) = ? AND IFNULL(pickup, '') = ? AND IFNULL(dropoff, '') = ?
         AND IFNULL(vehicle, '') = ? AND IFNULL(plate, '') = ? AND (? = '' OR IFNULL(vin, '') IN ('', ?)) AND status IN ('aberto', 'pendente') ORDER BY id DESC`
    )
    .get(since, contactId || 0, fields.pickup || '', fields.dropoff || '', fields.vehicle || '', fields.plate || '', vin, vin);
  if (twinService) return { status: 200, service: data.services.get(twinService.id) };
  // "fila": entra como pendente, sem motorista, até o dono escolher quem vai. Só o dono.
  // Sem motorista escolhido, o serviço do dono também começa Pendente.
  const noDriver = body.driver_id == null || body.driver_id === '';
  if (user.role === 'dono' && (noDriver || body.fila === true || body.fila === '1' || body.driver_id === 'fila' || body.status === 'pendente')) {
    const service = data.services.create({ ...fields, driver_id: null, contact_id: contactId, status: 'pendente' }, user.id);
    return { status: 201, service };
  }
  const driverId = user.role === 'dono' ? fields.driver_id || user.id : user.id;
  // Serviço novo nunca começa sozinho: entra na fila do motorista e ele toca em Começar.
  const service = data.services.create({ ...fields, status: 'pendente', contact_id: contactId, driver_id: driverId }, user.id);
  if (driverId !== user.id) notifyAssigned(ctx, service, user);
  return { status: 201, service };
}

// Edita um serviço com as regras do painel (endereços no mapa, cliente, situação, motorista).
// Usado pela tela Editar e pelo conector do Claude (MCP).
async function editService(ctx, user, service, rawBody) {
  const { data } = ctx;
  if (!canSee(user, service)) throw new HttpError(404, 'Serviço não encontrado.');
  const raw = rawBody || {};
  expandNicknames(ctx, raw);
  const body = serviceFields(raw, { partial: true });
  await checkPlaces(ctx, body, raw, service);
  if (body.pickup === null) delete body.pickup; // retirada não pode ficar vazia
  // Mudou a retirada ou o destino e as milhas não foram mexidas: calcula de novo pelo Google Maps.
  const moved = ['pickup', 'dropoff'].some((k) => body[k] !== undefined && body[k] !== service[k]);
  if (moved && (body.miles === undefined || body.miles === service.miles)) {
    const miles = await autoMiles(ctx, body.pickup ?? service.pickup, body.dropoff !== undefined ? body.dropoff : service.dropoff);
    if (miles != null) body.miles = miles;
  }
  // Trocar o cliente (quem pediu o serviço).
  if (raw.contact_id !== undefined) {
    const contactId = Number(raw.contact_id) || null;
    if (contactId && !data.contacts.get(contactId)) throw new HttpError(400, 'Cliente não encontrado.');
    body.contact_id = contactId;
  }
  return saveServiceChange(ctx, user, service, body, raw.motivo);
}

// O dono passa um serviço da fila para um motorista (ou deixa sem motorista com null/''/0/'nenhum').
function passService(ctx, user, service, driverIdRaw) {
  const { data } = ctx;
  if (!service) throw new HttpError(404, 'Serviço não encontrado.');
  if (service.status !== 'pendente') throw new HttpError(409, service.driver_name ? `Esse serviço já está com ${service.driver_name}.` : 'Esse serviço não está mais na fila.');
  // "Sem motorista": tira da fila do motorista e volta para a lista geral (Pendente).
  const none = driverIdRaw;
  if (none === null || none === '' || none === 0 || none === 'nenhum') {
    return saveServiceChange(ctx, user, service, { status: 'pendente', driver_id: null }).updated;
  }
  const driver = data.users.get(Number(driverIdRaw) || user.id);
  if (!driver || !driver.active) throw new HttpError(400, 'Motorista não encontrado.');
  // Entra na fila do motorista; ele escolhe quando começar.
  const updated = assignService(ctx, service, driver.id, user.id);
  if (driver.id !== service.driver_id) {
    notifyAssigned(ctx, updated, user);
    if (service.driver_id) notifyUnassigned(ctx, service, user);
  }
  return updated;
}

function routes(api, ctx) {
  const { data, db } = ctx;

  // Serviços em aberto que a pessoa vê (ADM: todos; motorista: os dele). O app compara com a
  // lista anterior para tocar o aviso de serviço novo.
  api.get('/servicos-ativos', (req, res) => {
    const mine = req.user.role === 'dono' ? '' : 'AND driver_id = ?';
    const args = req.user.role === 'dono' ? [] : [req.user.id];
    res.json(ctx.db.prepare(`SELECT id FROM services WHERE status IN ('pendente', 'aberto') ${mine} ORDER BY id`).all(...args).map((r) => r.id));
  });

  // Alertas para o topo do painel (cobrança atrasada, manutenção...).
  api.get('/alerts', (req, res) => {
    res.json(collectAlerts(ctx, req.user));
  });

  api.get('/me', (req, res) => {
    res.json({
      user: publicUser(req.user),
      company: ctx.config.companyName,
      firms: FIRM_IDS.map((id) => ({ id, name: firmName(ctx, id) })),
      modules: ctx.loaded.map((m) => ({ name: m.name, label: m.label })),
      pricing: ctx.config.pricing,
    });
  });

  // Equipe
  api.get('/users', (req, res) => {
    requireOwner(req);
    res.json(data.users.list().map(publicUser));
  });
  api.post('/users', (req, res) => {
    requireOwner(req);
    // Função: motorista, ADM, ou ADM e motorista (dono_motorista).
    const { role = 'motorista' } = req.body || {};
    const firm = checkFirm(req.body?.firm);
    const name = checkName(req.body?.name);
    const p = checkPhone(req.body?.phone);
    const pin = blank(req.body?.pin) ? null : checkPin(req.body.pin);
    if (db.prepare('SELECT 1 FROM users WHERE phone = ?').get(p)) throw new HttpError(409, 'Esse telefone já está na equipe.');
    const info = db
      .prepare('INSERT INTO users (name, phone, role, drives, pin_hash, firm, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(name, p, role === 'dono' || role === 'dono_motorista' ? 'dono' : 'motorista', role === 'dono_motorista' ? 1 : 0, pin ? hashPin(pin) : null, firm || 'jj', new Date().toISOString());
    res.status(201).json(publicUser(data.users.get(Number(info.lastInsertRowid))));
  });
  api.patch('/users/:id', (req, res) => {
    requireOwner(req);
    const user = data.users.get(Number(req.params.id));
    if (!user) throw new HttpError(404, 'Pessoa não encontrada.');
    const { name, phone, pin, active } = req.body || {};
    if (user.id === req.user.id && active === false) throw new HttpError(400, 'Você não pode desativar a si mesmo.');
    const asked = req.body?.role;
    const role = asked === 'dono' || asked === 'dono_motorista' ? 'dono' : asked === 'motorista' ? 'motorista' : user.role;
    const drives = asked === 'dono_motorista' ? 1 : asked ? 0 : user.drives;
    if (role !== user.role && user.id === req.user.id) throw new HttpError(400, 'Você não pode tirar o seu próprio ADM.');
    if (!blank(phone) && checkPhone(phone) !== user.phone && db.prepare('SELECT 1 FROM users WHERE phone = ? AND id <> ?').get(checkPhone(phone), user.id))
      throw new HttpError(409, 'Esse telefone já está na equipe.');
    db.prepare('UPDATE users SET name = ?, phone = ?, active = ?, role = ?, drives = ? WHERE id = ?').run(
      blank(name) ? user.name : checkName(name),
      blank(phone) ? user.phone : checkPhone(phone),
      active === undefined ? user.active : active ? 1 : 0,
      role,
      drives,
      user.id
    );
    if (!blank(pin)) db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(hashPin(checkPin(pin)), user.id);
    const firm = checkFirm(req.body?.firm);
    if (firm) db.prepare('UPDATE users SET firm = ? WHERE id = ?').run(firm, user.id);
    res.json(publicUser(data.users.get(user.id)));
  });

  // Contatos
  api.get('/contacts', (req, res) => {
    // Agenda grande (milhares): a tela pede de pouco em pouco; o total vai no cabeçalho.
    const limit = Math.min(Math.max(Number(req.query.limit) || 500, 1), 10000);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    // recent=1: os mais novos primeiro (a tela Clientes mostra só os últimos 5).
    const list = data.contacts.search(req.query.q || '', limit, offset, req.query.recent === '1');
    res.set('X-Total-Count', String(data.contacts.count(req.query.q || '')));
    if (req.user.role !== 'dono') return res.json(list.map(({ services_count, ...c }) => c));
    // Só o dono vê quantos serviços e quanto cada cliente deu no mês e no ano (sem os cancelados).
    const month = startOfMonthIso(ctx.config.timeZone);
    const year = startOfYearIso(ctx.config.timeZone);
    const stats = new Map(
      ctx.db
        .prepare(
          `SELECT contact_id,
             SUM(created_at >= ?) AS month_count, SUM(CASE WHEN created_at >= ? THEN COALESCE(price_cents, 0) ELSE 0 END) AS month_cents,
             COUNT(*) AS year_count, SUM(COALESCE(price_cents, 0)) AS year_cents
           FROM services WHERE status <> 'cancelado' AND created_at >= ? AND contact_id IS NOT NULL GROUP BY contact_id`
        )
        .all(month, month, year)
        .map((r) => [r.contact_id, r])
    );
    res.json(
      list.map((c) => {
        const r = stats.get(c.id) || {};
        return { ...c, month_count: r.month_count || 0, month_cents: r.month_cents || 0, year_count: r.year_count || 0, year_cents: r.year_cents || 0 };
      })
    );
  });
  api.post('/contacts', (req, res) => {
    const { email, notes } = req.body || {};
    const name = checkName(req.body?.name);
    const phone = optional(req.body?.phone, checkPhone);
    if (phone && data.contacts.byPhone(phone)) throw new HttpError(409, 'Já existe um contato com esse telefone.');
    res.status(201).json(data.contacts.create({ name, phone, email: blank(email) ? null : email, notes: blank(notes) ? null : notes }));
  });
  // Sugestões enquanto digita o nome (ou telefone) do cliente no Novo serviço:
  // ignora acentos e maiúsculas, e já traz o veículo do último serviço.
  api.get('/contacts/suggest', (req, res) => {
    const q = simplify(req.query.q || '');
    const digits = String(req.query.q || '').replace(/\D/g, '');
    if (q.length < 2 && digits.length < 3) return res.json([]);
    const words = q.split(/\s+/).filter((w) => !/^\d+$/.test(w));
    const all = ctx.db.prepare('SELECT * FROM contacts ORDER BY name COLLATE NOCASE').all();
    const found = all
      .filter((c) => {
        if (digits.length >= 3 && !words.length) return (c.phone || '').includes(digits);
        const name = simplify(c.name);
        return words.length > 0 && words.every((w) => name.includes(w));
      })
      // Por número: quem termina com os dígitos (4 últimos do celular) vem primeiro.
      // Por nome: quem começa com o que foi digitado vem primeiro; depois em ordem alfabética.
      .sort((a, b) =>
        words.length
          ? Number(!simplify(a.name).startsWith(q)) - Number(!simplify(b.name).startsWith(q)) || a.name.localeCompare(b.name, 'pt-BR')
          : Number(!(a.phone || '').endsWith(digits)) - Number(!(b.phone || '').endsWith(digits)) || a.name.localeCompare(b.name, 'pt-BR'),
      )
      .slice(0, 8);
    // Apelido ou nome da empresa (ex.: "ss" = Super Speed): as pessoas que pedem por ela vêm primeiro.
    const companies = ctx.has('empresas')
      ? ctx.db.prepare('SELECT id, name, nickname FROM companies').all().filter((co) => (co.nickname && simplify(co.nickname) === q) || (q.length >= 3 && simplify(co.name).includes(q)))
      : [];
    const extra = [];
    for (const co of companies) {
      const people = all.filter((c) => c.company_id === co.id);
      // Empresa sem ninguém cadastrado: oferece a própria empresa como cliente.
      if (!people.length) extra.push({ id: null, name: co.name, phone: null, company_id: co.id, company_name: co.name, last: null });
      for (const c of people) if (!extra.some((e) => e.id === c.id)) extra.push(c);
    }
    const merged = [...extra, ...found.filter((c) => !extra.some((e) => e.id === c.id))].slice(0, 10);
    const company = ctx.has('empresas') ? ctx.db.prepare('SELECT name FROM companies WHERE id = ?') : null;
    res.json(
      merged.map((c) => {
        if (!c.id) return c;
        const last = data.services.list({ contactId: c.id, limit: 20 }).find((s) => canSee(req.user, s)) || null;
        return {
          id: c.id,
          name: c.name,
          phone: c.phone,
          company_name: company && c.company_id ? company.get(c.company_id)?.name || null : null,
          last: last && { id: last.id, vehicle: last.vehicle, plate: last.plate, pickup: last.pickup, dropoff: last.dropoff, created_at: last.created_at },
        };
      })
    );
  });
  api.get('/contacts/:id', (req, res) => {
    const contact = data.contacts.get(Number(req.params.id));
    if (!contact) throw new HttpError(404, 'Contato não encontrado.');
    const services = data.services.list({ contactId: contact.id }).filter((s) => canSee(req.user, s));
    res.json({ ...contact, services });
  });
  api.patch('/contacts/:id', (req, res) => {
    const body = req.body || {};
    const fields = {};
    if (body.name !== undefined) fields.name = checkName(body.name);
    if (body.phone !== undefined) {
      fields.phone = optional(body.phone, checkPhone);
      const other = fields.phone && data.contacts.byPhone(fields.phone);
      if (other && other.id !== Number(req.params.id)) throw new HttpError(409, `Esse telefone já é do contato ${other.name}.`);
    }
    if (body.email !== undefined) fields.email = blank(body.email) ? null : body.email;
    if (body.notes !== undefined) fields.notes = blank(body.notes) ? null : body.notes;
    const contact = data.contacts.update(Number(req.params.id), fields);
    if (!contact) throw new HttpError(404, 'Contato não encontrado.');
    res.json(contact);
  });
  // Apagar cliente: só o ADM, e só quem não tem serviço (o histórico e as invoices precisam do cliente).
  api.delete('/contacts/:id', (req, res) => {
    requireOwner(req);
    const contact = data.contacts.get(Number(req.params.id));
    if (!contact) throw new HttpError(404, 'Contato não encontrado.');
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM services WHERE contact_id = ?').get(contact.id);
    if (n) throw new HttpError(409, `${contact.name} tem ${n === 1 ? '1 serviço' : `${n} serviços`} no histórico e não pode ser apagado.`);
    db.prepare('DELETE FROM contacts WHERE id = ?').run(contact.id);
    res.json({ ok: true });
  });
  api.post('/contacts/import', express.text({ type: '*/*', limit: '20mb' }), (req, res) => {
    requireOwner(req);
    if (!req.body || !String(req.body).includes('BEGIN:VCARD')) throw new HttpError(400, 'Mande um arquivo de contatos .vcf.');
    res.json(data.contacts.importVcf(req.body));
  });

  // Semanas (ou meses) numeradas do ano, com quantos serviços e o total de cada uma (pedido do Caningado 21/11).
  // Entregues contam pelo dia da entrega; "Todos" pelo dia em que o serviço foi aberto.
  api.get('/services/periodos', (req, res) => {
    const blocked = servicesBlocked(ctx, req.user);
    if (blocked) throw new HttpError(423, blocked.replace(/\*/g, ''));
    const tz = ctx.config.timeZone;
    const dayOf = dayFormatter(tz);
    const today = dayOf();
    // A semana é do ano da sexta dela: no fim de dezembro a semana aberta já pode ser a Semana 1 do ano que vem.
    // Sem ano na pergunta, abre no ano em que está a semana (ou o mês) de hoje.
    const yearOf = (day) => (req.query.tipo === 'mes' ? Number(day.slice(0, 4)) : weekYear(day));
    const thisYear = yearOf(today);
    const ano = Number(req.query.ano) || thisYear;
    // Semanas e meses só têm serviço já feito: o não entregue fica só em Pendentes/Em andamento
    // (pedido do Caningado 27/11). Por isso "Todos" aqui conta igual a Entregues.
    const status = 'concluido';
    const driverId = req.user.role === 'dono' ? Number(req.query.driver) || null : req.user.id;
    const periods = (req.query.tipo === 'mes' ? monthsOfYear(ano) : weeksOfYear(ano)).filter((p) => p.start <= today);
    const at = (day) => {
      const [y, m, d] = day.split('-').map(Number);
      return zonedMidnight(y, m, d, tz);
    };
    const pag = ctx.api.pagamentos;
    const totals = periods.map((p) => ({ ...p, count: 0, cents: 0, unpaid_cents: 0, current: p.start <= today && today <= p.end }));
    if (periods.length) {
      const from = at(periods[0].start);
      const to = at(addDays(periods[periods.length - 1].end, 1));
      const done = status === 'concluido';
      const list = data.services.list({ status, driverId, since: done ? null : from, until: done ? null : to, doneSince: done ? from : null, doneUntil: done ? to : null, hideCancelled: !status, hideQuotes: !status, limit: 1000000 });
      for (const s of list) {
        const day = dayOf(done ? s.completed_at || s.created_at : s.created_at);
        const p = totals.find((x) => x.start <= day && day <= x.end);
        if (!p) continue;
        p.count += 1;
        p.cents += s.price_cents || 0;
        // Meses: quanto ainda falta receber (o que está em vermelho na lista), para a % não paga.
        // Só entregue conta como não pago: serviço ainda não feito não se cobra.
        if (req.query.tipo === 'mes' && pag && s.price_cents && s.status === 'concluido') p.unpaid_cents += Math.max(0, s.price_cents - pag.balance(s).received_cents);
      }
    }
    // Anos com serviço, do primeiro até este.
    const first = db.prepare('SELECT MIN(created_at) AS d FROM services').get().d;
    const firstYear = Math.min(first ? yearOf(dayOf(first)) : thisYear, thisYear);
    const anos = [];
    for (let y = thisYear; y >= firstYear; y--) anos.push(y);
    res.json({ ano, anos, hoje: today, periodos: totals.reverse() });
  });

  // Serviços
  api.get('/services', (req, res) => {
    const blocked = servicesBlocked(ctx, req.user);
    if (blocked) throw new HttpError(423, blocked.replace(/\*/g, ''));
    let status = req.query.status || null;
    const driverId = req.user.role === 'dono' ? Number(req.query.driver) || null : req.user.id;
    // Entregues de hoje, da semana (desde sábado) ou do mês.
    const tz = ctx.config.timeZone;
    const starts = { dia: startOfDayIso, semana: startOfWeekIso, mes: startOfMonthIso };
    // Entregues contam pelo dia da entrega; "Todos" pelo dia em que o serviço foi aberto.
    let start = starts[req.query.periodo]?.(tz) || null;
    // Busca por uma data ou um intervalo (de ... até, os dois dias entram): datas do ADM e a semana/mês escolhido.
    // O motorista só vê os dele (driverId acima), então pode usar também.
    let end = null;
    const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
    if (isDay(req.query.de)) {
      const de = req.query.de;
      const ate = isDay(req.query.ate) ? req.query.ate : de;
      if (ate < de) throw new HttpError(400, 'A data final tem que ser depois da inicial.');
      const at = (day, plus = 0) => {
        const [y, m, d] = day.split('-').map(Number);
        const next = new Date(Date.UTC(y, m - 1, d + plus));
        return zonedMidnight(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), tz);
      };
      start = at(de);
      end = at(ate, 1);
    }
    // Semana ou mês numerado (feitos=1): só os já entregues, também em "Todos" (pedido do Caningado 27/11).
    if (!status && start && req.query.feitos === '1') status = 'concluido';
    const doneSince = status === 'concluido' ? start : null;
    const since = status === 'concluido' ? null : start;
    const doneUntil = status === 'concluido' ? end : null;
    const until = status === 'concluido' ? null : end;
    // Cancelados não aparecem na lista (ficam guardados no histórico e no backup).
    const list = data.services.list({ status, driverId, since, until, doneSince, doneUntil, hideCancelled: !status, hideQuotes: !status, withQueue: status === 'aberto', noDriver: status === 'pendente' && req.user.role === 'dono' && !req.query.driver, limit: Number(req.query.limit) || (start ? 2000 : 100) });
    // Pago ou não (para pintar a linha): só serviço com valor, em andamento ou entregue.
    // Serviço free conta como pago (fundo verde).
    const pag = ctx.api.pagamentos;
    res.json(
      list.map((s) => {
        // Ainda não entregue: só fica verde se já pagou adiantado; vermelho (falta receber) só depois de entregue.
        if (s.price_cents === 0 && ['aberto', 'concluido'].includes(s.status)) return { ...s, paid: true };
        if (!pag || !s.price_cents || !['aberto', 'concluido'].includes(s.status)) return s;
        const paid = pag.balance(s).received_cents >= s.price_cents;
        if (!paid && s.status !== 'concluido') return s;
        return { ...s, paid };
      })
    );
  });
  // Milhas (Google Maps) e valor sugerido para a tela do serviço. Só sugere: o dono confirma ou muda.
  api.get('/estimate', async (req, res) => {
    const q = req.query;
    let miles = Number(q.miles) > 0 ? Math.round(Number(q.miles) * 10) / 10 : null;
    let route = null;
    let mapsError = null;
    const pickup = String(q.pickup || '').trim();
    const dropoff = String(q.dropoff || '').trim();
    if (miles == null && pickup && dropoff) {
      const expand = (v) => savedPlace(ctx, v)?.address || v;
      route = await routeMiles(ctx, expand(pickup), expand(dropoff));
      if (route && route.miles > 0 && route.miles <= 1000) miles = route.miles;
      else {
        if (!route) mapsError = ctx.rotas?.lastError?.texto || null;
        route = null;
      }
    }
    const suggestion = priceSuggestion(ctx, miles, { contactId: Number(q.contact_id) || null, companyId: Number(q.company_id) || null, minutes: route?.minutes ?? null });
    res.json({ maps: Boolean(ctx.rotas), miles, minutes: route?.minutes ?? null, from_maps: Boolean(route), route, maps_error: mapsError, suggestion });
  });

  // Sugestões de endereço enquanto digita no painel.
  api.get('/places', async (req, res) => {
    const q = String(req.query.q || '').trim();
    // Endereços com apelido vêm primeiro (a partir de 2 letras).
    const key = simplify(q);
    const saved =
      key.length >= 2
        ? placesWithNames(ctx)
            .filter((p) => [p.nickname, p.address, p.company_name].some((v) => v && simplify(v).includes(key)))
            .slice(0, 5)
            .map((p) => ({ nickname: p.company_name && simplify(p.company_name) !== simplify(p.nickname) ? `${p.nickname} · ${p.company_name}` : p.nickname, address: p.address }))
        : [];
    if (!ctx.geo || q.length < 4 || q.length > 200 || isMapReference(q)) return res.json({ matches: [], saved });
    const found = await ctx.geo.lookup(q);
    const labels = found.matches.map((m) => m.label);
    // Endereço escolhido da lista já veio do mapa: não precisa conferir de novo ao salvar.
    ctx.suggestedPlaces ??= new Set();
    for (const label of labels) ctx.suggestedPlaces.add(label);
    if (ctx.suggestedPlaces.size > 1000) ctx.suggestedPlaces.clear();
    res.json({ matches: labels, saved });
  });

  // Endereços com apelido. Todos veem; só o dono cadastra e apaga.
  api.get('/saved-places', (req, res) => {
    res.json(db.prepare('SELECT * FROM saved_places ORDER BY nickname COLLATE NOCASE').all());
  });
  api.post('/saved-places', async (req, res) => {
    if (req.user.role !== 'dono') throw new HttpError(403, 'Só o ADM cadastra endereços.');
    const nickname = checkName(req.body?.nickname, 'O apelido');
    const key = simplify(nickname).replace(/\s+/g, ' ').trim();
    let address = checkLocation(req.body?.address, 'O endereço');
    if (db.prepare('SELECT 1 FROM saved_places WHERE key = ?').get(key)) throw new HttpError(409, `Já existe um endereço com o apelido "${nickname}".`);
    // Se o mapa achar um endereço só, usa o nome completo dele.
    if (!req.body?.address_ok && !savedPlace(ctx, address)) {
      const place = await resolvePlace(ctx, address);
      if (place.value) address = place.value;
    }
    const info = db.prepare('INSERT INTO saved_places (nickname, key, address, created_at) VALUES (?, ?, ?, ?)').run(nickname, key, address, new Date().toISOString());
    res.status(201).json(db.prepare('SELECT * FROM saved_places WHERE id = ?').get(Number(info.lastInsertRowid)));
  });
  api.delete('/saved-places/:id', (req, res) => {
    if (req.user.role !== 'dono') throw new HttpError(403, 'Só o ADM apaga endereços.');
    db.prepare('DELETE FROM saved_places WHERE id = ?').run(Number(req.params.id));
    res.json({ ok: true });
  });

  api.post('/services', async (req, res) => {
    const { status, service } = await createService(ctx, req.user, req.body);
    res.status(status).json(service);
  });
  api.get('/services/:id', (req, res) => {
    const service = data.services.get(Number(req.params.id));
    if (!canSee(req.user, service)) throw new HttpError(404, 'Serviço não encontrado.');
    const extras = {};
    for (const mod of ctx.loaded) {
      if (mod.serviceDetail) Object.assign(extras, mod.serviceDetail({ ctx, service, user: req.user }));
    }
    // Apelido do endereço, se for um dos salvos (ex.: "Ribas").
    const nick = (v) => (v ? db.prepare('SELECT nickname FROM saved_places WHERE address = ?').get(v)?.nickname || null : null);
    res.json({ ...service, vin_info: service.vin_info ? JSON.parse(service.vin_info) : null, pickup_name: nick(service.pickup), dropoff_name: nick(service.dropoff), ...extras });
  });
  api.patch('/services/:id', async (req, res) => {
    const { updated, notices } = await editService(ctx, req.user, data.services.get(Number(req.params.id)), req.body);
    res.json(notices.length ? { ...updated, notices } : updated);
  });

  // Passar um serviço da fila para um motorista. Só o dono escolhe.
  api.post('/services/:id/passar', (req, res) => {
    if (req.user.role !== 'dono') throw new HttpError(403, 'Só o ADM escolhe o motorista do serviço.');
    res.json(passService(ctx, req.user, data.services.get(Number(req.params.id)), req.body?.driver_id));
  });

  api.get('/summary', (req, res) => {
    const period = req.query.period === 'mes' ? 'mes' : 'dia';
    const userId = req.user.role === 'dono' ? Number(req.query.driver) || null : req.user.id;
    res.json({ period, ...buildSummary(ctx, { since: periodStart(ctx, period), userId }) });
  });

  // Relatório do dia para imprimir (sem cancelados). Cada serviço entra num dia só:
  // entregue conta no dia da entrega; ainda não entregue conta no dia em que foi aberto.
  // É a mesma regra do pagamento do motorista e das pendências por empresa.
  api.get('/relatorio/dia', (req, res) => {
    requireOwner(req);
    const tz = ctx.config.timeZone;
    const todayLocal = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.dia || '')) ? String(req.query.dia) : todayLocal;
    const [y, m, d] = day.split('-').map(Number);
    if (!y || m < 1 || m > 12 || d < 1 || d > 31) throw new HttpError(400, 'Data inválida.');
    // Meio-dia UTC ainda é o mesmo dia no fuso dos EUA.
    const start = startOfDayIso(tz, new Date(Date.UTC(y, m - 1, d, 12)));
    const end = startOfDayIso(tz, new Date(Date.UTC(y, m - 1, d + 1, 12)));
    const rows = db
      .prepare(
        `SELECT s.*, c.name AS contact_name, c.phone AS contact_phone, u.name AS driver_name, u.firm AS driver_firm
         FROM services s LEFT JOIN contacts c ON c.id = s.contact_id LEFT JOIN users u ON u.id = s.driver_id
         WHERE s.status = 'concluido' AND COALESCE(s.completed_at, s.created_at) >= ? AND COALESCE(s.completed_at, s.created_at) < ?
         ORDER BY s.created_at, s.id`
      )
      // Só o que foi feito (entregue) naquele dia: não entregue não entra no relatório (pedido do Caningado 27/11).
      .all(start, end);
    const pag = ctx.api.pagamentos;
    const methodsOf = db.prepare('SELECT DISTINCT method, payer FROM payments WHERE service_id = ?');
    const services = rows.map((s) => {
      const b = pag ? pag.balance(s) : { received_cents: 0, to_receive_cents: 0, open_cents: s.price_cents || 0 };
      const methods = pag ? methodsOf.all(s.id).map((p) => p.payer || pag.methods[p.method] || p.method) : [];
      return { ...s, codigo: data.services.code(s), ...b, methods: [...new Set(methods)] };
    });
    const sum = (list, key) => list.reduce((t, s) => t + (s[key] || 0), 0);
    const paidPart = (s) => Math.min(s.received_cents, s.price_cents || 0);
    // Uma folha por empresa: o serviço conta para a empresa do motorista.
    // Sem motorista ainda: fica na folha da J&J.
    const reports = FIRM_IDS.map((firm) => {
      const list = services.filter((s) => (s.driver_firm || 'jj') === firm);
      const byDriver = new Map();
      for (const s of list) {
        const name = s.driver_name || 'Sem motorista';
        const g = byDriver.get(name) || { name, count: 0, price_cents: 0, received_cents: 0 };
        g.count++;
        g.price_cents += s.price_cents || 0;
        g.received_cents += paidPart(s);
        byDriver.set(name, g);
      }
      const received = sum(list.map((s) => ({ v: paidPart(s) })), 'v');
      return {
        firm,
        name: firmName(ctx, firm),
        services: list,
        drivers: [...byDriver.values()],
        totals: {
          count: list.length,
          delivered: list.filter((s) => s.status === 'concluido').length,
          price_cents: sum(list, 'price_cents'),
          received_cents: received,
          open_cents: sum(list, 'price_cents') - received,
        },
      };
    });
    res.json({ day, today: todayLocal, reports });
  });

  // Simulador: conversa com o robô pelo painel, sem precisar do WhatsApp.
  api.post('/bot/simulate', async (req, res) => {
    const replies = await ctx.bot.handle({ phone: req.user.phone, text: String(req.body?.text || '') });
    res.json({ replies });
  });

  // Simulador com áudio (como a mensagem de voz do WhatsApp). O robô entende com o Gemini.
  api.post('/bot/simulate/audio', express.raw({ type: 'audio/*', limit: '15mb' }), async (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length < 500) throw new HttpError(400, 'Não ouvi nada. Segure o microfone enquanto fala.');
    const replies = await ctx.bot.handle({ phone: req.user.phone, audio: { buffer: req.body, mime: req.headers['content-type'] } });
    // Igual ao WhatsApp: quem fala recebe a resposta também em áudio (.wav, o navegador toca).
    let voz = null;
    const fala = textoParaFala(replies.join('\n'));
    if (ctx.config.roboVoz && ctx.config.geminiApiKey && fala && fala.length <= MAX_FALA) {
      try {
        voz = toWav(await speak(ctx, fala)).toString('base64');
      } catch (err) {
        ctx.log('Robô: não consegui responder em áudio', err.message);
      }
    }
    res.json({ replies, voz });
  });
}

// Rotas sem login: primeiro acesso e login.
function publicRoutes(app, ctx) {
  const { db, data, config } = ctx;
  const cookie = (token) =>
    `sess=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}${config.secureCookies ? '; Secure' : ''}`;

  app.get('/api/setup', (req, res) => res.json({ needsSetup: data.users.count() === 0, company: config.companyName }));

  app.post('/api/setup', (req, res) => {
    if (data.users.count() > 0) throw new HttpError(409, 'O sistema já foi configurado.');
    const name = checkName(req.body?.name, 'Seu nome');
    const p = checkPhone(req.body?.phone);
    const pin = checkPin(req.body?.pin);
    const info = db
      .prepare("INSERT INTO users (name, phone, role, pin_hash, created_at) VALUES (?, ?, 'dono', ?, ?)")
      .run(name, p, hashPin(pin), new Date().toISOString());
    res.setHeader('Set-Cookie', cookie(signToken(Number(info.lastInsertRowid), config.secret)));
    res.status(201).json({ ok: true });
  });

  app.post('/api/login', (req, res) => {
    const { phone, pin } = req.body || {};
    const user = db.prepare('SELECT * FROM users WHERE phone = ? AND active = 1').get(normalizePhone(phone));
    if (!user || !verifyPin(pin, user.pin_hash)) throw new HttpError(401, 'Telefone ou PIN errado.');
    res.setHeader('Set-Cookie', cookie(signToken(user.id, config.secret)));
    res.json({ ok: true });
  });

  app.post('/api/logout', (req, res) => {
    res.setHeader('Set-Cookie', 'sess=; Path=/; Max-Age=0');
    res.json({ ok: true });
  });
}

// Aba "Serviços" da planilha. Os outros módulos acrescentam colunas (exportColumns).
const STATUS_LABEL = { pendente: 'Pendente', aberto: 'Em andamento', concluido: 'Concluído', cancelado: 'Cancelado' };

function exportSheets({ ctx, from, to, userId }) {
  const where = ['s.created_at >= ?', 's.created_at < ?'];
  const params = [from, to];
  if (userId) {
    where.push('s.driver_id = ?');
    params.push(userId);
  }
  const services = ctx.db
    .prepare(
      `SELECT s.*, c.name AS contact_name, c.phone AS contact_phone, u.name AS driver_name
       FROM services s LEFT JOIN contacts c ON c.id = s.contact_id LEFT JOIN users u ON u.id = s.driver_id
       WHERE ${where.join(' AND ')} ORDER BY s.id`
    )
    .all(...params);
  const extra = ctx.loaded.flatMap((m) => m.exportColumns?.(ctx) || []);
  const columns = [
    // 2026 segue número na planilha; de 2027 em diante sai o código, nunca o número de dentro.
    { header: 'Nº', width: 9, value: (s) => ctx.data.services.code(s) },
    { header: 'Data', width: 17, type: 'date', value: (s) => s.created_at },
    { header: 'Situação', width: 14, value: (s) => STATUS_LABEL[s.status] || s.status },
    { header: 'Motorista', width: 14, value: (s) => s.driver_name },
    { header: 'Cliente', width: 22, value: (s) => s.contact_name },
    { header: 'Telefone', width: 16, value: (s) => (s.contact_phone ? formatPhone(s.contact_phone) : '') },
    { header: 'Retirada', width: 36, value: (s) => s.pickup },
    { header: 'Destino', width: 36, value: (s) => s.dropoff },
    { header: 'Veículo', width: 22, value: (s) => s.vehicle },
    { header: 'Placa', width: 10, value: (s) => s.plate },
    { header: 'VIN', width: 20, value: (s) => s.vin },
    { header: 'Milhas', width: 8, type: 'number', value: (s) => s.miles },
    { header: 'Valor', width: 11, type: 'money', value: (s) => (s.price_cents == null ? null : s.price_cents / 100) },
    ...extra,
    { header: 'Concluído em', width: 17, type: 'date', value: (s) => s.completed_at },
    { header: 'Observações', width: 30, value: (s) => s.notes },
  ];
  return [{ name: 'Serviços', columns, rows: services.map((row) => columns.map((c) => c.value(row))) }];
}

export default {
  name: 'core',
  label: 'Serviços',
  migrations,
  commands,
  flows,
  routes,
  publicRoutes,
  exportSheets,
  setup(ctx) {
    ctx.api.servicos = {
      change: (user, service, body, motivo) => saveServiceChange(ctx, user, service, body, motivo),
      canSee,
      create: (user, body) => createService(ctx, user, body),
      edit: (user, service, body) => editService(ctx, user, service, body),
      pass: (user, service, driverId) => passService(ctx, user, service, driverId),
      firmName: (id) => firmName(ctx, id),
      // Milhas pelo Google Maps (aceita apelido de endereço) e preço sugerido.
      route: (pickup, dropoff) => routeMiles(ctx, savedPlace(ctx, pickup)?.address || pickup, savedPlace(ctx, dropoff)?.address || dropoff),
      priceSuggestion: (miles, who) => priceSuggestion(ctx, miles, who),
    };
    // Endereços com apelido ("GR2" = endereço da oficina). Usado pelo Claude (MCP).
    ctx.api.enderecos = {
      find: (query) => findPlaces(ctx, query),
      get: (text) => savedPlace(ctx, text),
      save: (args) => savePlace(ctx, args),
    };
    const fixed = repairEncodedNames(ctx.db);
    if (fixed) ctx.log?.(`Nomes de clientes corrigidos (importação antiga): ${fixed}`);
  },
};
