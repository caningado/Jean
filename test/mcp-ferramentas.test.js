import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { makeContext, OWNER_PHONE, DRIVER_PHONE } from './helpers.js';

// Sobe o sistema e conecta um cliente MCP com um crachá do dono (o login em si é testado em mcp.test.js).
async function setup(t) {
  const ctx = makeContext({ GEOCODER: 'off' });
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
  return { ctx, client, call, owner, driver: ctx.bot.findUser(DRIVER_PHONE) };
}

const events = (ctx, id) => ctx.db.prepare('SELECT action, source FROM service_events WHERE service_id = ? ORDER BY id').all(id).map((e) => ({ ...e }));

test('mcp ferramentas: lista tudo e não tem ferramenta de apagar', async (t) => {
  const { client } = await setup(t);
  const names = (await client.listTools()).tools.map((x) => x.name).sort();
  assert.deepEqual(names, ['agenda', 'agendar_servico', 'anexar_foto_caixa', 'anexar_pdf_caixa', 'apelido_cliente', 'atribuir_motorista', 'atualizar_servico', 'atualizar_status', 'buscar_cliente', 'caixa_de_entrada', 'calcular_preco', 'criar_servico', 'enderecos_com_apelido', 'equipe', 'listar_servicos', 'marcar_caixa_lida', 'marcar_pago', 'renomear_cliente', 'salvar_endereco_apelido', 'teste', 'texto_cobranca', 'ver_arquivo_caixa', 'ver_foto_caixa', 'ver_fotos_servico', 'ver_servico']);
  assert.ok(!names.some((n) => /apagar|delete|excluir/.test(n)));
});

test('mcp ferramentas: criar serviço avisa o que falta e cria com o motorista, marcando o Claude', async (t) => {
  const { ctx, call, driver } = await setup(t);
  const falta = await call('criar_servico', { cliente_nome: 'Luan', retirada: '12 Main St, Orlando FL' });
  assert.match(falta.text, /Falta: endereço de entrega, veículo \(marca e modelo\), preço/);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM services').get().n, 0);

  const r = await call('criar_servico', {
    cliente_nome: 'Luan',
    cliente_telefone: '407 555 0101',
    marca: 'Honda',
    modelo: 'Civic',
    ano: '2018',
    cor: 'preto',
    retirada: '12 Main St, Orlando FL',
    destino: '40 Oak Ave, Kissimmee FL',
    preco: 180,
    forma_pagamento: 'Zelle',
    motorista: 'Jorge',
  });
  assert.equal(r.error, false, r.text);
  const s = ctx.db.prepare('SELECT * FROM services').get();
  assert.equal(s.vehicle, '2018 Honda Civic preto');
  assert.equal(s.price_cents, 18000);
  assert.equal(s.driver_id, driver.id);
  assert.equal(s.status, 'pendente');
  assert.match(s.notes, /Pagamento combinado: Zelle/);
  assert.match(r.text, /Serviço #1 criado/);
  assert.match(r.text, /google\.com\/maps/);
  assert.deepEqual(events(ctx, s.id), [{ action: 'criado_servico', source: 'claude' }]);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM mcp_actions WHERE tool = 'criar_servico'").get().n, 1);

  // Sem motorista: fica como cotação.
  const q = await call('criar_servico', { cliente_id: s.contact_id, marca: 'Ford', modelo: 'F150', retirada: '1 A St, Orlando FL', destino: '2 B St, Orlando FL', preco: '90' });
  assert.match(q.text, /cotação/);
  // Motorista que não existe: não cria e diz quem é da equipe.
  const bad = await call('criar_servico', { cliente_id: s.contact_id, marca: 'Ford', modelo: 'F150', retirada: '3 C St', destino: '4 D St', preco: 90, motorista: 'Zé' });
  assert.equal(bad.error, true);
  assert.match(bad.text, /Não achei o motorista "Zé".*Jorge/);
});

test('mcp ferramentas: status, pagamento, VIN, motorista, ver e listar', async (t) => {
  const { ctx, call, owner, driver } = await setup(t);
  await call('criar_servico', { cliente_nome: 'Ana', cliente_telefone: '4075550199', marca: 'Toyota', modelo: 'Corolla', retirada: '5 Pine St, Orlando FL', destino: '6 Elm St, Orlando FL', preco: 150, motorista: 'Jorge' });
  const id = 1;

  // VIN com dígito verificador errado: pede confirmação; certo: salva.
  const vinBad = await call('atualizar_servico', { numero: id, vin: '1HGCM82633A004353' });
  assert.equal(vinBad.error, true);
  assert.match(vinBad.text, /dígito verificador/);
  const vinOk = await call('atualizar_servico', { numero: id, vin: '1HGCM82633A004352', placa: 'ABC1234' });
  assert.equal(vinOk.error, false, vinOk.text);
  assert.equal(ctx.data.services.get(id).vin, '1HGCM82633A004352');
  assert.equal(ctx.data.services.get(id).plate, 'ABC1234');

  // Trocar motorista: passa para o dono (eu).
  await ctx.db.prepare('UPDATE users SET drives = 1 WHERE id = ?').run(owner.id);
  assert.match((await call('atribuir_motorista', { numero: id, motorista: 'Jorge' })).text, /na fila de Jorge/);

  assert.match((await call('atualizar_status', { numero: id, acao: 'comecar' })).text, /em andamento/);
  assert.match((await call('atualizar_status', { numero: id, acao: 'peguei_o_carro' })).text, /carro pego/);
  const done = await call('atualizar_status', { numero: id, acao: 'entregue' });
  assert.equal(done.error, false, done.text);
  assert.equal(ctx.data.services.get(id).status, 'concluido');

  const pago = await call('marcar_pago', { numero: id, forma: 'zelle', confirmado_por: 'eu' });
  assert.match(pago.text, /\$150\.00 \(Zelle\).*confirmado por eu.*pago/);
  assert.equal(ctx.db.prepare('SELECT received_by FROM payments').get().received_by, owner.id); // quem anotou (o dono) fica com o pagamento
  assert.match((await call('marcar_pago', { numero: id, forma: 'dinheiro' })).text, /não tem nada faltando/);

  const ver = await call('ver_servico', { numero: id });
  assert.match(ver.text, /Mapa da retirada: https:\/\/www\.google\.com\/maps/);
  assert.match(ver.text, /Rota: https:\/\/www\.google\.com\/maps\/dir/);
  assert.match(ver.text, /VIN: 1HGCM82633A004352/);
  assert.match(ver.text, /Empresa: Towing J&J/);
  assert.match(ver.text, /pelo Claude/);

  assert.match((await call('listar_servicos', {})).text, /Serviços de .* \(1\):\n- #1 · entregue · Ana/);
  assert.match((await call('listar_servicos', { situacao: 'pago' })).text, /#1/);
  assert.match((await call('listar_servicos', { situacao: 'nao_pago' })).text, /nenhum/);
  assert.match((await call('listar_servicos', { data: '2020-01-01' })).text, /nenhum/);

  const actions = events(ctx, id).map((e) => e.action);
  assert.deepEqual(actions, ['criado_servico', 'vin_salvo', 'editado', 'motorista', 'iniciar_servico', 'peguei_o_carro', 'finalizar_servico', 'pagamento']);
  assert.ok(events(ctx, id).every((e) => e.source === 'claude'));

  // Cancelar outro, com motivo.
  await call('criar_servico', { cliente_nome: 'Bia', marca: 'Kia', modelo: 'Soul', retirada: '7 Oak St, Orlando FL', destino: '8 Oak St, Orlando FL', preco: 80, motorista: 'Jorge' });
  assert.match((await call('atualizar_status', { numero: 2, acao: 'cancelado', motivo: 'cliente desistiu' })).text, /cancelado/);
  assert.match(ctx.data.services.get(2).notes, /Cancelado: cliente desistiu/);
});

test('mcp ferramentas: buscar cliente por nome, telefone e apelido; vários com o mesmo nome', async (t) => {
  const { ctx, call } = await setup(t);
  await call('criar_servico', { cliente_nome: 'Luan Silva', cliente_telefone: '4075550001', marca: 'Honda', modelo: 'Fit', retirada: '1 First St, Orlando FL', destino: '2 Second St, Orlando FL', preco: 100, motorista: 'Jorge' });
  ctx.data.contacts.create({ name: 'Luan Souza', phone: '4075550002' });
  const both = await call('buscar_cliente', { busca: 'luan' });
  assert.match(both.text, /2 cliente\(s\)/);
  assert.match(both.text, /Luan Silva · \+1 \(407\) 555-0001 · 1 serviço\(s\) · último carro: Honda Fit · endereços: 1 First St, Orlando FL \| 2 Second St, Orlando FL/);
  const byPhone = await call('buscar_cliente', { busca: '407-555-0002' });
  assert.match(byPhone.text, /1 cliente\(s\).*\n.*Luan Souza/);
  const souza = ctx.data.contacts.byPhone('4075550002');
  assert.match((await call('apelido_cliente', { cliente_id: souza.id, apelido: 'Luan mecânico' })).text, /gravado/);
  const byNick = await call('buscar_cliente', { busca: 'mecanico' });
  assert.match(byNick.text, /Luan Souza \("Luan mecânico"\)/);
});

test('mcp ferramentas: muda o nome do cliente em todos os serviços dele, sem mexer no resto do cadastro', async (t) => {
  const { ctx, call } = await setup(t);
  await call('criar_servico', { cliente_nome: 'Marcio', cliente_telefone: '4075550003', marca: 'Ford', modelo: 'Transit', retirada: '1 First St, Orlando FL', destino: '2 Second St, Orlando FL', preco: 180, motorista: 'Jorge' });
  const c = ctx.data.contacts.byPhone('4075550003');
  await call('apelido_cliente', { cliente_id: c.id, apelido: 'Jo' });
  const r = await call('renomear_cliente', { cliente_id: c.id, nome: '  Marcos   de Lima ' });
  assert.equal(r.error, false, r.text);
  assert.match(r.text, /de Marcio para Marcos de Lima/);
  assert.deepEqual({ ...ctx.data.contacts.get(c.id) }, { ...c, name: 'Marcos de Lima', nickname: 'Jo' });
  const s = ctx.db.prepare('SELECT id FROM services').get();
  assert.match((await call('ver_servico', { numero: s.id })).text, /Marcos de Lima/);
  const log = ctx.db.prepare("SELECT details FROM mcp_actions WHERE tool = 'renomear_cliente'").get();
  assert.deepEqual(JSON.parse(log.details), { cliente_id: c.id, antes: 'Marcio', depois: 'Marcos de Lima' });
  // Nome inválido ou cliente que não existe: não muda nada.
  assert.equal((await call('renomear_cliente', { cliente_id: c.id, nome: '123' })).error, true);
  assert.equal((await call('renomear_cliente', { cliente_id: 99999, nome: 'Maria Souza' })).error, true);
  assert.equal(ctx.data.contacts.get(c.id).name, 'Marcos de Lima');
});

test('mcp caixa de entrada: guarda cópia do que o dono manda ao Jay, o Jay responde igual, e o Claude lê', async (t) => {
  const { processMessage, extractMessages } = await import('../src/modules/whatsapp/index.js');
  const { ctx, call } = await setup(t);
  const sent = [];
  const client = { sendText: async (to, text) => sent.push({ to, text }), downloadMedia: async () => null };
  const payload = (from, m) => ({ entry: [{ changes: [{ value: { contacts: [{ wa_id: from, profile: { name: 'X' } }], messages: [{ from, ...m }] } }] }] });
  const [texto] = extractMessages(payload(OWNER_PHONE, { id: 'w1', type: 'text', text: { body: 'Pickup 12 Main St, Orlando. Honda Civic $150' } }));
  const [local] = extractMessages(payload(OWNER_PHONE, { id: 'w2', type: 'location', location: { latitude: 28.5383, longitude: -81.3792, name: 'Shell' } }));
  const [motorista] = extractMessages(payload(DRIVER_PHONE, { id: 'w3', type: 'text', text: { body: 'ajuda' } }));
  await processMessage(ctx, client, texto);
  await processMessage(ctx, client, local);
  await processMessage(ctx, client, motorista);
  await processMessage(ctx, client, texto); // repetida pela Meta: não duplica
  // O Jay só guarda o que o dono manda (um "guardei" por rajada) e não cria serviço; o motorista continua sendo atendido.
  assert.equal(sent.filter((m) => m.to === OWNER_PHONE).length, 1);
  assert.match(sent.find((m) => m.to === OWNER_PHONE).text, /Guardei na caixa de entrada/);
  assert.ok(sent.some((m) => m.to === DRIVER_PHONE));
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM services').get().n, 0);
  // Comando do dono continua indo para o Jay (e também fica na caixa).
  const [cmd] = extractMessages(payload(OWNER_PHONE, { id: 'w4', type: 'text', text: { body: 'ajuda' } }));
  await processMessage(ctx, client, cmd);
  assert.ok(sent.filter((m) => m.to === OWNER_PHONE).length > 1);
  ctx.db.prepare("DELETE FROM jay_inbox WHERE wa_id = 'w4'").run();

  const rows = ctx.db.prepare('SELECT * FROM jay_inbox ORDER BY id').all();
  assert.equal(rows.length, 2, 'só o que veio do dono, sem repetir');
  const caixa = await call('caixa_de_entrada');
  assert.match(caixa.text, /2 mensagem\(ns\)/);
  assert.match(caixa.text, /\[1\] .* texto: Pickup 12 Main St/);
  assert.match(caixa.text, /\[2\] .* localização: Shell \(28\.5383, -81\.3792\)\n    Mapa: https:\/\/www\.google\.com\/maps\?q=28\.5383,-81\.3792/);

  const s = await call('criar_servico', { cliente_nome: 'Caio', marca: 'Honda', modelo: 'Civic', retirada: '12 Main St, Orlando FL', destino: '28.5383, -81.3792', preco: 150, motorista: 'Jorge' });
  assert.equal(s.error, false, s.text);
  const id = ctx.db.prepare('SELECT MAX(id) AS id FROM services').get().id;
  assert.match((await call('marcar_caixa_lida', { ids: [1, 2], numero_servico: id })).text, /2 mensagem\(ns\) marcada/);
  assert.match((await call('caixa_de_entrada')).text, /Nada novo/);
  assert.match((await call('caixa_de_entrada', { incluir_lidas: true })).text, /já tratada \(serviço #/);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM jay_inbox').get().n, 2, 'nada foi apagado');
});

test('mcp caixa de entrada: JAY_CAIXA=off deixa o Jay como antes', async () => {
  const { processMessage } = await import('../src/modules/whatsapp/index.js');
  const ctx = makeContext({ JAY_CAIXA: 'off' });
  const sent = [];
  const client = { sendText: async (to, text) => sent.push({ to, text }), downloadMedia: async () => null };
  await processMessage(ctx, client, { id: 'x1', from: OWNER_PHONE, type: 'text', text: 'oi Jay', mediaId: null });
  assert.ok(!sent.some((m) => /Guardei na caixa/.test(m.text)));
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM jay_inbox').get().n, 1, 'a cópia continua sendo guardada');
});

test('mcp caixa de entrada: foto do dono fica guardada e o Claude vê a imagem', async (t) => {
  const { processMessage } = await import('../src/modules/whatsapp/index.js');
  const { ctx, call, client: mcpClient } = await setup(t);
  const callRaw = (name, args) => mcpClient.callTool({ name, arguments: args });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const client = { sendText: async () => true, downloadMedia: async () => ({ buffer: png, mime: 'image/png' }) };
  await processMessage(ctx, client, { id: 'f1', from: OWNER_PHONE, type: 'image', text: 'carro do Luan', mediaId: 'm1' });
  const row = ctx.db.prepare("SELECT * FROM jay_inbox WHERE wa_id = 'f1'").get();
  assert.equal(row.mime, 'image/png');
  assert.match((await call('caixa_de_entrada')).text, new RegExp(`\\[${row.id}\\] .* foto: \\[foto\\] carro do Luan\\n    Foto guardada: use ver_foto_caixa com id ${row.id}`));
  const r = await call('ver_foto_caixa', { id: row.id });
  assert.equal(r.error, false);
  // O Claude recebe a imagem de verdade (não só o texto "[foto]").
  const res = await callRaw('ver_foto_caixa', { id: row.id });
  assert.deepEqual(res.content[0], { type: 'image', data: png.toString('base64'), mimeType: 'image/png' });
  const raw = await (await import('node:fs')).promises.readFile(`${ctx.config.uploadsDir}/${row.file}`);
  assert.deepEqual(raw, png);
  assert.equal((await call('ver_foto_caixa', { id: 999 })).error, true);
});

test('mcp caixa de entrada: áudio do dono vem escrito pelo Jay para o Claude ler', async (t) => {
  const { processMessage } = await import('../src/modules/whatsapp/index.js');
  const { ctx, call } = await setup(t);
  ctx.config.geminiApiKey = 'k';
  ctx.config.roboVoz = false;
  const real = globalThis.fetch;
  t.after(() => (globalThis.fetch = real));
  const asked = [];
  globalThis.fetch = async (url, opts) => {
    if (!String(url).includes('generativelanguage.googleapis.com')) return real(url, opts);
    const body = JSON.parse(opts.body);
    asked.push(body.contents[0].parts);
    const said = 'Pega o Civic no 1200 Alafaya Trail, Oviedo, e leva pro GR2. Cobra $150.';
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ transcricao: said }) }] } }] });
  };
  const client = { sendText: async () => true, downloadMedia: async () => ({ buffer: Buffer.from('OggS-fake-audio'), mime: 'audio/ogg; codecs=opus' }) };
  await processMessage(ctx, client, { id: 'a1', from: OWNER_PHONE, type: 'audio', text: '', mediaId: 'm1', audio: true });
  const row = ctx.db.prepare("SELECT * FROM jay_inbox WHERE wa_id = 'a1'").get();
  assert.match(row.text, /^\[mensagem de voz\] Transcrição do Jay: "Pega o Civic no 1200 Alafaya Trail, Oviedo/);
  const sentAudio = asked.find((parts) => /Transcreva este áudio/.test(parts[1]?.text || ''));
  assert.ok(sentAudio, 'pediu a transcrição ao Gemini');
  assert.equal(sentAudio[0].inline_data.mime_type, 'audio/ogg');
  assert.equal(Buffer.from(sentAudio[0].inline_data.data, 'base64').toString(), 'OggS-fake-audio');
  const caixa = await call('caixa_de_entrada');
  assert.match(caixa.text, new RegExp(`\\[${row.id}\\] .* áudio: \\[mensagem de voz\\] Transcrição do Jay: ".*GR2. Cobra \\$150\\."`));

  // Gemini fora do ar: a mensagem avisa o Claude que não deu para escrever.
  globalThis.fetch = async (url, opts) => (String(url).includes('generativelanguage') ? new Response('erro', { status: 400 }) : real(url, opts));
  await processMessage(ctx, client, { id: 'a2', from: OWNER_PHONE, type: 'audio', text: '', mediaId: 'm2', audio: true });
  assert.match(ctx.db.prepare("SELECT text FROM jay_inbox WHERE wa_id = 'a2'").get().text, /não consegui escrever o áudio/);

  // Jay em silêncio no WhatsApp (JAY_WHATSAPP desligado): o áudio continua sendo escrito.
  ctx.config.whatsapp.conversar = false;
  globalThis.fetch = async (url, opts) =>
    String(url).includes('generativelanguage') ? Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ transcricao: 'leva pro Ribas' }) }] } }] }) : real(url, opts);
  await processMessage(ctx, client, { id: 'a4', from: OWNER_PHONE, type: 'audio', text: '', mediaId: 'm4', audio: true });
  assert.match(ctx.db.prepare("SELECT text FROM jay_inbox WHERE wa_id = 'a4'").get().text, /Transcrição do Jay: "leva pro Ribas"/);
  ctx.config.whatsapp.conversar = true;

  // Áudio do motorista não entra na caixa.
  await processMessage(ctx, client, { id: 'a3', from: DRIVER_PHONE, type: 'audio', text: '', mediaId: 'm3', audio: true });
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM jay_inbox WHERE wa_id = 'a3'").get().n, 0);
});

test('mcp caixa de entrada: só a foto escolhida vai para o serviço e para o motorista', async (t) => {
  const { processMessage } = await import('../src/modules/whatsapp/index.js');
  const { ctx, call, client: mcpClient, driver } = await setup(t);
  const sentImages = [];
  ctx.sendImage = async (to, buffer, mime, caption) => sentImages.push({ to, buffer, mime, caption });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const wa = { sendText: async () => true, downloadMedia: async () => ({ buffer: png, mime: 'image/png' }) };
  await processMessage(ctx, wa, { id: 'f1', from: OWNER_PHONE, type: 'image', text: '', mediaId: 'm1' });
  await processMessage(ctx, wa, { id: 'f2', from: OWNER_PHONE, type: 'image', text: 'placa', mediaId: 'm2' });
  const ids = ctx.db.prepare('SELECT id FROM jay_inbox ORDER BY id').all().map((r) => r.id);
  const r = await call('criar_servico', { cliente_nome: 'Marcos', marca: 'Honda', modelo: 'Civic', retirada: '12 Main St, Orlando FL', destino: '40 Oak Ave, Kissimmee FL', preco: 150, motorista: 'Jorge' });
  assert.equal(r.error, false, r.text);
  const id = ctx.db.prepare('SELECT MAX(id) AS id FROM services').get().id;

  // Marcar como tratada NÃO leva foto nenhuma: só lembra o Claude de perguntar.
  const marked = await call('marcar_caixa_lida', { ids, numero_servico: id });
  assert.match(marked.text, /Tem 2 foto\(s\).*anexar_foto_caixa/);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM photos').get().n, 0);

  // O dono escolhe só a foto do carro (a 2ª era a print do endereço).
  const chosen = await call('anexar_foto_caixa', { ids: [ids[0]], numero_servico: id });
  assert.match(chosen.text, /1 foto\(s\) colocada\(s\) no serviço #\d+\. O motorista vê no serviço, no painel/);
  const photos = ctx.db.prepare('SELECT * FROM photos WHERE service_id = ?').all(id);
  assert.equal(photos.length, 1);
  assert.ok(photos.every((p) => p.origin === 'caixa' && p.kind === 'outro' && !p.stamped_file));
  await new Promise((r) => setImmediate(r));
  assert.equal(sentImages.length, 0, 'o Jay não manda nada ao motorista');

  // Anexar de novo não duplica nem manda de novo.
  assert.match((await call('anexar_foto_caixa', { ids: [ids[0]], numero_servico: id })).text, /Já estava/);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM photos WHERE service_id = ?').get(id).n, 1);
  assert.equal(sentImages.length, 0);

  // O motorista vê a foto no painel (detalhe do serviço).
  const detail = ctx.loaded.find((m) => m.name === 'fotos').serviceDetail({ ctx, service: ctx.data.services.get(id) });
  assert.equal(detail.photos.filter((p) => p.origin === 'caixa').length, 1);

  // O Claude vê as fotos do serviço.
  assert.match((await call('ver_servico', { numero: id })).text, /Fotos: 1 anexo \(caixa do Jay\)/);
  const res = await mcpClient.callTool({ name: 'ver_fotos_servico', arguments: { numero: id } });
  assert.equal(res.content.filter((c) => c.type === 'image').length, 1);
  assert.match(res.content.at(-1).text, /mostrando 1 de 1/);
  assert.match((await call('ver_fotos_servico', { numero: id, tipo: 'antes' })).text, /não tem fotos desse tipo/);
  // Texto de cobrança: foto da caixa não conta como foto do depois.
  const cob = (await call('texto_cobranca', { numero: id })).text;
  assert.match(cob, /Ainda sem fotos do depois/);
  assert.match(cob, /Seu veículo/);
  assert.ok(driver);
});

test('mcp agenda: agendar ao criar, agendar depois, ver a agenda e tirar', async (t) => {
  const { ctx, call } = await setup(t);
  const r = await call('criar_servico', { cliente_nome: 'Rui', marca: 'Nissan', modelo: 'Altima', retirada: '9 Lake St, Orlando FL', destino: '10 Lake St, Orlando FL', preco: 120, motorista: 'Jorge', agendar_para: 'amanhã 9h' });
  assert.equal(r.error, false, r.text);
  assert.ok(ctx.data.services.get(1).scheduled_at);
  assert.match((await call('agenda')).text, /Agenda:\n- .*Rui/);
  assert.match((await call('agendar_servico', { numero: 1, quando: 'qualquer coisa' })).text, /Não entendi o dia\/hora/);
  assert.match((await call('agendar_servico', { numero: 1, quando: 'tirar' })).text, /tirado/);
  assert.equal(ctx.data.services.get(1).scheduled_at, null);
  assert.match((await call('agendar_servico', { numero: 1, quando: 'sexta 8am' })).text, /agendado para/);
  assert.match((await call('ver_servico', { numero: 1 })).text, /Agendado para: /);
  assert.deepEqual(events(ctx, 1).map((e) => e.action), ['criado_servico', 'agendado', 'agendado']);
});

test('mcp endereços com apelido: buscar, salvar, mudar e usar na retirada/destino e no preço', async (t) => {
  const { ctx, call } = await setup(t);
  const vazio = await call('enderecos_com_apelido', { busca: 'GR2' });
  assert.match(vazio.text, /Nenhum endereço com o apelido "GR2"/);

  const novo = await call('salvar_endereco_apelido', { apelido: 'GR2', endereco: 'GR2 Auto Mechanic, 4912 Old Winter Garden Rd, Orlando, FL 32811' });
  assert.equal(novo.error, false, novo.text);
  assert.match(novo.text, /Apelido "GR2" salvo/);
  assert.equal(ctx.db.prepare("SELECT address FROM saved_places WHERE key = 'gr2'").get().address, 'GR2 Auto Mechanic, 4912 Old Winter Garden Rd, Orlando, FL 32811');
  await call('salvar_endereco_apelido', { apelido: 'Luan', endereco: '10 Oak Ave, Oviedo FL' });

  // Acha pelo apelido (sem diferença de maiúscula), por parte do endereço, e lista todos.
  assert.match((await call('enderecos_com_apelido', { busca: 'gr2' })).text, /GR2: GR2 Auto Mechanic, 4912 Old Winter Garden Rd.*google\.com\/maps/);
  assert.match((await call('enderecos_com_apelido', { busca: 'oviedo' })).text, /Luan: 10 Oak Ave/);
  assert.match((await call('enderecos_com_apelido', {})).text, /2 endereço\(s\)/);

  // Mudar o endereço de um apelido que já existe.
  const muda = await call('salvar_endereco_apelido', { apelido: 'luan', endereco: '20 Pine St, Oviedo FL' });
  assert.match(muda.text, /mudado \(antes: 10 Oak Ave, Oviedo FL\)/);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM saved_places').get().n, 2);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM mcp_actions WHERE tool = 'salvar_endereco_apelido'").get().n, 3);

  // Apelido na retirada e no destino vira o endereço salvo.
  const r = await call('criar_servico', { cliente_nome: 'Ana', cliente_telefone: '407 555 0144', marca: 'Toyota', modelo: 'Camry', retirada: 'gr2', destino: 'Luan', preco: 120, motorista: 'Jorge' });
  assert.equal(r.error, false, r.text);
  assert.match(r.text, /Retirada: apelido "GR2" = GR2 Auto Mechanic/);
  const s = ctx.db.prepare('SELECT pickup, dropoff FROM services').get();
  assert.equal(s.pickup, 'GR2 Auto Mechanic, 4912 Old Winter Garden Rd, Orlando, FL 32811');
  assert.equal(s.dropoff, '20 Pine St, Oviedo FL');

  const preco = await call('calcular_preco', { retirada: 'GR2', destino: 'luan', milhas: 12 });
  assert.match(preco.text, /Retirada: apelido "GR2" = GR2 Auto Mechanic/);
  assert.match(preco.text, /Destino: apelido "Luan" = 20 Pine St/);

  // Apelido que é de uma empresa: muda o endereço da empresa também.
  const c = ctx.db.prepare("INSERT INTO companies (name, nickname, address, token, created_at) VALUES ('SUPER SPEED', 'SS', '1 Main St, Orlando FL', 'tk', ?)").run(new Date().toISOString());
  ctx.api.empresas.setAddress(Number(c.lastInsertRowid), '1 Main St, Orlando FL');
  assert.match((await call('enderecos_com_apelido', { busca: 'super speed' })).text, /SS \(empresa SUPER SPEED\): 1 Main St/);
  await call('salvar_endereco_apelido', { apelido: 'ss', endereco: '9 Elm St, Orlando FL' });
  assert.equal(ctx.db.prepare('SELECT address FROM companies WHERE id = ?').get(Number(c.lastInsertRowid)).address, '9 Elm St, Orlando FL');
  assert.equal(ctx.db.prepare("SELECT address FROM saved_places WHERE key = 'ss'").get().address, '9 Elm St, Orlando FL');
});

test('mcp criar_servico: 4 carros no mesmo lugar (VINs diferentes) viram 4 serviços; o mesmo pedido repetido não', async (t) => {
  const { ctx, call } = await setup(t);
  const base = { cliente_nome: 'Auto Leilão', marca: 'Ram', modelo: '1500', retirada: '16731 State Road 50, Clermont FL', destino: '40 Oak Ave, Kissimmee FL', preco: 150, motorista: 'Jorge', vin_conferido: true };
  const vins = ['1HGCM82633A004352', '1HGCM82633A004353', '1HGCM82633A004354', '1HGCM82633A004355'];
  for (const vin of vins) {
    const r = await call('criar_servico', { ...base, vin });
    assert.match(r.text, /criado/, r.text);
  }
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM services').get().n, 4);
  assert.deepEqual(ctx.db.prepare('SELECT vin FROM services ORDER BY id').all().map((r) => r.vin), vins);
  // O mesmo pedido de novo (mesmo VIN, logo em seguida) continua não duplicando.
  const again = await call('criar_servico', { ...base, vin: vins[3] });
  assert.match(again.text, /já tinha sido criado/);
  // Sem VIN: carro diferente no mesmo lugar também é outro serviço.
  const { vin_conferido, ...noVin } = base;
  assert.match((await call('criar_servico', { ...noVin, modelo: '2500' })).text, /criado/);
  assert.match((await call('criar_servico', { ...noVin, modelo: '2500' })).text, /já tinha sido criado/);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM services').get().n, 5);
});

// Monta um PDF de teste (com texto, ou só um desenho, como um papel escaneado).
async function makePdf(pages) {
  const PDFDocument = (await import('pdfkit')).default;
  const doc = new PDFDocument();
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise((r) => doc.on('end', r));
  pages.forEach((text, i) => {
    if (i) doc.addPage();
    if (text) doc.text(text);
    else doc.rect(50, 50, 200, 100).fill('#333');
  });
  doc.end();
  await done;
  return Buffer.concat(chunks);
}

test('mcp caixa de entrada: PDF do dono fica guardado e o Claude lê o texto', async (t) => {
  const { processMessage } = await import('../src/modules/whatsapp/index.js');
  const { ctx, call } = await setup(t);
  const pdf = await makePdf(['Gate Pass - CarMax Clermont\nPickup: 16731 State Road 50, Clermont FL 34711', 'VIN 1HGCM82633A004352\n2020 Ram 1500 Classic']);
  const wa = { sendText: async () => true, downloadMedia: async () => ({ buffer: pdf, mime: 'application/pdf' }) };
  await processMessage(ctx, wa, { id: 'p1', from: OWNER_PHONE, type: 'document', text: '', mediaId: 'm1', doc: { name: 'gatepass.pdf', mime: 'application/pdf' } });
  const row = ctx.db.prepare("SELECT * FROM jay_inbox WHERE wa_id = 'p1'").get();
  assert.ok(row.doc_file, 'guardou o PDF');
  assert.equal(row.file, null, 'PDF não vira foto');
  assert.ok(row.doc_text, 'o texto já foi tirado quando o PDF chegou');
  // O texto vem direto na caixa de entrada (o Claude por voz não abre arquivo).
  const listed = (await call('caixa_de_entrada')).text;
  assert.match(listed, new RegExp(`\\[${row.id}\\] .* arquivo: \\[arquivo gatepass.pdf\\]\\n    Texto do PDF \\(2 página\\(s\\)\\), texto do PDF:\\n      --- Página 1 ---\\n      Gate Pass - CarMax Clermont\\n      Pickup: 16731 State Road 50`));
  assert.match(listed, /      VIN 1HGCM82633A004352/);
  const r = await call('ver_arquivo_caixa', { id: row.id });
  assert.equal(r.error, false, r.text);
  assert.match(r.text, /2 página\(s\)/);
  assert.match(r.text, /--- Página 1 ---\nGate Pass - CarMax Clermont\nPickup: 16731 State Road 50, Clermont FL 34711/);
  assert.match(r.text, /--- Página 2 ---\nVIN 1HGCM82633A004352/);
  assert.equal((await call('ver_foto_caixa', { id: row.id })).error, true, 'não é foto');
  assert.equal((await call('ver_arquivo_caixa', { id: 999 })).error, true);
  // Colocar o PDF no gate pass do serviço (sem o Claude abrir o arquivo; funciona por voz).
  const sv = await call('criar_servico', { cliente_nome: 'CarMax', marca: 'Ram', modelo: '1500', retirada: '16731 State Road 50, Clermont FL', destino: '40 Oak Ave, Kissimmee FL', preco: 150, motorista: 'Jorge' });
  assert.equal(sv.error, false, sv.text);
  const sid = ctx.db.prepare('SELECT MAX(id) AS id FROM services').get().id;
  const att = await call('anexar_pdf_caixa', { ids: [row.id], numero_servico: sid });
  assert.equal(att.error, false, att.text);
  assert.match(att.text, /gatepass\.pdf\) colocado no gate pass do serviço/);
  const doc = ctx.db.prepare('SELECT * FROM service_docs WHERE service_id = ?').get(sid);
  assert.equal(doc.kind, 'gatepass');
  assert.equal(doc.name, 'gatepass.pdf');
  assert.deepEqual((await import('node:fs')).readFileSync(`${ctx.config.uploadsDir}/${doc.file}`), pdf);
  assert.match((await call('anexar_pdf_caixa', { ids: [row.id], numero_servico: sid })).text, /já estava/);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM service_docs').get().n, 1, 'não põe duas vezes');
  // PDF antigo, de antes de guardar o arquivo: a caixa avisa para mandar de novo.
  ctx.db.prepare("INSERT INTO jay_inbox (user_id, wa_id, type, text, created_at) VALUES (?, 'old', 'document', '[arquivo velho.pdf]', ?)").run(row.user_id, new Date().toISOString());
  assert.match((await call('caixa_de_entrada')).text, /velho\.pdf\]\n    \(O arquivo não ficou guardado/);

  // PDF escaneado (sem letra): o Gemini lê.
  ctx.config.geminiApiKey = 'k';
  const real = globalThis.fetch;
  t.after(() => (globalThis.fetch = real));
  globalThis.fetch = async (url, opts) => {
    if (!String(url).includes('generativelanguage.googleapis.com')) return real(url, opts);
    assert.equal(JSON.parse(opts.body).contents[0].parts[0].inline_data.mime_type, 'application/pdf');
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ texto: 'Tow order: 12 Main St, Orlando' }) }] } }] });
  };
  const scanned = await makePdf(['']);
  const wa2 = { sendText: async () => true, downloadMedia: async () => ({ buffer: scanned, mime: 'application/pdf' }) };
  await processMessage(ctx, wa2, { id: 'p2', from: OWNER_PHONE, type: 'document', text: '', mediaId: 'm2', doc: { name: 'scan.pdf', mime: 'application/pdf' } });
  const id2 = ctx.db.prepare("SELECT id FROM jay_inbox WHERE wa_id = 'p2'").get().id;
  assert.match((await call('caixa_de_entrada')).text, /Texto do PDF \(1 página\(s\)\), PDF escaneado, lido pelo Gemini.*\n      Tow order: 12 Main St, Orlando/);
  const r2 = await call('ver_arquivo_caixa', { id: id2 });
  assert.match(r2.text, /lido pelo Gemini/);
  assert.match(r2.text, /Tow order: 12 Main St, Orlando/);
});

test('mcp ferramentas: não pagos de um cliente vêm todos, sem corte, com total (conta do Edgar 16/12)', async (t) => {
  const { ctx, call } = await setup(t);
  const novo = (nome, tel, preco, i) =>
    call('criar_servico', { cliente_nome: nome, cliente_telefone: tel, marca: 'Kia', modelo: 'Soul', retirada: `${i + 1} First St, Orlando FL`, destino: `${i + 1} Second St, Orlando FL`, preco, motorista: 'Jorge' });
  // 3 antigos do Edgar, depois 40 de outro cliente: a lista "mais recentes" cortava os do Edgar.
  for (let i = 0; i < 3; i++) await novo('Edgard Conti Jr', '4074123416', 120, i);
  for (let i = 0; i < 40; i++) await novo('Outro Cliente', '4075550002', 100, 100 + i);
  ctx.db.prepare("UPDATE services SET status = 'concluido', completed_at = created_at").run();

  const geral = await call('listar_servicos', { data: 'todas', situacao: 'nao_pago' });
  assert.equal(geral.error, false, geral.text);
  assert.match(geral.text, /\(43\):/);
  assert.match(geral.text, /#1 · entregue · Edgard/);
  assert.match(geral.text, /Total que falta receber: \$4,360\.00 em 43 serviço/);

  const edgar = await call('listar_servicos', { cliente: 'Edgar', situacao: 'nao_pago' });
  assert.match(edgar.text, /Serviços de Edgard Conti Jr \(todas as datas\) \(3\):/);
  assert.match(edgar.text, /Total que falta receber: \$360\.00 em 3 serviço/);
  assert.doesNotMatch(edgar.text, /Outro Cliente/);

  assert.match((await call('listar_servicos', { cliente: '407 412 3416', situacao: 'nao_pago' })).text, /\$360\.00/);
  assert.match((await call('listar_servicos', { cliente: 'Ninguém Assim' })).text, /Nenhum cliente achado/);
});
