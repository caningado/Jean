// PDFs do motorista: pagamento da semana e fechamento do mês (em português).
import { startDoc, pagedDoc, writePageNumbers, drawLetterhead, drawFooter, sectionLabel, usd, amount, RED, DARK, GRAY, LINE, SOFT } from '../invoice/pdf.js';

const GREEN = '#15803D';
const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const mesNome = (mes) => `${MESES[Number(mes.slice(5, 7)) - 1]} de ${mes.slice(0, 4)}`;
const dm = (day) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;
const semana = (w) => `${dm(w.start)} a ${dm(w.end)}`;

function tiersText(tiers) {
  const sorted = [...tiers].sort((a, b) => a.from_cents - b.from_cents);
  return sorted
    .map((t, i) => {
      const next = sorted[i + 1];
      if (!t.from_cents && next) return `${t.pct}% abaixo de ${usd(next.from_cents)}`;
      return `${t.pct}% a partir de ${usd(t.from_cents)}`;
    })
    .join('  ·  ');
}

// week: primeiro dia da semana ("2026-10-24") para o PDF semanal; sem week = fechamento do mês.
export function renderDriverStatement({ company, logo, data, week = null }) {
  const w = week ? data.weeks.find((x) => x.start === week) : null;
  const title = w ? 'PAGAMENTO\nDA SEMANA' : 'FECHAMENTO\nDO MÊS';
  const { doc, done } = startDoc(`${w ? 'Semana' : 'Fechamento'} ${data.driver.name} ${w ? w.start : data.mes}`, company);
  const spots = pagedDoc(doc);
  const L = 50;
  const R = doc.page.width - 50;
  const W = R - L;
  const BOTTOM = doc.page.height - 80;
  const footer = `${data.driver.name} · ${w ? `semana de ${semana(w)}` : mesNome(data.mes)}`;

  // Cabeçalho (logo, título e dados) igual em todas as páginas (dono 18/12/2026).
  const top = () => {
    let y = drawLetterhead(doc, company, logo);
    doc.rect(L, y, W, 2).fill(RED);
    y += 14;
    doc.font('Helvetica-Bold').fontSize(20).fillColor(DARK).text(title, L, y, { width: W - 250, lineGap: -2 });
    let my = y + 2;
    for (const [k, v] of [
      ['Motorista', data.driver.name],
      w ? ['Semana', semana(w)] : ['Mês', mesNome(data.mes)],
      w ? ['Mês', mesNome(data.mes)] : ['Serviços', String(data.services.length)],
    ]) {
      doc.font('Helvetica').fontSize(9.5).fillColor(GRAY).text(k, R - 230, my, { width: 80 });
      doc.font('Helvetica-Bold').fontSize(9.5).fillColor(DARK).text(v, R - 150, my, { width: 150, align: 'right' });
      my += 15;
    }
    // "Página X de N" embaixo dos dados, escrito no fim.
    spots.push({ y: my, lx: R - 230, lw: 80, vx: R - 150, vw: 150 });
    return Math.max(doc.y, my + 15) + 18;
  };
  let y = top();

  // Três números
  const boxW = (W - 20) / 3;
  const due = w ? w.amount_cents - w.paid_cents : data.settlement_cents - data.settled_cents;
  const boxes = w
    ? [
        ['Faturamento da semana', usd(w.revenue_cents)],
        ['Porcentagem', `${w.pct}%`],
        [w.paid_cents >= w.amount_cents && w.amount_cents ? 'Pago' : 'Valor a pagar', usd(w.amount_cents)],
      ]
    : [
        ['Faturamento do mês', usd(data.revenue_cents)],
        ['Porcentagem final', `${data.pct}%`],
        ['Total do mês', usd(data.commission_cents)],
      ];
  boxes.forEach(([k, v], i) => {
    const x = L + i * (boxW + 10);
    const hi = i === 2;
    doc.roundedRect(x, y, boxW, 56, 6).fillAndStroke(hi ? '#FDECEE' : SOFT, LINE);
    doc.font('Helvetica').fontSize(9).fillColor(GRAY).text(k, x + 12, y + 11, { width: boxW - 24 });
    doc.font('Helvetica-Bold').fontSize(16).fillColor(hi ? RED : DARK).text(v, x + 12, y + 26, { width: boxW - 24 });
  });
  y += 66;
  doc.font('Helvetica').fontSize(8.5).fillColor(GRAY).text(
    w
      ? `A porcentagem vem do faturamento do mês até o fim desta semana: ${usd(w.month_to_date_cents)}.  Faixas: ${tiersText(data.tiers)}.`
      : `Faixas: ${tiersText(data.tiers)}.`,
    L,
    y,
    { width: W }
  );
  y = doc.y + 18;

  const need = (h) => {
    if (y + h > BOTTOM) {
      drawFooter(doc, company, footer);
      doc.addPage();
      y = top();
      return true;
    }
    return false;
  };
  const header = (cols) => {
    doc.rect(L, y, W, 22).fill(RED);
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#FFFFFF');
    for (const c of cols) doc.text(c.title, c.x, y + 7, { width: c.w, align: c.align || 'left', lineBreak: false });
    y += 22;
  };
  const rows = (cols, list, values) => {
    header(cols);
    list.forEach((item, i) => {
      if (need(20)) header(cols);
      if (i % 2 === 1) doc.rect(L, y, W, 20).fill(SOFT);
      doc.font('Helvetica').fontSize(9).fillColor(DARK);
      values(item).forEach((v, j) => doc.text(String(v), cols[j].x, y + 6, { width: cols[j].w, align: cols[j].align || 'left', lineBreak: false, ellipsis: true }));
      y += 20;
    });
    doc.moveTo(L, y).lineTo(R, y).lineWidth(0.5).strokeColor(LINE).stroke();
  };

  // Semanas do mês (só no fechamento)
  if (!w) {
    sectionLabel(doc, 'SEMANAS', L, y);
    y += 16;
    const cols = [
      { title: 'SEMANA', x: L + 10, w: 80 },
      { title: 'SERV.', x: L + 95, w: 35, align: 'right' },
      { title: 'FATURADO', x: L + 140, w: 70, align: 'right' },
      { title: 'NO MÊS', x: L + 215, w: 75, align: 'right' },
      { title: '%', x: L + 295, w: 35, align: 'right' },
      { title: 'VALOR', x: L + 335, w: 70, align: 'right' },
      { title: 'PAGO', x: R - 80, w: 70, align: 'right' },
    ];
    rows(cols, data.weeks, (x) => [semana(x), x.services, amount(x.revenue_cents), amount(x.month_to_date_cents), `${x.pct}%`, amount(x.amount_cents), x.paid_cents ? amount(x.paid_cents) : '–']);
    y += 16;

    // Acerto: cada pagamento aparece numa linha.
    const weekly = data.payments.filter((p) => p.kind === 'semanal');
    const settles = data.payments.filter((p) => p.kind === 'acerto');
    need(110 + (Math.max(1, weekly.length) + settles.length) * 17);
    sectionLabel(doc, 'ACERTO DO MÊS', L, y);
    y += 16;
    const line = (k, v, bold = false) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(10).fillColor(bold ? DARK : GRAY).text(k, L, y, { width: W - 160, lineBreak: false });
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(10).fillColor(DARK).text(v, R - 150, y, { width: 150, align: 'right' });
      y += 17;
    };
    line(`Faturamento do mês ${usd(data.revenue_cents)} × ${data.pct}%`, usd(data.commission_cents));
    const paidOn = (p) => new Date(p.created_at).toLocaleDateString('pt-BR', { timeZone: data.timeZone, day: '2-digit', month: '2-digit' });
    const weekOf = (p) => data.weeks.find((x) => x.start === p.week_start);
    if (!weekly.length) line('Nenhum pagamento semanal feito', usd(0));
    for (const p of weekly) {
      const wk = weekOf(p);
      line(`Pagamento da semana ${wk ? semana(wk) : dm(p.week_start || '')} (pago em ${paidOn(p)})`, `- ${usd(p.amount_cents)}`);
    }
    for (const p of settles) line(`Acerto pago em ${paidOn(p)}`, `- ${usd(p.amount_cents)}`);
    y += 4;
    const owed = due;
    doc.rect(L, y, W, 32).fill(owed > 0 ? RED : owed < 0 ? '#B45309' : GREEN);
    doc.font('Helvetica-Bold').fontSize(12).fillColor('#FFFFFF')
      .text(owed > 0 ? 'ACERTO A PAGAR AO MOTORISTA' : owed < 0 ? 'MOTORISTA RECEBEU A MAIS' : 'MÊS QUITADO', L + 12, y + 10, { width: 300, lineBreak: false });
    doc.text(usd(Math.abs(owed)), R - 160, y + 10, { width: 148, align: 'right', lineBreak: false });
    y += 52;
  } else {
    // Situação do pagamento da semana
    const paid = w.paid_cents >= w.amount_cents && w.amount_cents > 0;
    doc.rect(L, y, W, 32).fill(paid ? GREEN : RED);
    doc.font('Helvetica-Bold').fontSize(12).fillColor('#FFFFFF')
      .text(paid ? 'PAGO' : w.paid_cents ? 'FALTA PAGAR' : 'VALOR A PAGAR', L + 12, y + 10, { width: 300, lineBreak: false });
    doc.text(usd(paid ? w.paid_cents : due), R - 160, y + 10, { width: 148, align: 'right', lineBreak: false });
    y += 52;
  }

  // Serviços
  const list = w ? data.services.filter((s) => s.day >= w.start && s.day <= w.end) : data.services;
  need(70);
  sectionLabel(doc, w ? 'SERVIÇOS DA SEMANA' : 'SERVIÇOS DO MÊS', L, y);
  y += 16;
  if (!list.length) {
    doc.font('Helvetica').fontSize(10).fillColor(GRAY).text('Nenhum serviço entregue.', L, y);
    y += 20;
  } else {
    const cols = [
      { title: 'DATA', x: L + 10, w: 40 },
      { title: 'CLIENTE', x: L + 55, w: 170 },
      { title: 'CELULAR', x: L + 230, w: 60 },
      { title: 'VEÍCULO', x: L + 295, w: 145 },
      { title: 'VALOR', x: R - 80, w: 70, align: 'right' },
    ];
    rows(cols, list, (s) => [dm(s.day), s.contact_name || '', s.contact_phone ? '••• ' + String(s.contact_phone).slice(-4) : '', s.vehicle || '', amount(s.price_cents)]);
    doc.font('Helvetica-Bold').fontSize(10).fillColor(DARK).text('Total faturado', L + 295, y + 8, { width: 145, lineBreak: false });
    doc.text(usd(list.reduce((t, s) => t + s.price_cents, 0)), R - 100, y + 8, { width: 90, align: 'right', lineBreak: false });
    y += 30;
  }

  drawFooter(doc, company, footer);
  writePageNumbers(doc, spots);
  doc.end();
  return done;
}
