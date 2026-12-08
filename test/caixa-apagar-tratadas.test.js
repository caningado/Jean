import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeContext, OWNER_PHONE } from './helpers.js';
import { cleanTreatedPhotos } from '../src/modules/mcp/caixa.js';

test('Caixa do Jay: foto tratada há mais de 2 dias é apagada; a levada para o serviço continua lá', () => {
  const ctx = makeContext();
  const dono = ctx.db.prepare('SELECT * FROM users WHERE phone = ?').get(OWNER_PHONE);
  const service = ctx.data.services.create({ contact_name: 'Ana', pickup: '12 Main St, Orlando FL' }, dono.id);
  const jpg = Buffer.from([255, 216, 255, 217]);
  const foto = (n) => {
    const msg = { id: `wamid.${n}`, from: OWNER_PHONE, mediaId: `m${n}`, text: '' };
    ctx.api.caixa.save(dono, msg);
    assert.equal(ctx.api.caixa.attachMedia(dono, msg, { buffer: jpg, mime: 'image/jpeg' }), true);
    return ctx.db.prepare('SELECT * FROM jay_inbox WHERE wa_id = ?').get(msg.id);
  };
  const velha = foto(1);
  const nova = foto(2);
  const aberta = foto(3);
  // A velha foi levada para o serviço e tratada há 3 dias; a nova foi tratada agora.
  const [photoId] = ctx.api.caixa.attachToService([velha.id], service.id, dono);
  const now = new Date('2026-12-10T12:00:00Z');
  const mark = ctx.db.prepare('UPDATE jay_inbox SET done_at = ? WHERE id = ?');
  mark.run('2026-12-07T12:00:00.000Z', velha.id);
  mark.run('2026-12-10T11:00:00.000Z', nova.id);

  const out = cleanTreatedPhotos(ctx, now);
  assert.equal(out.count, 1);
  assert.equal(out.bytes, jpg.length);
  const file = (r) => path.join(ctx.config.uploadsDir, r.file);
  assert.ok(!fs.existsSync(file(velha)));
  assert.equal(ctx.db.prepare('SELECT file FROM jay_inbox WHERE id = ?').get(velha.id).file, null);
  assert.ok(fs.existsSync(file(nova)), 'tratada há pouco: ainda dá para escolher');
  assert.ok(fs.existsSync(file(aberta)), 'não tratada: fica');
  // A cópia no serviço continua.
  const photo = ctx.db.prepare('SELECT * FROM photos WHERE id = ?').get(photoId);
  assert.ok(fs.existsSync(path.join(ctx.config.uploadsDir, photo.file)));
  // Rodar de novo não faz nada.
  assert.equal(cleanTreatedPhotos(ctx, now).count, 0);
});
