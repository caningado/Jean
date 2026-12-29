// Cobrança de segunda-feira (pedido do Jean 29/12): toda segunda de manhã o dono recebe o link da
// lista de quem deve, um cartão por cliente. Ele toca no cliente e o WhatsApp DELE abre com a
// mensagem pronta; quem manda é o dono, do número dele. O Jay continua sem falar com cliente.
//
// Entra todo serviço entregue com valor em aberto (o que falta, não o preço cheio). O que é da
// seguradora fica de fora. O número/código do serviço nunca vai na mensagem do cliente.
// COBRANCA_SEGUNDA=off desliga só o aviso de segunda; a tela continua no painel.
import { formatMoney, simplify, dayFormatter, addDays, nowIso, HttpError } from '../../lib/util.js';
import { zelleFor, companyName } from '../fotos/cobranca.js';

// A frase. O dono muda no painel (Cobrança de segunda › Mudar a frase); aqui fica só o padrão.
// Marcas: {saudacao} = Bom dia/Boa tarde/Boa noite, {nome} = primeiro nome, {zelle}, {empresa}.
export const FRASE_PADRAO = {
  um: '{saudacao}, {nome}! Tudo bem? 😊\nPassando com carinho para lembrar deste servicinho que ficou em aberto:',
  varios: '{saudacao}, {nome}! Tudo bem? 😊\nPassando com carinho para lembrar destes servicinhos que ficaram em aberto:',
  fim: 'Quando puder, o Zelle da {empresa} é {zelle}.\n\nSe já pagou, me desculpe e me mande o comprovante, por favor. Obrigado pela confiança e uma ótima semana! 🙏',
};
const PARTES = Object.keys(FRASE_PADRAO);
const MAX_FRASE = 600;

// Serviço aberto há mais dias que isso aparece com aviso: pode já ter sido pago sem dar baixa.
export const DIAS_ANTIGO = 30;

const getSetting = (ctx, key) => ctx.db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null;
const setSetting = (ctx, key, value) =>
  ctx.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);

export function getFrase(ctx) {
  let salva = {};
  try {
    salva = JSON.parse(getSetting(ctx, 'cobranca_frase') || '{}');
  } catch {}
  return Object.fromEntries(PARTES.map((p) => [p, salva[p] || FRASE_PADRAO[p]]));
}

// Parte vazia volta para o padrão.
export function saveFrase(ctx, body) {
  const nova = {};
  for (const p of PARTES) {
    const texto = String(body?.[p] ?? '').replace(/\r\n/g, '\n').trim();
    if (texto.length > MAX_FRASE) throw new HttpError(400, `A frase pode ter até ${MAX_FRASE} letras em cada parte.`);
    if (texto && texto !== FRASE_PADRAO[p]) nova[p] = texto;
  }
  setSetting(ctx, 'cobranca_frase', JSON.stringify(nova));
  return getFrase(ctx);
}

// "JOSÉ SILVA - Loja" → "José"; nome de firma (LLC, Inc) não tem primeiro nome.
export function primeiroNome(nome) {
  const limpo = String(nome || '').replace(/[^\p{L}\p{N}\s.'&-]/gu, ' ').trim();
  if (!limpo || /\b(llc|inc|corp|ltda)\b/i.test(limpo)) return '';
  const p = limpo.split(/\s+/)[0];
  if (!/\p{L}{2}/u.test(p)) return '';
  return p === p.toUpperCase() ? p[0] + p.slice(1).toLowerCase() : p;
}

function saudacao(ctx, now) {
  const hour = Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: ctx.config.timeZone }).format(now));
  return hour < 12 ? 'Bom dia' : hour < 18 ? 'Boa tarde' : 'Boa noite';
}

// "2021 Chevrolet Silverado 4WD" → "2021 Chevrolet Silverado" (a tração não interessa ao cliente).
const carro = (s) => String(s.vehicle || '').replace(/\s+(4WD|2WD|AWD|FWD|RWD|4x2|4x4)$/i, '').trim() || 'Guincho';

// Troca as marcas. Sem nome, some o ", {nome}"; sem Zelle cadastrado, some a linha do Zelle.
function preencher(parte, marcas) {
  let texto = parte;
  if (!marcas.nome) texto = texto.replace(/,?[ \t]*\{nome\}/g, '');
  if (!marcas.zelle) texto = texto.split('\n').filter((l) => !l.includes('{zelle}')).join('\n');
  return texto.replace(/\{(\w+)\}/g, (tudo, m) => marcas[m] ?? tudo).replace(/\n{3,}/g, '\n\n').trim();
}

// Mensagem de um cliente, com os serviços do mais antigo para o mais novo.
export function textoCliente(ctx, nome, services, now = new Date()) {
  if (!services.length) return '';
  const frase = getFrase(ctx);
  const marcas = { saudacao: saudacao(ctx, now), nome: primeiroNome(nome), zelle: zelleFor(ctx)?.zelle || '', empresa: companyName(ctx) };
  const dia = dayFormatter(ctx.config.timeZone);
  const ano = dia(now.toISOString()).slice(0, 4);
  const linhas = services.map((s) => {
    const [y, m, d] = dia(s.completed_at || s.created_at).split('-');
    const quando = `${d}/${m}${y === ano ? '' : `/${y}`}`;
    const valor = s.received_cents > 0 ? `falta ${formatMoney(s.open_cents)} de ${formatMoney(s.price_cents)}` : formatMoney(s.open_cents);
    return `${quando}: ${carro(s)}, ${valor}`;
  });
  if (services.length > 1) linhas.push('', `Total: ${formatMoney(services.reduce((sum, s) => sum + s.open_cents, 0))}`);
  return [preencher(services.length > 1 ? frase.varios : frase.um, marcas), linhas.join('\n'), preencher(frase.fim, marcas)].filter(Boolean).join('\n\n');
}

// Segunda-feira da semana de um dia (AAAA-MM-DD).
export function segundaDe(day) {
  const wd = new Date(`${day}T12:00:00Z`).getUTCDay();
  return addDays(day, -((wd + 6) % 7));
}

// Um cadastro pode estar repetido ("Ana Lima" e "Ana Lima Loja"): mesmo nome, ou os dois primeiros
// nomes iguais. Só avisa; não junta, porque podem ser duas pessoas.
const chaveNome = (nome) => simplify(nome).replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 2).join(' ');

// pending = lista de pendências do módulo de pagamentos (só entregues).
export function cobrancaSemanal(ctx, pending, now = new Date()) {
  const semana = segundaDe(dayFormatter(ctx.config.timeZone)(now.toISOString()));
  const abertas = new Map(ctx.db.prepare('SELECT contact_id, aberta_em FROM cobranca_semanal WHERE semana = ?').all(semana).map((r) => [r.contact_id, r.aberta_em]));
  const porCliente = new Map();
  const semCliente = [];
  for (const s of pending) {
    if (!(s.open_cents > 0)) continue;
    if (!s.contact_id) {
      semCliente.push(s);
      continue;
    }
    if (!porCliente.has(s.contact_id)) porCliente.set(s.contact_id, []);
    porCliente.get(s.contact_id).push(s);
  }
  const resumo = (s) => ({ codigo: s.codigo, vehicle: carro(s), done_at: s.completed_at || s.created_at, days: s.days, antigo: s.days > DIAS_ANTIGO, open_cents: s.open_cents, price_cents: s.price_cents });
  const clientes = [...porCliente].map(([id, services]) => {
    services.sort((a, b) => String(a.completed_at || a.created_at).localeCompare(String(b.completed_at || b.created_at)) || a.id - b.id);
    const { contact_name: name, contact_phone: phone } = services[0];
    return {
      contact_id: id,
      name,
      phone: phone || null,
      total_cents: services.reduce((sum, s) => sum + s.open_cents, 0),
      so_antigos: services.every((s) => s.days > DIAS_ANTIGO),
      services: services.map(resumo),
      text: textoCliente(ctx, name, services, now),
      aberta_em: abertas.get(id) || null,
      parecidos: [],
    };
  });
  const nomes = Map.groupBy(clientes, (c) => chaveNome(c.name));
  for (const c of clientes) if (chaveNome(c.name)) c.parecidos = nomes.get(chaveNome(c.name)).filter((o) => o !== c).map((o) => o.name);
  // Primeiro quem tem serviço recente; quem só tem serviço antigo fica no fim, para conferir antes.
  clientes.sort((a, b) => a.so_antigos - b.so_antigos || String(a.name).localeCompare(String(b.name), 'pt', { sensitivity: 'base' }) || a.contact_id - b.contact_id);
  return {
    semana,
    dias_antigo: DIAS_ANTIGO,
    total_cents: clientes.reduce((sum, c) => sum + c.total_cents, 0) + semCliente.reduce((sum, s) => sum + s.open_cents, 0),
    clientes,
    sem_cliente: semCliente.map(resumo),
  };
}

const desligada = () => ['off', '0', 'nao', 'não', 'false'].includes(String(process.env.COBRANCA_SEGUNDA || '').trim().toLowerCase());

// Segunda de manhã (ou o primeiro dia depois, se o servidor estava parado): avisa SÓ o dono, no
// WhatsApp (exceção ao silêncio do Jay, como o texto do fim do serviço) e na notificação do celular.
export async function avisarSegunda(ctx, day, getPending, now = new Date()) {
  if (desligada()) return 0;
  const segunda = segundaDe(day);
  const ultima = getSetting(ctx, 'cobranca_segunda');
  if (ultima === segunda) return 0;
  setSetting(ctx, 'cobranca_segunda', segunda);
  // Acabou de entrar no ar no meio da semana: espera a próxima segunda.
  if (ultima == null && day !== segunda) return 0;
  const { clientes, total_cents: total } = cobrancaSemanal(ctx, getPending(), now);
  if (!clientes.length) return 0;
  const quantos = `${clientes.length} cliente${clientes.length > 1 ? 's' : ''} devendo ${formatMoney(total)}`;
  const base = ctx.api.invoice?.publicBase?.() || '';
  const text = [
    '💰 *Cobrança de segunda*',
    `${quantos}.`,
    base ? 'Abra a lista, toque em cada cliente e mande do seu WhatsApp. A mensagem já vai pronta:' : 'Abra a lista no painel, em Pendências › Cobrança de segunda.',
    base ? `${base}/#/cobranca` : '',
  ].filter(Boolean).join('\n');
  const owners = ctx.db.prepare("SELECT id, name, phone FROM users WHERE role = 'dono' AND active = 1").all();
  let avisados = 0;
  for (const o of owners) {
    try {
      if (await ctx.send(o.phone, text, { excecao: true })) avisados++;
    } catch (err) {
      ctx.log(`Não consegui mandar a cobrança de segunda para ${o.name}`, err);
    }
  }
  // A Meta não entrega mensagem do Jay se o dono não escreveu para ele nas últimas 24 h: a notificação garante.
  await ctx.api.notificacoes?.avisar(owners.map((o) => o.id), { title: '💰 Cobrança de segunda', body: `${quantos}. Toque para abrir a lista.`, url: '/#/cobranca', tag: 'cobranca-segunda' });
  return avisados;
}

export function cobrancaRoutes(api, ctx, getPending) {
  const dono = (req) => {
    if (req.user.role !== 'dono') throw new HttpError(403, 'Só o ADM vê a cobrança de segunda.');
  };
  api.get('/cobranca', (req, res) => {
    dono(req);
    res.json({ ...cobrancaSemanal(ctx, getPending()), frase: getFrase(ctx), frase_padrao: FRASE_PADRAO });
  });
  // O dono desmarcou um serviço (ex.: já pagou): refaz a mensagem só com os marcados.
  api.post('/cobranca/:contato/texto', (req, res) => {
    dono(req);
    const codigos = new Set((Array.isArray(req.body?.codigos) ? req.body.codigos : []).map(String));
    const services = getPending()
      .filter((s) => s.contact_id === Number(req.params.contato) && s.open_cents > 0 && codigos.has(String(s.codigo)))
      .sort((a, b) => String(a.completed_at || a.created_at).localeCompare(String(b.completed_at || b.created_at)) || a.id - b.id);
    res.json({ text: textoCliente(ctx, services[0]?.contact_name, services), total_cents: services.reduce((sum, s) => sum + s.open_cents, 0) });
  });
  // Marca que o WhatsApp foi aberto para este cliente nesta semana (o sistema não vê se foi enviado).
  api.post('/cobranca/:contato/aberta', (req, res) => {
    dono(req);
    const contato = ctx.data.contacts.get(Number(req.params.contato));
    if (!contato) throw new HttpError(404, 'Cliente não encontrado.');
    const semana = segundaDe(dayFormatter(ctx.config.timeZone)());
    const at = nowIso();
    ctx.db
      .prepare('INSERT INTO cobranca_semanal (contact_id, semana, aberta_em) VALUES (?, ?, ?) ON CONFLICT(contact_id, semana) DO UPDATE SET aberta_em = excluded.aberta_em')
      .run(contato.id, semana, at);
    res.json({ aberta_em: at });
  });
  api.put('/cobranca/frase', (req, res) => {
    dono(req);
    res.json(saveFrase(ctx, req.body));
  });
}
