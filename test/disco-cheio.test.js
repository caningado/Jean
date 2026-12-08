import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createApp } from '../src/app.js';
import { makeContext, OWNER_PHONE } from './helpers.js';
import { diskInfo, diskLow } from '../src/lib/disco.js';

test('Disco cheio: foto não salva dá mensagem clara e avisa o dono (uma vez)', async (t) => {
  const ctx = makeContext();
  const sent = [];
  ctx.send = async (to, text, opts) => sent.push({ to, text, opts });
  const server = createApp(ctx).listen(0);
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const cookie = (await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: OWNER_PHONE, pin: '1234' }) })).headers.get('set-cookie').split(';')[0];
  const call = (method, path, body, type = 'application/json') =>
    fetch(`${base}/api${path}`, { method, headers: { Cookie: cookie, 'Content-Type': type }, body: body && (type === 'application/json' ? JSON.stringify(body) : body) });
  const s = await (await call('POST', '/services', { contact_name: 'Ana', pickup: '12 Main St, Orlando FL', price: '150' })).json();

  const real = fs.writeFileSync;
  const full = mock.method(fs, 'writeFileSync', (file, ...rest) => {
    if (String(file).includes('servico-')) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    return real.call(fs, file, ...rest);
  });
  const jpg = Buffer.from([255, 216, 255, 217]);
  const res = await call('POST', `/services/${s.id}/photos?kind=depois`, jpg, 'image/jpeg');
  assert.equal(res.status, 507);
  assert.match((await res.json()).error, /disco do servidor está cheio/i);
  // Nenhuma foto "fantasma" no serviço.
  assert.equal((await (await call('GET', `/services/${s.id}/photos`)).json()).length, 0);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, OWNER_PHONE);
  assert.equal(sent[0].opts.excecao, true);
  assert.match(sent[0].text, /Disco do servidor cheio/);
  assert.match(sent[0].text, /Disks/);
  // Segunda foto: mesmo erro, sem repetir o aviso.
  assert.equal((await call('POST', `/services/${s.id}/photos?kind=depois`, jpg, 'image/jpeg')).status, 507);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.length, 1);

  // Com espaço de novo, salva normal.
  full.mock.restore();
  assert.equal((await call('POST', `/services/${s.id}/photos?kind=depois`, jpg, 'image/jpeg')).status, 201);

  // Tela de Backup mostra o espaço do disco.
  const info = await (await call('GET', '/backup')).json();
  assert.ok(info.disk.total > 0);
  assert.equal(typeof info.disk_low, 'boolean');
});

test('Disco quase cheio: acima de 90% ou menos de 300 MB livres', () => {
  const GB = 1024 ** 3;
  assert.equal(diskLow({ total: 10 * GB, free: 5 * GB, used_pct: 50 }), false);
  assert.equal(diskLow({ total: 10 * GB, free: 0.9 * GB, used_pct: 91 }), true);
  assert.equal(diskLow({ total: 2 * GB, free: 0.2 * GB, used_pct: 90 }), true);
  assert.equal(diskLow(null), false);
  assert.ok(diskInfo('.').total > 0);
});
