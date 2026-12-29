import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { runDaily } from '../src/lib/daily.js';
import { primeiroNome, segundaDe } from '../src/modules/pagamentos/cobranca-semanal.js';
import { makeContext, DRIVER_PHONE, OWNER_PHONE } from './helpers.js';

const DAY = 86400000;

async function start(t, env = {}) {
  const ctx = makeContext({ TIME_ZONE: 'America/New_York', AVISO_HORA: '8', ...env });
  const server = createApp(ctx).listen(0);
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (phone, pin) =>
    (await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone, pin }) })).headers.get('set-cookie').split(';')[0];
  const cookie = await login(OWNER_PHONE, '1234');
  const call = async (path, method = 'GET', body, as = cookie) => {
    const res = await fetch(`${base}/api${path}`, { method, headers: { Cookie: as, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  return { ctx, call, login };
}

const cliente = (ctx, name, phone) => ctx.data.contacts.findOrCreate({ name, phone });
// Serviço entregue há tantos dias.
function entregue(ctx, contact, vehicle, price, dias = 1) {
  const s = ctx.data.services.create({ contact_id: contact?.id ?? null, vehicle, price_cents: price, pickup: '1 Main St', status: 'concluido' });
  const at = new Date(Date.now() - dias * DAY).toISOString();
  ctx.db.prepare("UPDATE services SET status = 'concluido', created_at = ?, completed_at = ? WHERE id = ?").run(at, at, s.id);
  return ctx.data.services.get(s.id);
}
const pagar = (ctx, s, cents, method = 'zelle') => ctx.api.pagamentos.add({ serviceId: s.id, amountCents: cents, method, userId: 1 });

test('cobrança: um cartão por cliente, com um e com vários serviços', async (t) => {
  const { ctx, call } = await start(t);
  const ana = cliente(ctx, 'Ana Lima', '14075550101');
  const beto = cliente(ctx, 'BETO SOUZA - Loja', '14075550102');
  entregue(ctx, ana, '2021 Chevrolet Silverado 4WD', 14000);
  entregue(ctx, beto, '2020 Volvo V60', 10000, 1);
  entregue(ctx, beto, '2021 BMW X3 RWD', 14000, 3);
  const { data } = await call('/cobranca');
  assert.deepEqual(data.clientes.map((c) => [c.name, c.total_cents, c.services.length]), [['Ana Lima', 14000, 1], ['BETO SOUZA - Loja', 24000, 2]]);
  assert.equal(data.total_cents, 38000);

  const [a, b] = data.clientes.map((c) => c.text);
  assert.match(a, /^(Bom dia|Boa tarde|Boa noite), Ana! Tudo bem\? 😊\nPassando com carinho para lembrar deste servicinho que ficou em aberto:\n\n\d\d\/\d\d(\/\d{4})?: 2021 Chevrolet Silverado, \$140\.00\n\nQuando puder, o Zelle da .+ é .+\.\n\nSe já pagou/);
  assert.doesNotMatch(a, /Total|4WD|\{|#/);
  // Vários: do mais antigo para o mais novo, com o total.
  assert.match(b, /, Beto! .*\n.*destes servicinhos/);
  assert.match(b, /2021 BMW X3, \$140\.00\n.*2020 Volvo V60, \$100\.00\n\nTotal: \$240\.00/);
});

test('cobrança: só o que falta, só entregue, e seguradora fica de fora', async (t) => {
  const { ctx, call } = await start(t);
  const ana = cliente(ctx, 'Ana Lima', '14075550101');
  const parcial = entregue(ctx, ana, '2020 Ford Fusion', 14000);
  pagar(ctx, parcial, 8000);
  pagar(ctx, entregue(ctx, ana, 'Carro pago', 10000), 10000);
  pagar(ctx, entregue(ctx, ana, 'Carro da AAA', 20000), 20000, 'seguradora');
  entregue(ctx, ana, 'Carro free', 0);
  ctx.data.services.create({ contact_id: ana.id, vehicle: 'Ainda na fila', price_cents: 9000, pickup: '1 Main St' });
  const { data } = await call('/cobranca');
  assert.equal(data.clientes.length, 1);
  assert.equal(data.clientes[0].total_cents, 6000);
  assert.match(data.clientes[0].text, /2020 Ford Fusion, falta \$60\.00 de \$140\.00/);
  assert.doesNotMatch(data.clientes[0].text, /Carro pago|AAA|free|fila/);
});

test('cobrança: antigos no fim com aviso, sem telefone, nome repetido e serviço sem cliente', async (t) => {
  const { ctx, call } = await start(t);
  entregue(ctx, cliente(ctx, 'Ana Lima', '14075550101'), 'Carro velho', 10000, 60);
  entregue(ctx, cliente(ctx, 'Ana Lima Loja', '14075550102'), 'Carro novo', 10000, 2);
  entregue(ctx, cliente(ctx, 'Zeca', null), 'Moto', 5000, 30);
  entregue(ctx, null, 'Sem dono', 7000, 2);
  const { data } = await call('/cobranca');
  assert.deepEqual(data.clientes.map((c) => c.name), ['Ana Lima Loja', 'Zeca', 'Ana Lima']);
  assert.deepEqual(data.clientes.map((c) => c.so_antigos), [false, false, true]);
  assert.deepEqual(data.clientes[0].parecidos, ['Ana Lima']);
  assert.deepEqual(data.clientes[1].parecidos, []);
  assert.equal(data.clientes[1].phone, null);
  assert.equal(data.clientes[2].services[0].antigo, true);
  assert.deepEqual(data.sem_cliente.map((s) => s.vehicle), ['Sem dono']);
  assert.equal(data.total_cents, 32000);
});

test('cobrança: desmarcar um serviço refaz a mensagem; abrir o WhatsApp fica marcado na semana', async (t) => {
  const { ctx, call, login } = await start(t);
  const ana = cliente(ctx, 'Ana Lima', '14075550101');
  const s1 = entregue(ctx, ana, 'Carro um', 10000, 2);
  entregue(ctx, ana, 'Carro dois', 12000, 1);
  const outro = entregue(ctx, cliente(ctx, 'Beto', '14075550102'), 'Carro do Beto', 9000);
  // Código de outro cliente não entra na mensagem.
  const r = await call(`/cobranca/${ana.id}/texto`, 'POST', { codigos: [s1.codigo, outro.codigo] });
  assert.equal(r.data.total_cents, 10000);
  assert.match(r.data.text, /deste servicinho[\s\S]*Carro um/);
  assert.doesNotMatch(r.data.text, /Carro dois|Beto/);

  assert.equal((await call(`/cobranca/${ana.id}/aberta`, 'POST')).status, 200);
  assert.equal((await call(`/cobranca/${ana.id}/aberta`, 'POST')).status, 200);
  assert.equal((await call('/cobranca/9999/aberta', 'POST')).status, 404);
  const lista = (await call('/cobranca')).data.clientes;
  assert.ok(lista.find((c) => c.name === 'Ana Lima').aberta_em);
  assert.equal(lista.find((c) => c.name === 'Beto').aberta_em, null);
  // Semana que vem começa de novo.
  ctx.db.prepare("UPDATE cobranca_semanal SET semana = '2020-01-06'").run();
  assert.equal((await call('/cobranca')).data.clientes.find((c) => c.name === 'Ana Lima').aberta_em, null);

  // Motorista não vê nem mexe.
  const drv = await login(DRIVER_PHONE, '5678');
  for (const [p, m] of [['/cobranca', 'GET'], [`/cobranca/${ana.id}/texto`, 'POST'], [`/cobranca/${ana.id}/aberta`, 'POST'], ['/cobranca/frase', 'PUT']])
    assert.equal((await call(p, m, m === 'GET' ? undefined : {}, drv)).status, 403);
});

test('cobrança: a frase muda no painel e volta à original', async (t) => {
  const { ctx, call } = await start(t);
  entregue(ctx, cliente(ctx, 'AUTO TESTE LLC', '14075550101'), 'Carro', 10000);
  const texto = async () => (await call('/cobranca')).data.clientes[0].text;
  // Firma não tem primeiro nome.
  assert.match(await texto(), /^(Bom dia|Boa tarde|Boa noite)! Tudo bem\?/);
  await call('/cobranca/frase', 'PUT', { um: 'Oi {nome}, tudo certo? Ficou em aberto:', fim: 'Zelle: {zelle}\nValeu!' });
  assert.match(await texto(), /^Oi, tudo certo\? Ficou em aberto:\n\n.*Carro, \$100\.00\n\nZelle: .+\nValeu!$/);
  assert.equal((await call('/cobranca/frase', 'PUT', { um: 'x'.repeat(601) })).status, 400);
  await call('/cobranca/frase', 'PUT', {});
  assert.match(await texto(), /com carinho/);
});

test('cobrança: serviço de 2027 vai pelo código e o número de dentro não aparece', async (t) => {
  const { ctx, call } = await start(t, { SERVICO_CODIGO_DESDE: '2020-01-01T00:00:00.000Z' });
  const ana = cliente(ctx, 'Ana Lima', '14075550101');
  const s = entregue(ctx, ana, 'Carro', 10000);
  const { data } = await call('/cobranca');
  const item = data.clientes[0].services[0];
  assert.match(item.codigo, /^[2-9A-Z]{6}$/);
  assert.equal('id' in item, false);
  assert.doesNotMatch(data.clientes[0].text, new RegExp(item.codigo));
  assert.equal((await call(`/cobranca/${ana.id}/texto`, 'POST', { codigos: [item.codigo] })).data.total_cents, 10000);
  assert.equal((await call(`/cobranca/${ana.id}/texto`, 'POST', { codigos: [s.id] })).data.total_cents, 0);
});

test('cobrança: aviso só na segunda, só para o dono, uma vez, mesmo com o Jay em silêncio', async (t) => {
  const { ctx } = await start(t);
  ctx.db.prepare("INSERT INTO settings (key, value) VALUES ('public_url', 'https://guincho.test')").run();
  const sent = [];
  ctx.send = async (phone, text, opts) => (sent.push({ phone, text, opts }), true);
  const pushes = [];
  ctx.push = async (sub, payload) => (JSON.parse(payload).tag === 'cobranca-segunda' ? pushes.push(JSON.parse(payload)) : null);
  ctx.db.prepare("INSERT INTO push_subs (endpoint, user_id, keys, created_at) VALUES ('https://push.test/dono', 1, '{}', ''), ('https://push.test/motorista', 2, '{}', '')").run();
  entregue(ctx, cliente(ctx, 'Ana Lima', '14075550101'), 'Carro', 14000);
  const avisos = () => sent.filter((m) => /Cobrança de segunda/.test(m.text));

  await runDaily(ctx, new Date('2026-10-07T13:00:00Z')); // quarta: entrou no ar no meio da semana
  await runDaily(ctx, new Date('2026-10-11T13:00:00Z')); // domingo
  await runDaily(ctx, new Date('2026-10-12T11:00:00Z')); // segunda, 7h: ainda cedo
  assert.equal(avisos().length, 0);
  await runDaily(ctx, new Date('2026-10-12T12:00:00Z')); // segunda, 8h
  await runDaily(ctx, new Date('2026-10-13T13:00:00Z')); // terça
  assert.equal(avisos().length, 1);
  assert.equal(avisos()[0].phone, OWNER_PHONE);
  assert.deepEqual(avisos()[0].opts, { excecao: true });
  assert.match(avisos()[0].text, /1 cliente devendo \$140\.00\.[\s\S]*https:\/\/guincho\.test\/#\/cobranca$/);
  assert.deepEqual(pushes.map((p) => [p.title, p.url]), [['💰 Cobrança de segunda', '/#/cobranca']]);
  // Servidor parado na segunda: sai na terça.
  await runDaily(ctx, new Date('2026-10-20T13:00:00Z'));
  assert.equal(avisos().length, 2);
  // Nada nunca vai para o cliente.
  assert.equal(sent.some((m) => m.phone === '14075550101'), false);
  // Ninguém devendo: não incomoda.
  ctx.db.prepare("UPDATE services SET price_cents = 0").run();
  await runDaily(ctx, new Date('2026-10-26T13:00:00Z'));
  assert.equal(avisos().length, 2);
});

test('cobrança: primeiro nome e segunda da semana', () => {
  assert.deepEqual(['JOSÉ SILVA - Loja', 'Ana 🚗', 'LOJA X LLC', '', '🚗', 'V8'].map(primeiroNome), ['José', 'Ana', '', '', '', '']);
  assert.deepEqual(['2027-01-04', '2027-01-03', '2027-01-01', '2027-01-10'].map(segundaDe), ['2027-01-04', '2026-12-28', '2026-12-28', '2027-01-04']);
});
