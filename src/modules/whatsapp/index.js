// Módulo WhatsApp: liga o robô à API oficial do WhatsApp Business (Meta Cloud API).
// Recebe as mensagens da equipe pelo webhook, passa para o robô e manda as respostas.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { normalizePhone, nowIso, formatPhone, HttpError } from '../../lib/util.js';
import { speak, toOgg, textoParaFala, MAX_FALA } from '../../lib/tts.js';

const migrations = [
  `CREATE TABLE whatsapp_messages (
     id TEXT PRIMARY KEY,
     phone TEXT,
     received_at TEXT NOT NULL
   );`,
];

// isTeam(telefone): o robô só manda mensagem para quem é da equipe (ADM ou motorista ativo).
// Trava contra enxurrada: no máximo FLOOD_MAX mensagens para o mesmo número em FLOOD_MS
// (11/11: o Jay mandou mais de 200 mensagens para a Viviane num dia). Conversa normal fica bem abaixo disso.
export const FLOOD_MAX = 40;
export const FLOOD_MS = 10 * 60000;

export function createWhatsAppClient(config, fetchImpl = fetch, { isTeam = () => false, log = () => {}, now = () => Date.now() } = {}) {
  const { token, phoneNumberId, apiVersion } = config.whatsapp;
  const base = `https://graph.facebook.com/${apiVersion}`;
  const headers = { Authorization: `Bearer ${token}` };
  const recent = new Map(); // telefone → horários das últimas mensagens mandadas
  const warned = new Map(); // telefone → quando avisou no log que travou
  // Jay em silêncio (JAY_WHATSAPP desligado): nada sai pelo WhatsApp, para ninguém.
  const silent = (to, what) => {
    if (config.whatsapp.conversar !== false) return false;
    log(`WhatsApp: Jay em silêncio (JAY_WHATSAPP desligado), não mandei ${what} para ${formatPhone(to)}.`);
    return true;
  };
  const guard = (to) => {
    const phone = normalizePhone(to);
    const t = now();
    const list = (recent.get(phone) || []).filter((at) => t - at < FLOOD_MS);
    if (list.length >= FLOOD_MAX) {
      recent.set(phone, list);
      if (!warned.has(phone) || t - warned.get(phone) > FLOOD_MS) {
        warned.set(phone, t);
        log(`WhatsApp: TRAVA – já mandei ${list.length} mensagens para ${formatPhone(phone)} em 10 min. Parei de mandar para esse número por um tempo.`);
      }
      throw new Error(`Trava: muitas mensagens seguidas para ${formatPhone(phone)}.`);
    }
    list.push(t);
    recent.set(phone, list);
  };

  return {
    configured: Boolean(token && phoneNumberId),

    // { exceção: true } passa pelo silêncio: o VIN lido da foto do dono (pedido do dono 18/11)
    // e o texto de cobrança ao fim do serviço, só para o dono (03/12).
    async sendText(to, body, { excecao = false } = {}) {
      if (!excecao && silent(to, 'texto')) return false;
      // Trava: nunca fala com cliente nem com ninguém de fora da equipe.
      if (!isTeam(to)) throw new Error(`Bloqueado: ${formatPhone(to)} não é da equipe, o robô não manda mensagem para fora.`);
      guard(to);
      const res = await fetchImpl(`${base}/${phoneNumberId}/messages`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: normalizePhone(to), type: 'text', text: { body: body.slice(0, 4096) } }),
      });
      if (!res.ok) throw new Error(`WhatsApp respondeu ${res.status}: ${await res.text()}`);
      return true;
    },

    // Foto (ex.: a que o Jay não entendeu, para a pessoa de apoio ver).
    async sendImage(to, buffer, mime = 'image/jpeg', caption = '') {
      if (silent(to, 'foto')) return false;
      if (!isTeam(to)) throw new Error(`Bloqueado: ${formatPhone(to)} não é da equipe, o robô não manda mensagem para fora.`);
      guard(to);
      const form = new FormData();
      form.append('messaging_product', 'whatsapp');
      form.append('type', mime);
      form.append('file', new Blob([buffer], { type: mime }), mime === 'image/png' ? 'foto.png' : 'foto.jpg');
      const up = await fetchImpl(`${base}/${phoneNumberId}/media`, { method: 'POST', headers, body: form });
      if (!up.ok) throw new Error(`WhatsApp (subir foto) respondeu ${up.status}: ${await up.text()}`);
      const { id } = await up.json();
      const res = await fetchImpl(`${base}/${phoneNumberId}/messages`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: normalizePhone(to), type: 'image', image: { id, caption: caption.slice(0, 1000) } }),
      });
      if (!res.ok) throw new Error(`WhatsApp respondeu ${res.status}: ${await res.text()}`);
      return true;
    },

    // Foto por link público (a Meta baixa a imagem do link), com legenda opcional.
    // Usada no texto de cobrança ao fim do serviço, só para o dono (exceção ao silêncio, 03/12).
    async sendImageLink(to, link, caption = '', { excecao = false } = {}) {
      if (!excecao && silent(to, 'foto')) return false;
      if (!isTeam(to)) throw new Error(`Bloqueado: ${formatPhone(to)} não é da equipe, o robô não manda mensagem para fora.`);
      guard(to);
      const image = caption ? { link, caption: caption.slice(0, 1000) } : { link };
      const res = await fetchImpl(`${base}/${phoneNumberId}/messages`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: normalizePhone(to), type: 'image', image }),
      });
      if (!res.ok) throw new Error(`WhatsApp respondeu ${res.status}: ${await res.text()}`);
      return true;
    },

    // Mensagem de voz (.ogg Opus): sobe o arquivo na Meta e manda como áudio.
    async sendAudio(to, ogg) {
      if (silent(to, 'áudio')) return false;
      if (!isTeam(to)) throw new Error(`Bloqueado: ${formatPhone(to)} não é da equipe, o robô não manda mensagem para fora.`);
      guard(to);
      const form = new FormData();
      form.append('messaging_product', 'whatsapp');
      form.append('type', 'audio/ogg');
      form.append('file', new Blob([ogg], { type: 'audio/ogg' }), 'voz.ogg');
      const up = await fetchImpl(`${base}/${phoneNumberId}/media`, { method: 'POST', headers, body: form });
      if (!up.ok) throw new Error(`WhatsApp (subir áudio) respondeu ${up.status}: ${await up.text()}`);
      const { id } = await up.json();
      const res = await fetchImpl(`${base}/${phoneNumberId}/messages`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: normalizePhone(to), type: 'audio', audio: { id } }),
      });
      if (!res.ok) throw new Error(`WhatsApp respondeu ${res.status}: ${await res.text()}`);
      return true;
    },

    // Foto do perfil do número do robô: sobe a imagem na Meta (upload em partes) e grava no perfil.
    async setProfilePhoto(buffer, mime = 'image/png') {
      const call = async (url, opts, what) => {
        const res = await fetchImpl(url, opts);
        if (!res.ok) throw new Error(`WhatsApp (${what}) respondeu ${res.status}: ${await res.text()}`);
        return res.json();
      };
      const appId = config.whatsapp.appId || (await call(`${base}/app`, { headers }, 'achar o app')).id;
      const session = await call(`${base}/${appId}/uploads?file_length=${buffer.length}&file_type=${encodeURIComponent(mime)}`, { method: 'POST', headers }, 'abrir upload');
      const { h } = await call(`${base}/${session.id}`, { method: 'POST', headers: { Authorization: `OAuth ${token}`, file_offset: '0' }, body: buffer }, 'subir foto');
      await call(
        `${base}/${phoneNumberId}/whatsapp_business_profile`,
        { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ messaging_product: 'whatsapp', profile_picture_handle: h }) },
        'gravar foto'
      );
      return true;
    },

    async downloadMedia(mediaId) {
      const meta = await fetchImpl(`${base}/${mediaId}`, { headers });
      if (!meta.ok) throw new Error(`Falha ao buscar mídia ${mediaId}: ${meta.status}`);
      const { url, mime_type } = await meta.json();
      const file = await fetchImpl(url, { headers });
      if (!file.ok) throw new Error(`Falha ao baixar mídia ${mediaId}: ${file.status}`);
      return { buffer: Buffer.from(await file.arrayBuffer()), mime: mime_type };
    },
  };
}

// Confere se a mensagem veio mesmo da Meta (assinatura com o App Secret).
export function validSignature(rawBody, header, appSecret) {
  if (!appSecret) return true;
  if (!header?.startsWith('sha256=')) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex');
  return expected.length === header.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(header));
}

// Tira do formato da Meta só o que interessa: quem mandou, texto e mídia.
export function extractMessages(payload) {
  const out = [];
  for (const entry of payload?.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      const names = Object.fromEntries((value.contacts || []).map((c) => [c.wa_id, c.profile?.name]));
      for (const m of value.messages || []) {
        const msg = { id: m.id, from: m.from, name: names[m.from] || null, type: m.type, text: '', mediaId: null };
        if (m.type === 'text') msg.text = m.text?.body || '';
        else if (m.type === 'image') {
          msg.mediaId = m.image?.id;
          msg.text = m.image?.caption || '';
        } else if (m.type === 'document' && m.document?.mime_type?.startsWith('image/')) {
          msg.mediaId = m.document.id;
          msg.text = m.document.caption || '';
        } else if (m.type === 'document' && m.document?.id) {
          // PDF (gate pass, pedido de serviço): o robô lê e abre o serviço.
          msg.mediaId = m.document.id;
          msg.doc = { name: m.document.filename || '', mime: m.document.mime_type || '' };
        } else if (m.type === 'audio' && m.audio?.id) {
          // Mensagem de voz: o robô entende com o Gemini.
          msg.mediaId = m.audio.id;
          msg.audio = true;
        } else if (m.type === 'location' && m.location) {
          // Localização 📍 mandada pelo WhatsApp: vira texto com nome, endereço e coordenadas.
          const { latitude, longitude, name, address } = m.location;
          const label = [name, address].filter(Boolean).join(', ');
          msg.location = { latitude, longitude };
          msg.text = `${label ? label + ' ' : ''}(${latitude}, ${longitude})`;
        } else if (m.type === 'contacts' && m.contacts?.length) {
          // Cartão de contato (o cliente que mandou o serviço): vira texto com nome e telefone.
          msg.text = m.contacts
            .map((c) => {
              const phone = c.phones?.find((p) => p.wa_id)?.wa_id || c.phones?.[0]?.phone || '';
              return `Contato do cliente: ${c.name?.formatted_name || [c.name?.first_name, c.name?.last_name].filter(Boolean).join(' ') || 'sem nome'}${phone ? ` ${phone}` : ''}`;
            })
            .join('\n');
        } else if (m.type === 'button') msg.text = m.button?.text || '';
        else if (m.type === 'interactive') msg.text = m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || '';
        out.push(msg);
      }
    }
  }
  return out;
}

export async function processMessage(ctx, client, msg) {
  // A Meta às vezes entrega a mesma mensagem duas vezes.
  const table = client.canal === 'sms' ? 'sms_messages' : 'whatsapp_messages';
  const seen = ctx.db.prepare(`INSERT OR IGNORE INTO ${table} (id, phone, received_at) VALUES (?, ?, ?)`).run(msg.id, msg.from, nowIso());
  if (!Number(seen.changes)) return;

  // O mesmo caminho atende o WhatsApp e o SMS (módulo sms): client.canal diz por onde veio.
  const canal = client.canal || 'whatsapp';
  const nome = canal === 'sms' ? 'SMS' : 'WhatsApp';
  const user = ctx.bot.findUser(msg.from);
  if (!user) {
    ctx.log(`${nome}: mensagem de ${formatPhone(msg.from)}, que não está em Menu › Equipe (o robô não responde).`);
    return handleOutsider(ctx, client, msg);
  }
  ctx.log(`${nome}: mensagem de ${user.name} (${formatPhone(msg.from)}), tipo ${msg.type}.`);
  // Avisos do sistema (fila, cobrança, aviso da manhã) vão pelo canal que a pessoa usou por último.
  try {
    ctx.api.canais?.mark(user.id, canal);
  } catch (err) {
    ctx.log('Canal: não consegui guardar', err.message);
  }
  // Localização 📍: as próximas fotos saem carimbadas com esse endereço (o WhatsApp tira o GPS das fotos).
  if (msg.location) {
    try {
      ctx.api.fotos?.noteLocation(user.id, msg.location);
    } catch (err) {
      ctx.log('Fotos: não consegui guardar a localização', err.message);
    }
  }
  // Cópia na caixa de entrada do Jay (para o Claude ler depois). Nunca atrapalha o robô.
  // Dono mandou serviço/localização/recado (não comando): o Jay só guarda, quem cria é o Claude
  // (escolha do Caningado 14/11). Comandos e conversas em andamento continuam com o Jay.
  let held = false;
  try {
    ctx.api.caixa?.save(user, msg);
    held = !!ctx.api.caixa?.holds(user, msg);
  } catch (err) {
    ctx.log('Caixa de entrada: não consegui guardar a mensagem', err.message);
  }
  if (held) {
    const note = ctx.api.caixa.receipt(user);
    if (note) await client.sendText(msg.from, note);
    return;
  }

  if (!msg.audio && !msg.mediaId) {
    if (!msg.text) {
      await client.sendText(msg.from, 'Por enquanto eu entendo texto, áudio e fotos. Mande *ajuda* para ver os comandos.');
      return;
    }
    return queueText(ctx, client, user, msg);
  }
  // Foto ou áudio: antes, responde os textos que estavam esperando (a ordem importa).
  await flushTexts(ctx, client, msg.from);
  const file = await client.downloadMedia(msg.mediaId);
  // Foto do dono: a caixa de entrada guarda a imagem para o Claude poder ver (ex.: qual é o carro).
  try {
    ctx.api.caixa?.attachMedia(user, msg, file);
  } catch (err) {
    ctx.log('Caixa de entrada: não consegui guardar a foto', err.message);
  }
  // PDF do dono (pedido de serviço, gate pass): a caixa guarda o arquivo para o Claude ler.
  if (msg.doc) {
    try {
      if (ctx.api.caixa?.attachDoc(user, msg, file)) await ctx.api.caixa.readDoc(msg);
    } catch (err) {
      ctx.log('Caixa de entrada: não consegui guardar o PDF', err.message);
    }
  }
  // Áudio do dono: o Jay escreve o que foi falado na caixa de entrada (o Claude não ouve áudio).
  // Roda junto com a resposta do Jay, sem atrasar.
  const transcribing = msg.audio ? Promise.resolve(ctx.api.caixa?.transcribe(user, msg, file)).catch((err) => ctx.log('Caixa de entrada: não consegui escrever o áudio', err.message)) : null;
  if (msg.doc) {
    const mime = String(file?.mime || msg.doc.mime).split(';')[0].trim().toLowerCase();
    return answer(ctx, client, user, { phone: msg.from, doc: { buffer: file?.buffer, mime, name: msg.doc.name } });
  }
  try {
    await answer(ctx, client, user, { phone: msg.from, text: msg.text, media: msg.audio ? null : file, audio: msg.audio ? file : null });
  } finally {
    await transcribing;
  }
}

async function answer(ctx, client, user, input) {
  // Jay em silêncio: não executa comando nenhum (o dono não veria a resposta). As mensagens do
  // dono já ficaram na caixa de entrada para o Claude.
  if (ctx.config.whatsapp.conversar === false) {
    // Única exceção: foto do dono com VIN. O Jay lê e manda o VIN sozinho numa mensagem, fácil
    // de copiar, como antes (pedido do dono 18/11). Foto sem VIN: continua em silêncio.
    if (user.role === 'dono' && input.media?.buffer && ctx.api.vin?.readForOwner) {
      const vin = await ctx.api.vin.readForOwner(input.media.buffer, input.media.mime).catch((err) => (ctx.log('Falha ao ler VIN da foto', err), null));
      if (vin) {
        for (const reply of vin) await client.sendText(input.phone, reply, { excecao: true });
        ctx.log(`WhatsApp: Jay em silêncio, mas mandou o VIN lido da foto para ${user.name}.`);
        return;
      }
    }
    ctx.log(`WhatsApp: Jay em silêncio, mensagem de ${user.name} não foi executada${user.role === 'dono' ? ' (ficou na caixa de entrada)' : ''}.`);
    return;
  }
  const replies = await ctx.bot.handle(input);
  for (const reply of replies) await client.sendText(input.phone, reply);
  ctx.log(`${client.canal === 'sms' ? 'SMS' : 'WhatsApp'}: ${replies.length} resposta(s) enviada(s) para ${user.name}.`);
  // Quem mandou áudio recebe a resposta também em áudio (o texto continua indo, para quem prefere ler).
  if (input.audio) await replyByVoice(ctx, client, input.phone, replies);
}

// Textos que chegam em sequência (várias mensagens encaminhadas de uma vez, o cartão do contato,
// o valor digitado logo depois) esperam uns segundos e vão juntos para o robô, como uma mensagem só.
const waiting = new WeakMap();
function queueText(ctx, client, user, msg) {
  const wait = ctx.config.whatsapp.juntarMs;
  if (!(wait > 0)) return answer(ctx, client, user, { phone: msg.from, text: msg.text });
  if (!waiting.has(ctx)) waiting.set(ctx, new Map());
  const byPhone = waiting.get(ctx);
  let batch = byPhone.get(msg.from);
  if (!batch) {
    batch = { user, texts: [], done: [] };
    byPhone.set(msg.from, batch);
  }
  batch.texts.push(msg.text);
  clearTimeout(batch.timer);
  batch.timer = setTimeout(() => flushTexts(ctx, client, msg.from).catch((err) => ctx.log('Erro ao processar mensagem do WhatsApp', err)), wait);
  return new Promise((resolve) => batch.done.push(resolve));
}

async function flushTexts(ctx, client, phone) {
  const batch = waiting.get(ctx)?.get(phone);
  if (!batch) return;
  waiting.get(ctx).delete(phone);
  clearTimeout(batch.timer);
  try {
    if (batch.texts.length > 1) ctx.log(`WhatsApp: ${batch.texts.length} mensagens de ${batch.user.name} juntas numa só.`);
    await answer(ctx, client, batch.user, { phone, text: batch.texts.join('\n') });
  } finally {
    batch.done.forEach((resolve) => resolve());
  }
}

export async function replyByVoice(ctx, client, to, replies, voice = { speak, toOgg }) {
  if (!ctx.config.roboVoz || !ctx.config.geminiApiKey || !client.sendAudio) return;
  const fala = textoParaFala(replies.join('\n'));
  if (!fala || fala.length > MAX_FALA) return;
  try {
    await client.sendAudio(to, await voice.toOgg(await voice.speak(ctx, fala)));
  } catch (err) {
    ctx.log('WhatsApp: não consegui responder em áudio', err.message);
  }
}

// Alguém de fora da equipe (cliente, amigo) mandou mensagem: só guarda o contato.
// O robô nunca responde: quem fala com cliente é o dono, pelo app WhatsApp Business.
export async function handleOutsider(ctx, client, msg) {
  ctx.data.contacts.findOrCreate({ phone: msg.from, name: msg.name, source: client.canal || 'whatsapp' });
}

const JAY_FOTO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'public', 'jay.png');

function routes(api, ctx) {
  // Botão no painel (Testar o Jay): põe a carinha do Jay como foto do número do robô.
  api.post('/whatsapp/foto-jay', async (req, res) => {
    if (req.user.role !== 'dono') throw new HttpError(403, 'Só o ADM troca a foto do robô.');
    const client = ctx.api.whatsapp.client;
    if (!client.configured) throw new HttpError(400, 'O WhatsApp ainda não está ligado (WHATSAPP_TOKEN no Render).');
    try {
      await client.setProfilePhoto(fs.readFileSync(JAY_FOTO), 'image/png');
    } catch (err) {
      ctx.log('WhatsApp: não consegui trocar a foto do robô', err.message);
      throw new HttpError(502, `A Meta não aceitou a foto: ${err.message.slice(0, 300)}`);
    }
    res.json({ ok: true });
  });
}

function publicRoutes(app, ctx) {
  const { verifyToken, appSecret } = ctx.config.whatsapp;
  const client = ctx.api.whatsapp.client;

  // A Meta chama isto uma vez para confirmar o webhook.
  app.get('/webhook/whatsapp', (req, res) => {
    if (req.query['hub.mode'] === 'subscribe' && verifyToken && req.query['hub.verify_token'] === verifyToken) {
      return res.status(200).send(String(req.query['hub.challenge'] || ''));
    }
    res.sendStatus(403);
  });

  app.post('/webhook/whatsapp', express.raw({ type: '*/*', limit: '2mb' }), (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    if (!validSignature(raw, req.headers['x-hub-signature-256'], appSecret)) {
      ctx.log('WhatsApp: chegou mensagem com assinatura errada. Confira o WHATSAPP_APP_SECRET no Render (App settings › Basic › App secret).');
      return res.sendStatus(401);
    }
    // Responde logo para a Meta não reenviar; o processamento continua em seguida.
    res.sendStatus(200);
    let payload;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }
    for (const msg of extractMessages(payload)) {
      processMessage(ctx, client, msg).catch((err) => ctx.log('Erro ao processar mensagem do WhatsApp', err));
    }
    // A Meta aceita a mensagem e só depois avisa se não conseguiu entregar (ex.: fora da janela de 24 h).
    for (const st of failedStatuses(payload)) {
      const why = (st.errors || []).map((e) => `${e.code} ${e.title || ''} ${e.error_data?.details || ''}`.trim()).join('; ') || 'sem detalhe';
      ctx.log(`WhatsApp: a Meta NÃO entregou a mensagem para ${formatPhone(st.recipient_id || '')}: ${why}`);
      ctx.whatsappFailures.set(normalizePhone(st.recipient_id || ''), { at: Date.now(), why, code: st.errors?.[0]?.code });
    }
  });
}

export function failedStatuses(payload) {
  const out = [];
  for (const entry of payload?.entry || []) for (const ch of entry.changes || []) for (const st of ch.value?.statuses || []) if (st.status === 'failed') out.push(st);
  return out;
}

export default {
  name: 'whatsapp',
  label: 'WhatsApp',
  migrations,
  routes,
  publicRoutes,
  setup(ctx) {
    const client = createWhatsAppClient(ctx.config, fetch, { isTeam: (phone) => Boolean(ctx.bot.findUser(phone)), log: (...a) => ctx.log(...a) });
    ctx.api.whatsapp = { client };
    ctx.whatsappFailures = new Map(); // último erro de entrega da Meta por telefone
    if (client.configured) {
      ctx.send = (to, text, opts) => client.sendText(to, text, opts);
      ctx.sendImage = (to, buffer, mime, caption) => client.sendImage(to, buffer, mime, caption);
      ctx.sendImageLink = (to, link, caption, opts) => client.sendImageLink(to, link, caption, opts);
    } else {
      ctx.log('WhatsApp não configurado (WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID). Use o simulador no painel.');
    }
  },
};
