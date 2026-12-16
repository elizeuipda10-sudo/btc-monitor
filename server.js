// BTC Monitor Institucional — SOMENTE monitoramento e alertas. Sem ordens, sem API Key da Binance.
const http = require('http'), fs = require('fs'), path = require('path'), WebSocket = require('ws');
const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data'), FILE = path.join(DATA_DIR, 'data.json');
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN, TG_CHAT = process.env.TELEGRAM_CHAT_ID, PASS = process.env.APP_PASSWORD;
const UP = ['resistencia', 'liquidez_acima'], DN = ['suporte', 'liquidez_abaixo'];
const NOMES = { resistencia: 'Resistência', suporte: 'Suporte', liquidez_acima: 'Liquidez acima', liquidez_abaixo: 'Liquidez abaixo',
  alvo_alta: 'Alvo de alta', alvo_baixa: 'Alvo de baixa', invalidacao_alta: 'Invalidação (cenário de alta)', invalidacao_baixa: 'Invalidação (cenário de baixa)' };
const TIPOS = Object.keys(NOMES);

let db = { levels: [], alerts: [], notas: '', config: { ativo: false, proxPct: 0.15, cooldownMin: 10, volMult: 1.5 } };
try { const d = JSON.parse(fs.readFileSync(FILE, 'utf8')); db = { ...db, ...d, config: { ...db.config, ...d.config } }; } catch {}
const save = () => { try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(FILE + '.tmp', JSON.stringify(db)); fs.renameSync(FILE + '.tmp', FILE); } catch (e) { console.error('save', e.message); } };

const live = { price: null, ws: false, last: 0, err: '', tg: TG_TOKEN && TG_CHAT ? 'aguardando' : 'não configurado', c: { v: 0, buy: 0 }, imb: null };
let vols = [], st = {}, lastSent = {}, sock, backoff = 1000;
const avgVol = () => vols.length >= 5 ? vols.reduce((a, b) => a + b, 0) / vols.length : 0;
const fmt = n => 'US$ ' + Number(n).toLocaleString('pt-BR', { maximumFractionDigits: 2 });
const zone = l => { const a = l.preco, b = l.preco2 || a; return [Math.min(a, b), Math.max(a, b)]; };
// Espelha suportes para o referencial de "resistência" (assim a lógica é escrita uma vez)
const tr = (l, p) => { const [lo, hi] = zone(l); return UP.includes(l.tipo) ? { p, lo, hi } : { p: -p, lo: -hi, hi: -lo }; };
const isZone = l => UP.includes(l.tipo) || DN.includes(l.tipo);

async function tg(text) {
  if (!TG_TOKEN || !TG_CHAT) { live.tg = 'não configurado'; return false; }
  try {
    const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: TG_CHAT, text }) });
    live.tg = r.ok ? 'ok' : 'erro ' + r.status; return r.ok;
  } catch { live.tg = 'erro de rede'; return false; }
}

function alerta(l, tipo, p, x = {}) {
  const k = l.id + tipo, now = Date.now();
  if (lastSent[k] && now - lastSent[k] < db.config.cooldownMin * 60000) return; // anti-duplicados
  lastSent[k] = now;
  const [a, b] = zone(l), nivel = a === b ? fmt(a) : `${fmt(a)} – ${fmt(b)}`, avg = avgVol(), v = x.vol ?? live.c.v;
  let m = `BTCUSDT — ${tipo}\nPreço: ${fmt(p)}\n${NOMES[l.tipo]}: ${nivel}\n`;
  if (avg && v) m += `Volume 5m: ${v.toFixed(0)} BTC (${(v / avg).toFixed(1)}x a média — ${v >= avg * db.config.volMult ? 'acima da média' : 'sem destaque'})\n`;
  if (live.c.v) m += `Agressão compradora no candle: ${(live.c.buy / live.c.v * 100).toFixed(0)}%\n`;
  if (live.imb !== null) m += `Order book (20 níveis): ${live.imb > 0 ? 'predomínio de compra' : 'predomínio de venda'} (${(live.imb * 100).toFixed(0)}%)\n`;
  if (x.closed) m += 'Confirmação: candle de 5 minutos fechado além do nível, com volume.\n';
  if (l.obs) m += `Obs: ${l.obs}\n`;
  db.alerts.unshift({ t: now, tipo, nivel: `${NOMES[l.tipo]} ${nivel}`, preco: p, msg: m });
  db.alerts.length = Math.min(db.alerts.length, 100); save(); tg(m);
}

function onTick(p) {
  if (!db.config.ativo) return;
  for (const l of db.levels) {
    if (!l.ativo) continue;
    const s = st[l.id] ??= {};
    if (isZone(l)) {
      const t = tr(l, p), px = Math.abs(p) * db.config.proxPct / 100;
      if (!s.i) { s.i = 1; if (t.p > t.hi) s.broke = s.conf = 1; else if (t.p >= t.lo) s.touched = s.near = 1; continue; } // sem alertas retroativos
      if (s.broke) {
        if (!s.conf && t.p <= t.hi) { s.broke = 0; s.touched = 1; alerta(l, 'FALSO ROMPIMENTO', p); }
        else if (t.p < t.lo - px * 3) s.broke = s.conf = s.near = s.touched = 0;
      } else if (t.p > t.hi) { s.broke = s.touched = s.near = 1; alerta(l, 'ROMPIMENTO', p); }
      else if (t.p >= t.lo) { if (!s.touched) { s.touched = s.near = 1; alerta(l, 'REGIÃO ATINGIDA', p); } }
      else if (t.p >= t.lo - px) { if (!s.near) { s.near = 1; alerta(l, 'PREÇO SE APROXIMANDO', p); } }
      else if (t.p < t.lo - px * 3) s.near = s.touched = 0;
    } else {
      const hit = { alvo_alta: p >= l.preco, alvo_baixa: p <= l.preco, invalidacao_alta: p <= l.preco, invalidacao_baixa: p >= l.preco }[l.tipo];
      if (!s.i) { s.i = 1; s.hit = hit; continue; }
      if (hit && !s.hit) { s.hit = 1; alerta(l, l.tipo.startsWith('alvo') ? 'ALVO ATINGIDO' : 'INVALIDAÇÃO', p); }
      else if (!hit && Math.abs(p - l.preco) > l.preco * 0.005) s.hit = 0;
    }
  }
}

function onClose(close, vol) {
  const avg = avgVol();
  if (!db.config.ativo) return;
  for (const l of db.levels) {
    const s = st[l.id];
    if (!l.ativo || !s || !s.broke || s.conf || !isZone(l)) continue;
    const t = tr(l, close);
    if (t.p > t.hi && avg && vol >= avg * db.config.volMult) { s.conf = 1; alerta(l, 'ROMPIMENTO CONFIRMADO', close, { vol, closed: true }); }
    else if (t.p <= t.hi) { s.broke = 0; s.touched = 1; alerta(l, 'FALSO ROMPIMENTO', close, { vol }); }
  }
}

async function loadKlines() { // recupera histórico de volume após reinício/reconexão
  try {
    const r = await fetch('https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=5m&limit=21');
    const k = await r.json(); if (Array.isArray(k)) vols = k.slice(0, -1).map(x => +x[5]);
  } catch (e) { live.err = 'klines: ' + e.message; }
}

function connect() {
  sock = new WebSocket('wss://fstream.binance.com/stream?streams=btcusdt@aggTrade/btcusdt@kline_5m/btcusdt@depth20@500ms');
  sock.on('open', () => { live.ws = true; live.err = ''; backoff = 1000; loadKlines(); });
  sock.on('message', raw => {
    live.last = Date.now();
    const { data: d } = JSON.parse(raw);
    if (d.e === 'aggTrade') { live.price = +d.p; onTick(live.price); }
    else if (d.e === 'kline') {
      const k = d.k; live.c = { v: +k.v, buy: +k.V };
      if (k.x) { onClose(+k.c, +k.v); vols.push(+k.v); if (vols.length > 20) vols.shift(); }
    } else if (d.b && d.a) {
      const s = arr => arr.reduce((a, x) => a + +x[1], 0), b = s(d.b), a = s(d.a); live.imb = (b - a) / (b + a);
    }
  });
  sock.on('error', e => { live.err = e.message; });
  sock.on('close', () => { live.ws = false; setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 30000); });
}
setInterval(() => { if (live.ws && Date.now() - live.last > 30000) sock.terminate(); }, 10000); // watchdog

// ---- Identificação de níveis no texto (heurística; tudo é confirmado pelo usuário) ----
function num(s) {
  s = s.replace(/\s/g, '');
  if (/k$/i.test(s)) return parseFloat(s.slice(0, -1).replace(',', '.')) * 1000;
  const c = s.includes(','), d = s.includes('.');
  if (c && d) s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (c || d) { const sep = c ? ',' : '.', p = s.split(sep); s = p.length > 2 || p[1].length === 3 ? p.join('') : p.join('.'); }
  return parseFloat(s);
}
function parse(text) {
  const ref = live.price, out = [], rx = /\d{1,3}(?:[.,]\d{3})+(?:[.,]\d+)?|\d{4,6}(?:[.,]\d+)?|\d{2,3}(?:[.,]\d+)?\s*k\b/gi;
  const n = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  for (const line of text.split(/\n/)) {
    const nums = (line.match(rx) || []).map(num).filter(x => x > 1000 && (!ref || Math.abs(x - ref) / ref < 0.35));
    if (!nums.length) continue;
    const t = n(line), up = /alta|acima|topo|cima/.test(t), dn = /baixa|abaixo|fundo|perd/.test(t);
    const range = nums.length === 2 && /\d\s*(-|–|—|a|ate)\s*(us\$\s*)?\d/.test(t);
    const groups = range ? [[nums[0], nums[1]]] : nums.map(x => [x]);
    for (const g of groups) {
      let tipo = '', conf = 'ok';
      const rel = ref ? (g[0] > ref ? 'up' : 'dn') : null;
      if (/invalid/.test(t)) { tipo = /perd|abaixo/.test(t) ? 'invalidacao_alta' : /acima|rompe/.test(t) ? 'invalidacao_baixa' : (conf = 'confirmar', rel === 'dn' ? 'invalidacao_alta' : rel === 'up' ? 'invalidacao_baixa' : ''); }
      else if (/alvo|target|\btp\d?\b/.test(t)) { tipo = up && !dn ? 'alvo_alta' : dn && !up ? 'alvo_baixa' : (conf = 'confirmar', rel === 'up' ? 'alvo_alta' : rel === 'dn' ? 'alvo_baixa' : ''); }
      else if (/resist/.test(t)) tipo = 'resistencia';
      else if (/suporte/.test(t)) tipo = 'suporte';
      else if (/liquidez|stops?\b|\bliq\b/.test(t)) { tipo = up && !dn ? 'liquidez_acima' : dn && !up ? 'liquidez_abaixo' : (conf = 'confirmar', rel === 'up' ? 'liquidez_acima' : rel === 'dn' ? 'liquidez_abaixo' : ''); }
      else conf = 'confirmar';
      if (!tipo) conf = 'confirmar';
      out.push({ tipo, preco: Math.min(...g), preco2: g.length > 1 ? Math.max(...g) : null, obs: line.trim().slice(0, 160), confianca: conf });
    }
  }
  return out;
}

// ---- HTTP ----
const body = req => new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch { r({}); } }); });
const json = (res, o, c = 200) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
function clean(x, id) {
  const preco = +x.preco, p2 = +x.preco2;
  if (!TIPOS.includes(x.tipo) || !(preco > 0)) return null;
  return { id: id || Math.random().toString(36).slice(2, 9), tipo: x.tipo, preco, preco2: p2 > 0 ? p2 : null, obs: String(x.obs || '').slice(0, 300), ativo: x.ativo !== false };
}

http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/health') return res.end('ok');
  if (PASS) {
    const dec = Buffer.from((req.headers.authorization || '').split(' ')[1] || '', 'base64').toString();
    if (dec.slice(dec.indexOf(':') + 1) !== PASS) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="BTC Monitor"' }); return res.end(); }
  }
  if (req.method === 'GET' && (url === '/' || url === '/index.html')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(fs.readFileSync(path.join(__dirname, 'public/index.html'))); }
  if (!url.startsWith('/api/')) { res.writeHead(404); return res.end(); }
  const b = req.method === 'GET' ? {} : await body(req), id = url.split('/')[3];
  if (url === '/api/state') return json(res, { live: { ...live, avg: avgVol(), tgConfigurado: !!(TG_TOKEN && TG_CHAT), age: live.last ? Date.now() - live.last : null }, db });
  if (url === '/api/parse') return json(res, parse(String(b.text || '')));
  if (url === '/api/notas') { db.notas = String(b.notas || ''); save(); return json(res, { ok: 1 }); }
  if (url === '/api/levels' && req.method === 'POST') {
    const novos = (b.levels || []).map(x => clean(x)).filter(Boolean);
    if (b.substituir) { db.levels = []; st = {}; }
    db.levels.push(...novos); save(); return json(res, { adicionados: novos.length });
  }
  if (url.startsWith('/api/levels/') && req.method === 'PUT') {
    const i = db.levels.findIndex(l => l.id === id), n = clean({ ...db.levels[i], ...b }, id);
    if (i < 0 || !n) return json(res, { erro: 'inválido' }, 400);
    db.levels[i] = n; delete st[id]; save(); return json(res, n);
  }
  if (url.startsWith('/api/levels/') && req.method === 'DELETE') { db.levels = db.levels.filter(l => l.id !== id); delete st[id]; save(); return json(res, { ok: 1 }); }
  if (url === '/api/config') {
    const c = db.config; for (const k of ['proxPct', 'cooldownMin', 'volMult']) if (+b[k] > 0) c[k] = +b[k];
    save(); return json(res, c);
  }
  if (url === '/api/monitor') { db.config.ativo = !!b.ativo; if (b.ativo) st = {}; save(); return json(res, { ativo: db.config.ativo }); }
  if (url === '/api/test-telegram') return json(res, { ok: await tg('BTC Monitor: teste de conexão com o Telegram ✅') });
  json(res, { erro: 'não encontrado' }, 404);
}).listen(PORT, () => console.log('BTC Monitor na porta', PORT));

connect();
