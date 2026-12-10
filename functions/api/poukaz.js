// Cloudflare Pages Function
// Endpoint: POST /api/poukaz
// Objednávka dárkového poukazu z úvodní stránky: pošle e-mail majiteli přes Resend.
//
// Env variables (stejné jako u /api/rezervace):
//   RESEND_API_KEY, MAIL_FROM, MAIL_TO

const TYPES = {
  interier: 'Hloubkové čištění interiéru, 3 000 Kč',
  vstupni: 'Vstupní poukaz, 1 500 Kč',
  castka: 'Poukaz na libovolnou částku (od 1 000 Kč)',
};

// Platba za poukaz. ACCOUNT doplň ve tvaru '123456789/0100' nebo '19-123456789/0100'.
// Dokud je prázdné, zákazník uvidí jen, že mu platební údaje pošleš e-mailem (jako dřív).
const ACCOUNT = '202974145/0600';
// Slib, kdy poukaz přijde, např. 'do 24 hodin od připsání platby'. Prázdné = 'po připsání platby'.
const PROMISE = 'ještě ten den, kdy platba dorazí';
const PRICES = { interier: 3000, vstupni: 1500 };

const recentSubmits = new Map();
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 3;

export async function onRequestPost(context) {
  const { request, env } = context;
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };

  try {
    if (!env.RESEND_API_KEY || !env.MAIL_FROM || !env.MAIL_TO) {
      console.error('Missing env vars');
      return json({ ok: false, error: 'config' }, 500, headers);
    }

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const now = Date.now();
    const list = (recentSubmits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
    if (list.length >= RATE_MAX) return json({ ok: false, error: 'rate_limit' }, 429, headers);

    const body = await readBody(request);
    if (!body || typeof body !== 'object') return json({ ok: false, error: 'invalid_body' }, 400, headers);

    // Honeypot: bot si myslí, že prošel
    if (body.website) return json({ ok: true }, 200, headers);

    const typ = sanitize(body.typ);
    const castka = Number(String(body.castka || '').replace(/\s/g, ''));
    const name = sanitize(body.name);
    const email = sanitize(body.email);
    const phone = sanitize(body.phone);
    const zdroj = sanitize(body.zdroj);
    const note = sanitize(body.note);

    const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    if (
      !TYPES[typ] ||
      (typ === 'castka' && !(castka >= 1000 && castka <= 100000)) ||
      name.length < 2 ||
      !emailOk ||
      phone.replace(/\D/g, '').length < 9
    ) {
      return json({ ok: false, error: 'validation' }, 400, headers);
    }

    const amount = typ === 'castka' ? Math.round(castka) : PRICES[typ];
    const vs = makeVs();
    const pay = payment(amount, vs);
    const record = { typ, castka: typ === 'castka' ? castka : null, name, email, phone, zdroj, note, amount, vs };
    const resp = await sendEmail(env, record);
    if (!resp || !resp.ok) {
      console.error('Resend error:', resp && resp.status, resp ? await resp.text() : 'no response');
      return json({ ok: false, error: 'send_failed' }, 502, headers);
    }

    list.push(now);
    recentSubmits.set(ip, list);
    // potvrzení zákazníkovi s platebními údaji; když se nepovede, objednávka i tak platí
    try {
      const c = await sendCustomerEmail(env, record, pay);
      if (!c || !c.ok) console.error('Customer mail failed:', c && c.status);
    } catch (e) { console.error('Customer mail error:', e); }
    return json({ ok: true, vs, amount, account: pay ? pay.account : null, qr: pay ? pay.qr : null, promise: PROMISE || null }, 200, headers);
  } catch (e) {
    console.error('Unhandled:', e);
    return json({ ok: false, error: 'server' }, 500, headers);
  }
}

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), { status, headers });
}

async function readBody(request) {
  const type = request.headers.get('content-type') || '';
  if (type.includes('application/json')) return request.json().catch(() => null);
  try {
    const form = await request.formData();
    return Object.fromEntries(form.entries());
  } catch (e) {
    return null;
  }
}

function sanitize(v) {
  if (v == null) return '';
  return String(v).trim().slice(0, 2000);
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function makeVs() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return String(d.getUTCFullYear()).slice(2) + p(d.getUTCMonth() + 1) + p(d.getUTCDate()) + String(Math.floor(Math.random() * 900) + 100);
}

function kc(n) {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' Kč';
}

// Číslo účtu -> obrázek QR platby (český formát SPD, generátor Paylibo, který banky běžně používají)
function payment(amount, vs) {
  const m = ACCOUNT.replace(/\s/g, '').match(/^(?:(\d{1,6})-)?(\d{2,10})\/(\d{4})$/);
  if (!m) return null;
  const q = new URLSearchParams({ accountNumber: m[2], bankCode: m[3], amount: amount.toFixed(2), currency: 'CZK', vs, message: 'Darkovy poukaz Express Detailing', size: '240' });
  if (m[1]) q.set('accountPrefix', m[1]);
  return { account: ACCOUNT, qr: 'https://api.paylibo.com/paylibo/generator/czech/image?' + q.toString() };
}

function rows(r) {
  return [
    ['Poukaz', TYPES[r.typ] + (r.castka ? `: ${r.castka} Kč` : '')],
    ['Částka', kc(r.amount)],
    ['Variabilní symbol', r.vs],
    ['Jméno', r.name],
    ['E-mail', r.email],
    ['Telefon', r.phone],
    r.zdroj ? ['Odkud se dozvěděl/a', r.zdroj] : null,
    r.note ? ['Poznámka', r.note] : null,
  ].filter(Boolean);
}

function sendEmail(env, r) {
  const data = rows(r);
  const text = ['Nová objednávka poukazu', '', ...data.map(([k, v]) => `${k}: ${v}`), '', (ACCOUNT ? 'Zákazník dostal platební údaje a QR kód e-mailem. Po připsání platby (VS ' + r.vs + ') pošli PDF poukaz.' : 'Pošli platební údaje a po připsání platby PDF poukaz.')].join('\n');
  const html =
    '<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#18191b">' +
    '<h1 style="font-size:20px;margin:0 0 16px">Nová objednávka poukazu</h1>' +
    '<table style="border-collapse:collapse;width:100%">' +
    data.map(([k, v]) => `<tr><td style="padding:8px 0;border-bottom:1px solid #ddd;color:#57595e;width:38%">${esc(k)}</td><td style="padding:8px 0;border-bottom:1px solid #ddd">${esc(v)}</td></tr>`).join('') +
    '</table><p style="margin-top:20px;color:#57595e;font-size:14px">' + (ACCOUNT ? 'Zákazník dostal platební údaje a QR kód e-mailem. Po připsání platby (VS ' + esc(r.vs) + ') pošli PDF poukaz.' : 'Pošli platební údaje a po připsání platby PDF poukaz.') + '</p></div>';

  return fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: env.MAIL_FROM,
      to: [env.MAIL_TO],
      reply_to: r.email,
      subject: `Objednávka poukazu: ${r.name}`,
      html,
      text,
      tags: [{ name: 'source', value: 'web-poukaz' }],
    }),
  });
}

function sendCustomerEmail(env, r, pay) {
  const when = PROMISE || 'po připsání platby';
  const lines = pay
    ? ['Dobrý den,', '', 'děkuji za objednávku dárkového poukazu. Platbu prosím pošlete na tyto údaje:', '', `Číslo účtu: ${pay.account}`, `Částka: ${kc(r.amount)}`, `Variabilní symbol: ${r.vs}`, '', `Při platbě prosím vyplňte variabilní symbol ${r.vs}. Podle něj platbu poznám. Pokud platíte bez QR kódu, napište do zprávy pro příjemce i své jméno.`, '', `Poukaz vám pošlu e-mailem jako PDF ${when}. Můžete ho vytisknout nebo přeposlat obdarovanému.`, 'Platí do 31. 12. 2027.', '', 'Jan Nechvíle, Express Detailing', '+420 792 302 615']
    : ['Dobrý den,', '', 'děkuji za objednávku dárkového poukazu. Ozvu se vám s platebními údaji.', `Poukaz vám pošlu e-mailem jako PDF ${when}.`, '', 'Jan Nechvíle, Express Detailing', '+420 792 302 615'];
  const td = 'padding:8px 0;border-bottom:1px solid #ddd';
  const html =
    '<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#18191b;line-height:1.5">' +
    '<h1 style="font-size:20px;margin:0 0 12px">Děkuji za objednávku poukazu</h1>' +
    (pay
      ? '<p style="margin:0 0 16px">Platbu prosím pošlete na tyto údaje. Nejrychlejší je naskenovat QR kód v mobilní bance.</p>' +
        '<table style="border-collapse:collapse;width:100%;margin-bottom:16px">' +
        `<tr><td style="${td};color:#57595e;width:45%">Číslo účtu</td><td style="${td}"><b>${esc(pay.account)}</b></td></tr>` +
        `<tr><td style="${td};color:#57595e">Částka</td><td style="${td}"><b>${esc(kc(r.amount))}</b></td></tr>` +
        `<tr><td style="${td};color:#57595e">Variabilní symbol</td><td style="${td}"><b>${esc(r.vs)}</b></td></tr></table>` +
        `<p style="margin:0 0 16px;padding:12px 14px;background:#f3f3f0;border-radius:8px"><b>Při platbě prosím vyplňte variabilní symbol ${esc(r.vs)}.</b> Podle něj platbu poznám. Pokud platíte bez QR kódu, napište do zprávy pro příjemce i své jméno.</p>` +
        `<p style="margin:0 0 16px"><img src="${esc(pay.qr)}" width="200" height="200" alt="QR platba"></p>` +
        `<p style="margin:0 0 8px">Poukaz vám pošlu e-mailem jako PDF ${esc(when)}. Můžete ho vytisknout nebo přeposlat obdarovanému. Platí do 31. 12. 2027.</p>`
      : `<p>Ozvu se vám s platebními údaji. Poukaz vám pošlu e-mailem jako PDF ${esc(when)}.</p>`) +
    '<p style="margin-top:20px;color:#57595e;font-size:14px">Jan Nechvíle, Express Detailing<br>+420 792 302 615</p></div>';
  return fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: env.MAIL_FROM,
      to: [r.email],
      reply_to: env.MAIL_TO,
      subject: 'Dárkový poukaz Express Detailing: platební údaje',
      html,
      text: lines.join('\n'),
      tags: [{ name: 'source', value: 'web-poukaz-zakaznik' }],
    }),
  });
}
