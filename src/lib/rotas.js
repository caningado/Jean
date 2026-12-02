// Milhas de carro entre a retirada e o destino, pelo Google Maps (Routes API).
// Precisa da chave GOOGLE_MAPS_API_KEY. Sem chave, nada é calculado e as milhas continuam à mão.
// Cada cálculo pede a rota normal com o valor do pedágio e, se ela tiver pedágio, também a rota sem pedágio.
// O valor do pedágio que o Google dá é o de CARRO (2 eixos): o guincho com carro em cima pode pagar mais.
// Reserva: se o Google falhar (ou não houver chave), calcula milhas e tempo pelo mapa aberto
// (endereço -> coordenadas pelo geocoder do sistema, rota pelo OSRM, grátis e sem chave). Sem valor de pedágio.

import { coordsOf, isMapReference } from './validate.js';

const ROUTES = 'https://routes.googleapis.com/directions/v2:computeRoutes';
// Link curto (maps.app.goo.gl, Waze) não tem as coordenadas: abre o link para achar.
const SHORT_LINK = /^https?:\/\/(maps\.app\.goo\.gl|goo\.gl|g\.co|waze\.com\/ul)\b/i;
const METERS_PER_MILE = 1609.344;
const OSRM = 'https://router.project-osrm.org/route/v1/driving/';

export function createRouter({ apiKey, geocoder = null, fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  if (!apiKey && !geocoder) return null;
  const cache = new Map();

  // Endereço, coordenadas ou link do mapa -> ponto que o Google entende. null = não deu para saber onde é.
  async function waypoint(location) {
    const text = String(location || '').trim();
    if (!text) return null;
    let coords = coordsOf(text);
    if (!coords && isMapReference(text)) {
      const url = text.match(/https?:\/\/[^\s]+/i)?.[0];
      if (url && SHORT_LINK.test(url)) {
        try {
          const res = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(5000) });
          coords = coordsOf(res.url) || coordsOf((await res.text()).slice(0, 200000));
        } catch {
          /* link quebrado ou sem internet */
        }
      }
      // Sobrou o que foi escrito junto do link (ex.: "Walmart Kissimmee https://...").
      if (!coords) {
        const rest = text.replace(/https?:\/\/[^\s]+/gi, '').trim();
        return rest.length >= 4 ? { address: rest } : null;
      }
    }
    if (coords) {
      const [latitude, longitude] = coords.split(',').map(Number);
      return { location: { latLng: { latitude, longitude } } };
    }
    return { address: text };
  }

  async function compute(from, to, avoidTolls, { plain = false } = {}) {
    const body = { origin: from, destination: to, travelMode: 'DRIVE', routingPreference: 'TRAFFIC_UNAWARE', units: 'IMPERIAL' };
    if (plain) {
      /* rota simples: sem valor do pedágio */
    } else if (avoidTolls) body.routeModifiers = { avoidTolls: true };
    else body.extraComputations = ['TOLLS'];
    let data;
    try {
      const res = await fetchImpl(ROUTES, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration' + (avoidTolls ? '' : ',routes.travelAdvisory.tollInfo'),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      data = await res.json().catch(() => null);
      if (!res.ok) {
        // O "reason" (ex.: BILLING_DISABLED, API_KEY_SERVICE_BLOCKED) diz o motivo de verdade.
        const reasons = (data?.error?.details || []).map((d) => d?.reason).filter(Boolean);
        const err = new Error([data?.error?.message || `Google Maps respondeu ${res.status}`, data?.error?.status, ...reasons, `chave termina em ${String(apiKey).slice(-4)}`].filter(Boolean).join(' | '));
        err.status = res.status;
        throw err;
      }
    } catch (err) {
      err.google = true;
      throw err;
    }
    const best = data?.routes?.[0];
    if (!best?.distanceMeters) return null;
    const out = { miles: Math.round((best.distanceMeters / METERS_PER_MILE) * 10) / 10, minutes: Math.round(parseInt(best.duration, 10) / 60) || null };
    if (!avoidTolls) {
      const prices = best.travelAdvisory?.tollInfo?.estimatedPrice || [];
      const usd = prices.find((p) => (p.currencyCode || 'USD') === 'USD');
      // tollInfo presente = a rota passa por pedágio. Sem preço = o Google não sabe quanto custa.
      out.has_tolls = Boolean(best.travelAdvisory?.tollInfo);
      out.toll_cents = usd ? Math.round(Number(usd.units || 0) * 100 + Number(usd.nanos || 0) / 1e7) : null;
    }
    return out;
  }

  // Duas rotas: a normal do Google (pode ter pedágio, com o valor do pedágio de CARRO) e a sem pedágio.
  // Devolve { miles, minutes, has_tolls, toll_cents, sem_pedagio: { miles, minutes } | null } ou null.
  // miles/minutes = rota normal (a mais rápida).
  async function route(origin, destination) {
    const key = `${String(origin).trim().toLowerCase()}|${String(destination).trim().toLowerCase()}`;
    if (cache.has(key)) return cache.get(key);
    const [from, to] = await Promise.all([waypoint(origin), waypoint(destination)]);
    if (!from || !to) return null;
    let result = null;
    let googleErr = null;
    if (apiKey) {
      try {
        result = await googleRoute(from, to);
      } catch (err) {
        googleErr = err;
      }
    }
    if (!result && geocoder) {
      const free = await freeRoute(from, to).catch(() => null);
      if (free) result = { ...free, google_erro: googleErr ? explainMapsError(googleErr).texto : null };
    }
    if (!result && googleErr) throw googleErr;
    if (result) {
      cache.set(key, result);
      if (cache.size > 500) cache.delete(cache.keys().next().value);
    }
    return result;
  }

  // Ponto do Google -> [lng, lat] (endereço vira coordenadas pelo geocoder).
  async function lngLat(point) {
    const ll = point.location?.latLng;
    if (ll) return [ll.longitude, ll.latitude];
    const m = (await geocoder.lookup(point.address, { limit: 1 }))?.matches?.[0];
    return m && Number.isFinite(m.lat) && Number.isFinite(m.lng) ? [m.lng, m.lat] : null;
  }

  // Rota pelo mapa aberto (OSRM). Só milhas e tempo: não sabe de pedágio.
  async function freeRoute(from, to) {
    const [a, b] = await Promise.all([lngLat(from), lngLat(to)]);
    if (!a || !b) return null;
    const res = await fetchImpl(`${OSRM}${a.join(',')};${b.join(',')}?overview=false`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const best = (await res.json())?.routes?.[0];
    if (!best?.distance) return null;
    return {
      miles: Math.round((best.distance / METERS_PER_MILE) * 10) / 10,
      minutes: Math.round(best.duration / 60) || null,
      has_tolls: false,
      toll_cents: null,
      sem_pedagio: null,
      fonte: 'mapa_aberto',
    };
  }

  async function googleRoute(from, to) {
    let main;
    try {
      main = await compute(from, to, false);
    } catch (err) {
      // Sem permissão para o valor do pedágio (faixa mais cara da Routes API): tenta a rota simples.
      if (err.status !== 403) throw err;
      try {
        main = await compute(from, to, true, { plain: true });
      } catch (err2) {
        err2.message += ' (também sem pedágio)';
        throw err2;
      }
      if (main) main = { ...main, has_tolls: false, toll_cents: null };
    }
    let result = main;
    if (main?.has_tolls) {
      // Só pede a rota sem pedágio quando a normal tem pedágio (economiza cálculos).
      const free = await compute(from, to, true).catch(() => null);
      result = { ...main, sem_pedagio: free && { miles: free.miles, minutes: free.minutes } };
    } else if (main) result = { ...main, sem_pedagio: null };
    return result;
  }

  return { route, lastError: null };
}

const tempo = (min) => (!min ? '' : min < 60 ? `${min} min` : `${Math.floor(min / 60)}h${String(min % 60).padStart(2, '0')}`);
const dolar = (cents) => `$${(cents / 100).toFixed(2)}`;

// As rotas em texto (para o Jay e o Claude). bold = '*' no WhatsApp.
export function routeLines(r, bold = '') {
  if (!r) return [];
  const b = (t) => `${bold}${t}${bold}`;
  if (r.fonte === 'mapa_aberto') return [`📍 Pelo mapa aberto: ${b(`${r.miles} mi`)}${r.minutes ? `, uns ${tempo(r.minutes)}` : ''} (o Google Maps não respondeu, então sem valor de pedágio).`];
  if (!r.has_tolls) return [`📍 Pelo Google Maps: ${b(`${r.miles} mi`)}${r.minutes ? `, uns ${tempo(r.minutes)}` : ''} (sem pedágio no caminho).`];
  const toll = r.toll_cents != null ? `pedágio ~${dolar(r.toll_cents)} (preço de carro)` : 'tem pedágio (valor não informado)';
  const lines = [`📍 Com pedágio: ${b(`${r.miles} mi`)}${r.minutes ? `, uns ${tempo(r.minutes)}` : ''}, ${toll}.`];
  if (r.sem_pedagio) lines.push(`📍 Sem pedágio: ${b(`${r.sem_pedagio.miles} mi`)}${r.sem_pedagio.minutes ? `, uns ${tempo(r.sem_pedagio.minutes)}` : ''}.`);
  return lines;
}

// Erro do Google em português simples, com o que o dono precisa fazer.
export function explainMapsError(err) {
  const msg = String(err?.message || '');
  const raw = msg.slice(0, 300);
  if (/API key not valid|API_KEY_INVALID|invalid api key/i.test(msg))
    return { motivo: 'chave_invalida', texto: 'A chave do Google Maps (GOOGLE_MAPS_API_KEY no Render) está errada ou foi apagada.', raw };
  if (/billing/i.test(msg) || /BILLING_DISABLED/.test(msg))
    return { motivo: 'faturamento', texto: 'O faturamento (billing) do projeto no Google Cloud não está ligado. O Google exige um cartão cadastrado, mesmo no uso grátis.', raw };
  if (/has not been used|is disabled|SERVICE_DISABLED|not been enabled|API_NOT_ACTIVATED/i.test(msg))
    return { motivo: 'api_desligada', texto: 'A "Routes API" não está ativada no projeto do Google Cloud da chave.', raw };
  if (/not authorized to use this API|API_KEY_SERVICE_BLOCKED|referer|restricted|blocked|IP address/i.test(msg))
    return { motivo: 'restricao', texto: 'A chave do Google Maps tem uma restrição que bloqueia o sistema (restrição de site/IP ou de API sem a "Routes API" na lista).', raw };
  if (/quota|RESOURCE_EXHAUSTED|rate limit/i.test(msg) || err?.status === 429)
    return { motivo: 'cota', texto: 'Acabou a cota de cálculos do Google Maps (limite diário da chave).', raw };
  if (/timeout|aborted|fetch failed|ENOTFOUND|ECONN/i.test(msg))
    return { motivo: 'rede', texto: 'O Google Maps não respondeu a tempo. Tente de novo.', raw };
  return { motivo: 'outro', texto: `O Google Maps deu erro: ${raw}`, raw };
}

// Calcula sem quebrar nada: qualquer erro vira null (e fica no log).
// O último erro do Google fica em ctx.rotas.lastError, para mostrar ao dono o motivo.
export async function routeMiles(ctx, pickup, dropoff) {
  if (!ctx.rotas || !pickup || !dropoff) return null;
  try {
    const r = await ctx.rotas.route(pickup, dropoff);
    ctx.rotas.lastError = null;
    return r;
  } catch (err) {
    ctx.log('Google Maps (milhas):', err.message);
    ctx.rotas.lastError = err.google ? explainMapsError(err) : { motivo: 'outro', texto: `Erro ao calcular a rota: ${err.message}`, raw: err.message };
    return null;
  }
}
