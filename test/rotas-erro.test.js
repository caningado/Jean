import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRouter, routeMiles, explainMapsError } from '../src/lib/rotas.js';

const googleError = (status, message) => async () => ({ ok: false, status, url: '', json: async () => ({ error: { message } }), text: async () => '' });

test('erro do Google vira motivo em português e fica em lastError', async () => {
  const rotas = createRouter({ apiKey: 'x', fetchImpl: googleError(403, 'Routes API has not been used in project 123 before or it is disabled.') });
  const ctx = { rotas, log: () => {} };
  assert.equal(await routeMiles(ctx, 'Orlando, FL', 'Tampa, FL'), null);
  assert.equal(rotas.lastError.motivo, 'api_desligada');
});

test('explica chave errada, faturamento e restrição', () => {
  assert.equal(explainMapsError({ message: 'API key not valid. Please pass a valid API key.' }).motivo, 'chave_invalida');
  assert.equal(explainMapsError({ message: 'This API method requires billing to be enabled.' }).motivo, 'faturamento');
  assert.equal(explainMapsError({ message: 'Requests from referer <empty> are blocked.' }).motivo, 'restricao');
});

test('rota certa limpa o erro', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ routes: [{ distanceMeters: 160934, duration: '5400s' }] }) });
  const rotas = createRouter({ apiKey: 'x', fetchImpl });
  rotas.lastError = { motivo: 'outro' };
  const r = await routeMiles({ rotas, log: () => {} }, 'A street 1', 'B street 2');
  assert.equal(r.miles, 100);
  assert.equal(rotas.lastError, null);
});

test('motivo do Google (reason) entra na mensagem', async () => {
  const fetchImpl = async () => ({ ok: false, status: 403, json: async () => ({ error: { message: 'The caller does not have permission', status: 'PERMISSION_DENIED', details: [{ reason: 'BILLING_DISABLED' }] } }) });
  const rotas = createRouter({ apiKey: 'x', fetchImpl });
  await routeMiles({ rotas, log: () => {} }, 'A street 1', 'B street 2');
  assert.equal(rotas.lastError.motivo, 'faturamento');
  assert.match(rotas.lastError.raw, /PERMISSION_DENIED/);
});

test('sem permissão para pedágio: calcula a rota simples', async () => {
  const bodies = [];
  const fetchImpl = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    bodies.push(body);
    if (body.extraComputations) return { ok: false, status: 403, json: async () => ({ error: { message: 'The caller does not have permission', status: 'PERMISSION_DENIED' } }) };
    return { ok: true, status: 200, json: async () => ({ routes: [{ distanceMeters: 160934, duration: '5400s' }] }) };
  };
  const rotas = createRouter({ apiKey: 'abcd1234', fetchImpl });
  const r = await routeMiles({ rotas, log: () => {} }, 'A street 1', 'B street 2');
  assert.equal(r.miles, 100);
  assert.equal(r.has_tolls, false);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].routeModifiers, undefined);
});

test('Google nega: calcula pelo mapa aberto (OSRM)', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(String(url));
    if (String(url).includes('routes.googleapis')) return { ok: false, status: 403, json: async () => ({ error: { message: 'The caller does not have permission', status: 'PERMISSION_DENIED' } }) };
    return { ok: true, status: 200, json: async () => ({ routes: [{ distance: 136794, duration: 5400 }] }) };
  };
  const geocoder = { lookup: async (q) => ({ status: 'ok', matches: [{ label: q, lat: 28.5, lng: -81.4 }] }) };
  const rotas = createRouter({ apiKey: 'abcd', geocoder, fetchImpl });
  const r = await routeMiles({ rotas, log: () => {} }, 'Orlando, FL', 'Tampa, FL');
  assert.equal(r.fonte, 'mapa_aberto');
  assert.equal(r.miles, 85);
  assert.equal(r.minutes, 90);
  assert.ok(urls.some((u) => u.includes('router.project-osrm.org')));
});

test('sem chave do Google, mas com geocoder: usa o mapa aberto', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ routes: [{ distance: 1609.344, duration: 120 }] }) });
  const geocoder = { lookup: async () => ({ status: 'ok', matches: [{ lat: 1, lng: 2 }] }) };
  const r = await createRouter({ geocoder, fetchImpl }).route('A street 1', 'B street 2');
  assert.equal(r.miles, 1);
});
