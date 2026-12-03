// Texto de cobrança pronto ao fim do serviço (pedido do dono 03/12):
// fotos do depois (link), cliente, valor e o Zelle para receber. Em português (dono 03/12).
// Quando o serviço é marcado como Entregue, o Jay manda esse texto SÓ para o dono no WhatsApp,
// mesmo com o Jay em silêncio (exceção, como a do VIN). O dono encaminha ao cliente.
// COBRANCA_WHATSAPP=off desliga o envio automático (o Claude continua gerando o texto).
import { formatMoney, formatPhone } from '../../lib/util.js';

function vehicleName(service) {
  let info = service.vin_info;
  if (typeof info === 'string') {
    try {
      info = JSON.parse(info);
    } catch {
      info = null;
    }
  }
  const fromVin = info ? [info.year, info.make, info.model].filter(Boolean).join(' ') : '';
  return fromVin || service.vehicle || '';
}

// Sempre o Zelle do dono (dados da invoice da J&J), mesmo em serviço da VIP (dono 03/12).
function zelleFor(ctx) {
  const c = ctx.api.invoice?.getCompany?.() || {};
  const zelle = c.zelle || ctx.config.zelle?.contact || '';
  return zelle ? { zelle, zelleName: c.zelleName || ctx.config.zelle?.name || c.name || '' } : null;
}

// Devolve { text, afterCount, link } — text é o que vai para o cliente.
// comLink: false tira o link das fotos do texto (no WhatsApp as fotos vão como imagens).
export function cobrancaText(ctx, service, { comLink = true } = {}) {
  const first = String(service.contact_name || '').trim().split(/\s+/)[0] || '';
  const vehicle = vehicleName(service);
  const afterCount = ctx.db
    .prepare("SELECT COUNT(*) AS n FROM photos WHERE service_id = ? AND kind = 'depois' AND COALESCE(origin, '') <> 'caixa'")
    .get(service.id).n;
  const link = afterCount ? ctx.api.fotos?.afterLink(service.id) || '' : '';
  const price = service.price_cents || 0;
  const b = ctx.api.pagamentos ? ctx.api.pagamentos.balance(service) : { received_cents: 0, to_receive_cents: 0, open_cents: price };
  const due = b.open_cents;
  const z = zelleFor(ctx);

  const lines = [`Olá${first ? `, ${first}` : ''}! Seu veículo${vehicle ? ` (${vehicle})` : ''} foi entregue. ✅`];
  if (link && comLink) lines.push('', 'Fotos da entrega:', link);
  if (price > 0) {
    lines.push('');
    if (due === 0 && b.to_receive_cents === 0) {
      lines.push(`Valor do serviço: ${formatMoney(price)} – PAGO. Obrigado!`);
    } else if (b.received_cents > 0) {
      lines.push(`Valor do serviço: ${formatMoney(price)}`, `Já pago: ${formatMoney(b.received_cents)}`, `Falta pagar: ${formatMoney(due)}`);
    } else {
      lines.push(`Valor do serviço: ${formatMoney(price)}`);
    }
    if (due > 0 && z) lines.push('', 'Pagamento pelo Zelle:', `${z.zelle}`, `Nome: ${z.zelleName}`);
  }
  lines.push('', 'Obrigado pela preferência!');
  return { text: lines.join('\n'), afterCount, link, due_cents: due, price_cents: price };
}

// Primeira mensagem para o dono (em português), antes do texto para encaminhar.
export function cobrancaHeader(ctx, service, info) {
  const who = [service.contact_name, service.contact_phone ? formatPhone(service.contact_phone) : ''].filter(Boolean).join(' · ') || 'sem cliente';
  const avisos = [];
  if (!info.afterCount) avisos.push('⚠️ Ainda sem fotos do depois.');
  if (!info.price_cents) avisos.push('⚠️ Serviço sem valor.');
  return [`🏁 Serviço #${service.id} entregue (${who}).`, 'Fotos e texto prontos abaixo: é só encaminhar ao cliente.', ...avisos].join('\n');
}

// Mais que isso, as outras ficam no link do texto.
const MAX_FOTOS = 10;

const OFF = ['off', '0', 'nao', 'não', 'false'];

// Chamado pelo núcleo quando o serviço passa para Entregue.
export function afterDone({ ctx, service }) {
  if (OFF.includes(String(process.env.COBRANCA_WHATSAPP || '').trim().toLowerCase())) return [];
  if (!ctx.send) return [];
  const owners = ctx.db.prepare("SELECT phone FROM users WHERE active = 1 AND role = 'dono'").all();
  if (!owners.length) return [];
  // Espera um pouco: a última foto do depois pode estar chegando junto com o "Entregue".
  const delay = Number(process.env.COBRANCA_ESPERA_MS ?? 60000);
  const timer = setTimeout(async () => {
    try {
      const fresh = ctx.data.services.get(service.id);
      if (!fresh || fresh.status !== 'concluido') return;
      const info = cobrancaText(ctx, fresh);
      // Fotos do depois como mensagens de imagem (a Meta baixa pelo mesmo link público), com legenda.
      const fotos = info.link && ctx.sendImageLink ? Array.from({ length: Math.min(info.afterCount, MAX_FOTOS) }, (_, n) => `${info.link}/${n + 1}.jpg`) : [];
      for (const o of owners) {
        await ctx.send(o.phone, cobrancaHeader(ctx, fresh, info), { excecao: true });
        let foram = 0;
        for (const [n, url] of fotos.entries()) {
          try {
            await ctx.sendImageLink(o.phone, url, `Serviço #${fresh.id} – foto ${n + 1} de ${fotos.length}`, { excecao: true });
            foram++;
          } catch (err) {
            ctx.log?.(`Não consegui mandar a foto ${n + 1} do serviço #${fresh.id}`, err);
          }
        }
        // Se alguma foto não foi, o link volta para o texto.
        const texto = fotos.length && foram === fotos.length && info.afterCount <= MAX_FOTOS ? cobrancaText(ctx, fresh, { comLink: false }).text : info.text;
        await ctx.send(o.phone, texto, { excecao: true });
      }
    } catch (err) {
      ctx.log?.(`Não consegui mandar o texto de cobrança do serviço #${service.id}`, err);
    }
  }, delay);
  timer.unref?.();
  return [];
}
