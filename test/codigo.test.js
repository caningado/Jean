import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { embaralhar, desembaralhar, limparCodigo } from '../src/lib/codigo.js';
import { makeContext, chat, OWNER_PHONE } from './helpers.js';

test('Código embaralhado: volta para o mesmo número e não segue ordem', () => {
  const chave = 'chave-de-teste';
  const vistos = new Set();
  for (let n = 1; n <= 5000; n++) {
    const c = embaralhar(n, chave);
    assert.match(c, /^[2-9A-HJ-NP-Z]{6}$/);
    assert.equal(desembaralhar(c, chave), n);
    vistos.add(c);
  }
  assert.equal(vistos.size, 5000);
  // Vizinhos não ficam parecidos.
  const a = embaralhar(340, chave);
  const b = embaralhar(341, chave);
  assert.ok([...a].filter((ch, i) => ch === b[i]).length <= 2);
  // Outra chave, outro código.
  assert.notEqual(embaralhar(340, 'outra'), a);
  assert.equal(limparCodigo(` #${a.toLowerCase().slice(0, 3)}-${a.slice(3)} `), a);
  assert.equal(limparCodigo('ABC'), null);
});

test('Serviços de 2026 ficam com o número; a partir da data, só o código aparece', async (t) => {
  const ctx = makeContext({ SERVICO_CODIGO_DESDE: '2099-01-01T05:00:00.000Z' });
  const { services } = ctx.data;
  const velho = services.create({ pickup: '1 Main St, Orlando FL' });
  assert.equal(services.code(velho), String(velho.id));
  assert.equal(velho.codigo, String(velho.id));
  assert.equal(services.find(String(velho.id)).id, velho.id);

  // Simula a virada: tudo criado daqui em diante sai com código.
  const ctx2 = makeContext({ SERVICO_CODIGO_DESDE: '2000-01-01T00:00:00.000Z' });
  const s2 = ctx2.data.services;
  const novo = s2.create({ pickup: '2 Main St, Orlando FL' });
  const outro = s2.create({ pickup: '3 Main St, Orlando FL' });
  assert.match(novo.codigo, /^[2-9A-HJ-NP-Z]{6}$/);
  assert.notEqual(novo.codigo, String(novo.id));
  assert.equal(s2.find(novo.codigo).id, novo.id);
  assert.equal(s2.find(novo.codigo.toLowerCase()).id, novo.id);
  // Pelo número de dentro não abre (não dá para "chutar" o próximo).
  assert.equal(s2.find(String(outro.id)), undefined);
  // A chave fica guardada: outro carregamento dá o mesmo código.
  assert.equal(s2.get(novo.id).codigo, novo.codigo);
  t.diagnostic(`${novo.id} → ${novo.codigo}, ${outro.id} → ${outro.codigo}`);
});

test('Robô e painel: o dono vê e abre pelo código; o número não aparece', async (t) => {
  const ctx = makeContext({ SERVICO_CODIGO_DESDE: '2000-01-01T00:00:00.000Z', GEOCODER: 'off' });
  ctx.send = async () => true;
  const s = ctx.data.services.create({ pickup: '12 Main St, Orlando FL', status: 'pendente' });
  const owner = ctx.bot.findUser(OWNER_PHONE);
  const texto = ctx.data.services.describe(ctx.data.services.get(s.id), owner);
  assert.ok(texto.includes(`#${s.codigo}`));
  assert.ok(!texto.includes(`#${s.id}*`));
  assert.equal(ctx.data.services.byRef(owner, s.codigo).id, s.id);
  const [resp] = await chat(ctx, OWNER_PHONE, `abrir ${s.codigo}`);
  assert.ok(!/Não achei/.test(resp), resp);

  const server = createApp(ctx).listen(0);
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: OWNER_PHONE, pin: '1234' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const r = await fetch(`${base}/api/services/${s.codigo}`, { headers: { Cookie: cookie } }).then((x) => x.json());
  assert.equal(r.codigo, s.codigo);
});

test('Conector da IA: cria, lista e abre só pelo código', async (t) => {
  const ctx = makeContext({ SERVICO_CODIGO_DESDE: '2000-01-01T00:00:00.000Z', GEOCODER: 'off' });
  ctx.send = async () => true;
  const server = createApp(ctx).listen(0);
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  ctx.config.publicUrl = base;
  const owner = ctx.bot.findUser(OWNER_PHONE);
  const token = crypto.randomBytes(16).toString('hex');
  ctx.db
    .prepare("INSERT INTO mcp_tokens (token_hash, kind, client_id, user_id, expires_at, created_at) VALUES (?, 'access', 'teste', ?, ?, ?)")
    .run(crypto.createHash('sha256').update(token).digest('hex'), owner.id, Math.floor(Date.now() / 1000) + 3600, new Date().toISOString());
  const client = new Client({ name: 'teste', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  t.after(() => client.close());
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { text: r.content.map((c) => c.text).join('\n'), error: !!r.isError };
  };

  const s = ctx.data.services.create({ pickup: '12 Main St, Orlando FL', vehicle: 'Honda Civic', status: 'pendente' });
  const lista = await call('listar_servicos', {});
  assert.ok(lista.text.includes(`#${s.codigo}`), lista.text);
  assert.ok(!lista.text.includes(`#${s.id} `), lista.text);
  const ver = await call('ver_servico', { numero: s.codigo });
  assert.equal(ver.error, false, ver.text);
  assert.ok(ver.text.includes(s.codigo));
  // O número de dentro não funciona para a IA.
  const chute = await call('ver_servico', { numero: s.id });
  assert.equal(chute.error, true);
});

test('Pendentes e planilha: o número de dentro não aparece', async () => {
  const ctx = makeContext({ SERVICO_CODIGO_DESDE: '2000-01-01T00:00:00.000Z' });
  const s = ctx.data.services.create({ pickup: '12 Main St, Orlando FL', price_cents: 20000, status: 'concluido' });
  ctx.data.services.update(s.id, { status: 'concluido' });
  const [resp] = await chat(ctx, OWNER_PHONE, 'pendentes');
  assert.ok(resp.includes(`abrir ${s.codigo}`), resp);
  assert.ok(!resp.includes(`abrir ${s.id}*`), resp);
  const [aberto] = await chat(ctx, OWNER_PHONE, `abrir ${s.codigo}`);
  assert.ok(!/Não achei/.test(aberto), aberto);
});
