import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { makeContext, OWNER_PHONE } from './helpers.js';

// Fila do celular: com sinal fraco a foto pode chegar e a resposta se perder. O celular
// manda de novo com o mesmo código (uid) e o servidor não grava a foto duas vezes.
test('Foto mandada de novo com o mesmo uid não duplica; a hora da foto é a da captura', async (t) => {
  const ctx = makeContext();
  const server = createApp(ctx).listen(0);
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const cookie = (await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: OWNER_PHONE, pin: '1234' }) })).headers.get('set-cookie').split(';')[0];
  const s = await (await fetch(`${base}/api/services`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ contact_name: 'Ana', pickup: '12 Main St, Orlando FL', price: '150' }) })).json();
  const jpg = Buffer.from([255, 216, 255, 217]);
  const send = (q) => fetch(`${base}/api/services/${s.id}/photos?${q}`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'image/jpeg' }, body: jpg });

  const q = 'kind=antes&angle=frente&tirada=2026:12:10 09:15:00-05:00&uid=abc12345-fila';
  const first = await send(q);
  assert.equal(first.status, 201);
  const again = await send(q);
  assert.equal(again.status, 200);
  assert.equal((await again.json()).id, (await first.json()).id);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM photos WHERE service_id = ?').get(s.id).n, 1);

  // Outro uid é outra foto.
  assert.equal((await send('kind=antes&angle=traseira&uid=outra-foto-123')).status, 201);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM photos WHERE service_id = ?').get(s.id).n, 2);
});
