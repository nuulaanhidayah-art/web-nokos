// Router nokos: web kamu -> backend ini -> API Excellshop (apikey hanya ada di server).
const fs = require('fs');
const path = require('path');
const express = require('express');
const rateLimit = require('express-rate-limit');

const BASE = (process.env.OTP_BASE_URL || 'https://excellshop.my.id/api/v1').replace(/\/$/, '');
const MARKUP = Number(process.env.NOKOS_MARKUP_PERCENT || 0);
const STORE_FILE = path.join(__dirname, 'data', 'nokos-orders.json');

// ---------- penyimpanan order per user (ganti ke database-mu kalau perlu) ----------
let store = {};
try { store = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')); } catch { store = {}; }
const saveStore = () => fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2));

// ---------- helper ----------
const httpError = (status, reason, message) =>
  Object.assign(new Error(message), { status, reason });

const sellPrice = (p) => Math.ceil(p * (1 + MARKUP / 100));

async function upstream(method, urlPath, body) {
  const key = process.env.OTP_API_KEY;
  if (!key) throw httpError(500, 'config', 'OTP_API_KEY belum diisi di file .env');
  const res = await fetch(BASE + urlPath, {
    method,
    headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  let json;
  try { json = await res.json(); } catch { throw httpError(502, 'bad_gateway', 'Respons provider tidak valid'); }
  if (!json.success) throw httpError(res.status, json.reason, json.error);
  return json.data;
}

const FINAL_BAD = ['cancelled', 'expired', 'failed'];
const FINAL = ['finished', ...FINAL_BAD];

// bentuk data yang aman dikirim ke pelanggan (tanpa harga modal / saldo owner)
function publicOrder(o, rec) {
  return {
    id: o.id,
    status: o.status,
    service_name: o.service_name,
    country_id: o.country_id,
    phone_number: o.phone_number,
    otp: o.otp,
    otp_message: o.otp_message,
    price: rec ? rec.sell_price : sellPrice(o.price),
    refunded: o.refunded,
    expires_at: o.expires_at,
    created_at: o.created_at,
  };
}

/**
 * createNokosRouter({ getUser, charge, refund })
 *  - getUser(req)  -> id user yang login (string) atau null. WAJIB disambungkan ke login webmu.
 *  - charge(userId, amount)  -> (opsional) potong saldo user webmu; lempar error kalau saldo kurang.
 *  - refund(userId, amount)  -> (opsional) kembalikan saldo user kalau pesanan gagal/expired/cancel.
 */
function createNokosRouter({ getUser, charge, refund }) {
  const r = express.Router();
  r.use(express.json());

  r.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false }));

  // status layanan boleh publik
  r.get('/status', wrap(async () => upstream('GET', '/status')));

  // semua endpoint di bawah wajib login
  r.use((req, res, next) => {
    const uid = getUser(req);
    if (!uid) return res.status(401).json({ success: false, reason: 'unauthorized', error: 'Login dulu.' });
    req.uid = String(uid);
    next();
  });

  r.get('/countries', wrap(() => upstream('GET', '/countries')));

  r.get('/services', wrap((req) => {
    const qs = new URLSearchParams();
    for (const k of ['country_id', 'q', 'limit', 'page', 'offset']) if (req.query[k]) qs.set(k, req.query[k]);
    return upstream('GET', '/services?' + qs);
  }));

  r.get('/operators', wrap((req) => {
    const { country_id, service_code } = req.query;
    if (!country_id || !service_code) throw httpError(400, 'invalid_request', 'country_id dan service_code wajib');
    return upstream('GET', `/operators?${new URLSearchParams({ country_id, service_code })}`);
  }));

  r.get('/prices', wrap(async (req) => {
    const { country_id, service_code, operator_id } = req.query;
    if (!country_id || !service_code) throw httpError(400, 'invalid_request', 'country_id dan service_code wajib');
    const qs = new URLSearchParams({ country_id, service_code });
    if (operator_id) qs.set('operator_id', operator_id);
    const d = await upstream('GET', '/prices?' + qs);
    d.tiers = d.tiers.map((t) => ({ ...t, price: sellPrice(t.price) }));
    return d;
  }));

  // pesan nomor
  r.post('/orders', wrap(async (req) => {
    const { country_id, service_code, product_id, operator_id } = req.body || {};
    if (!country_id || !service_code) throw httpError(400, 'invalid_request', 'country_id dan service_code wajib');

    // harga diambil ulang dari server, jangan percaya harga dari browser
    const qs = new URLSearchParams({ country_id, service_code });
    if (operator_id) qs.set('operator_id', operator_id);
    const { tiers } = await upstream('GET', '/prices?' + qs);
    const tier = product_id
      ? tiers.find((t) => String(t.product_id) === String(product_id))
      : tiers.filter((t) => t.stock > 0).sort((a, b) => a.price - b.price)[0];
    if (!tier) throw httpError(404, 'not_found', 'Pilihan harga tidak ditemukan');
    if (tier.stock <= 0) throw httpError(409, 'out_of_stock', 'Stok habis');

    const sell = sellPrice(tier.price);
    if (charge) await charge(req.uid, sell);

    let data;
    try {
      data = await upstream('POST', '/orders', {
        country_id, service_code, product_id: tier.product_id,
        ...(operator_id ? { operator_id } : {}),
        quoted_price: tier.price,
      });
    } catch (e) {
      if (refund) await refund(req.uid, sell);
      throw e;
    }

    const o = data.orders[0];
    store[o.id] = { uid: req.uid, sell_price: sell, refunded: false };
    saveStore();
    return publicOrder(o, store[o.id]);
  }, 201));

  // riwayat milik user itu saja
  r.get('/orders', wrap(async (req) => {
    const ids = Object.keys(store).filter((id) => store[id].uid === req.uid).reverse().slice(0, 20);
    const list = await Promise.all(ids.map(async (id) => {
      const rec = store[id];
      if (rec.snap && FINAL.includes(rec.snap.status)) return rec.snap;
      try {
        const o = await upstream('GET', '/orders/' + id);
        await maybeRefund(o, rec);
        rec.snap = publicOrder(o, rec); saveStore();
        return rec.snap;
      } catch { return rec.snap || null; }
    }));
    return { orders: list.filter(Boolean) };
  }));

  // cek OTP (frontend polling tiap 4 detik)
  r.get('/orders/:id', wrap(async (req) => {
    const rec = owned(req);
    const o = await upstream('GET', '/orders/' + req.params.id);
    await maybeRefund(o, rec);
    return publicOrder(o, rec);
  }));

  r.post('/orders/:id/cancel', wrap(async (req) => {
    const rec = owned(req);
    const o = await upstream('POST', `/orders/${req.params.id}/cancel`);
    await maybeRefund(o, rec);
    return publicOrder(o, rec);
  }));

  r.post('/orders/:id/finish', wrap(async (req) => {
    const rec = owned(req);
    return publicOrder(await upstream('POST', `/orders/${req.params.id}/finish`), rec);
  }));

  r.post('/orders/:id/resend', wrap(async (req) => {
    const rec = owned(req);
    return publicOrder(await upstream('POST', `/orders/${req.params.id}/resend`), rec);
  }));

  function owned(req) {
    const rec = store[req.params.id];
    if (!rec || rec.uid !== req.uid) throw httpError(404, 'not_found', 'Pesanan tidak ditemukan');
    return rec;
  }

  async function maybeRefund(o, rec) {
    if (FINAL_BAD.includes(o.status) && !rec.refunded) {
      rec.refunded = true; // tandai dulu supaya tidak dobel refund
      saveStore();
      if (refund) await refund(rec.uid, rec.sell_price);
    }
  }

  // error handler
  r.use((err, req, res, next) => {
    const status = err.status || 500;
    if (status >= 500) console.error('[nokos]', err);
    res.status(status).json({ success: false, reason: err.reason || 'server_error', error: err.message });
  });

  return r;
}

function wrap(fn, okStatus = 200) {
  return async (req, res, next) => {
    try { res.status(okStatus).json({ success: true, data: await fn(req) }); }
    catch (e) { next(e); }
  };
}

module.exports = { createNokosRouter };
