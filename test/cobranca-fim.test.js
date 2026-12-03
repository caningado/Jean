import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { makeContext, OWNER_PHONE } from './helpers.js';
import { cobrancaText } from '../src/modules/fotos/cobranca.js';

// Pedido do dono (03/12): ao entregar, o Jay manda só para ele o texto pronto com fotos do depois, valor e Zelle.
test('Entregue: dono recebe o texto de cobrança pronto, mesmo com o Jay em silêncio', async (t) => {
  process.env.COBRANCA_ESPERA_MS = '0';
  process.env.PUBLIC_URL = 'https://towing.example';
  t.after(() => {
    delete process.env.COBRANCA_ESPERA_MS;
    delete process.env.PUBLIC_URL;
  });
  const ctx = makeContext({ JAY_WHATSAPP: '' });
  const sent = [];
  ctx.send = async (to, text, opts) => (sent.push({ to, text, opts }), true);
  const imgs = [];
  ctx.sendImageLink = async (to, link, caption, opts) => (imgs.push({ to, link, caption, opts }), true);
  const server = createApp(ctx).listen(0);
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const cookie = (await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: OWNER_PHONE, pin: '1234' }) })).headers.get('set-cookie').split(';')[0];
  const call = (method, path, body, type = 'application/json') =>
    fetch(`${base}/api${path}`, { method, headers: { Cookie: cookie, 'Content-Type': type }, body: body && (type === 'application/json' ? JSON.stringify(body) : body) });
  const jpg = Buffer.from([255, 216, 255, 217]);

  const s = await (await call('POST', '/services', { contact_name: 'Ana Souza', contact_phone: '4075551234', pickup: '12 Main St, Orlando FL', vehicle: 'Honda Civic', price: '150' })).json();
  await call('POST', `/services/${s.id}/photos?kind=antes&angle=frente`, jpg, 'image/jpeg');
  await call('POST', `/services/${s.id}/photos?kind=depois&angle=frente`, jpg, 'image/jpeg');
  await call('POST', `/services/${s.id}/photos?kind=depois&angle=traseira`, jpg, 'image/jpeg');
  await ctx.api.fotos.stamped();
  const res = await call('PATCH', `/services/${s.id}`, { status: 'concluido' });
  assert.equal(res.status, 200, await res.clone().text());
  await new Promise((r) => setTimeout(r, 50));

  const mine = sent.filter((m) => m.to === OWNER_PHONE);
  assert.equal(mine.length, 1, 'só o texto, sem aviso antes');
  assert.ok(mine.every((m) => m.opts?.excecao), 'passa pelo silêncio só como exceção');
  assert.doesNotMatch(mine[0].text, /Serviço #/);
  const text = mine[0].text;
  assert.match(text, /^Olá, Ana! Seu veículo foi entregue com segurança no destino\.\nAs fotos da entrega estão logo abaixo\./);
  assert.match(text, /Valor do serviço: \$150\.00/);
  assert.match(text, /Pagamento via Zelle para Towing J&J: \(321\) 295-6778/);
  assert.doesNotMatch(text, /\/fotos\//, 'fotos foram como imagem, sem link no texto');
  assert.match(text, /Obrigado por escolher a Towing J&J\. Estamos à disposição sempre que precisar\.$/);

  // As 2 fotos do depois foram como imagem, pelo link público, com legenda.
  assert.equal(imgs.length, 2);
  assert.ok(imgs.every((m) => m.to === OWNER_PHONE && m.opts?.excecao));
  assert.ok(imgs.every((m) => !m.caption), 'fotos sem legenda');
  const foto = new URL(imgs[1].link).pathname;
  assert.match(foto, /^\/fotos\/.+\/2\.jpg$/);
  assert.equal((await fetch(base + foto)).status, 200);
  const page = await (await fetch(base + foto.replace(/\/2\.jpg$/, ''))).text();
  assert.match(page, /Vehicle photos \(2\)/);

  // Pagou uma parte: mostra o que falta.
  ctx.db.prepare("INSERT INTO payments (service_id, amount_cents, method, status, created_at) VALUES (?, 5000, 'zelle', 'recebido', '2026-12-03')").run(s.id);
  const parcial = cobrancaText(ctx, ctx.data.services.get(s.id)).text;
  assert.match(parcial, /Falta pagar: \$100\.00/);
  // Pago tudo: sem Zelle.
  ctx.db.prepare("INSERT INTO payments (service_id, amount_cents, method, status, created_at) VALUES (?, 10000, 'zelle', 'recebido', '2026-12-03')").run(s.id);
  const pago = cobrancaText(ctx, ctx.data.services.get(s.id)).text;
  assert.match(pago, /PAGO/);
  assert.doesNotMatch(pago, /Zelle/);
});
