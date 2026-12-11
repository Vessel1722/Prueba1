// api/smmturk-order.js — Vercel serverless (Prueba1 / vessel-games).
// TODO INTEGRACIÓN SMMTurk — NO LLAMAR TODAVÍA: falta SMMTURK_API_KEY en Vercel env
// y saldo en SMMTurk (hoy $1.08 USD, insuficiente). Este archivo NO lo llama ningún
// frontend todavía: el pedido de Redes se guarda hoy con vg_create_order_v17 y
// smmturk_status='pending' en p_delivery_data. Cuando Miguel ponga la llave:
//   1. Vercel → Settings → Environment Variables → SMMTURK_API_KEY = su llave (nunca en código/chat).
//   2. Recargar saldo en SMMTurk (con $100 hay 3% de bono).
//   3. Probar con un pedido chico (POST /api/smmturk-order con action=balance, luego un add de prueba).
//   4. Solo entonces conectar el frontend: tras vg_create_order_v17, llamar a este endpoint
//      con {orderId, smmturk_service_id, link, quantity} y guardar smmturk_order_id.
//
// API SMMTurk: POST https://smmturk.org/api/v2, JSON {key, action, ...}
//   action=services | add {service, link, quantity} | status {order} |
//   refill {order} | refill_status {refill} | cancel {orders} | balance
// Respuesta add: {order: 23501}. Respuesta balance: {balance, currency:'USD'}.
module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'POST only' });
  const key = process.env.SMMTURK_API_KEY;
  if (!key) {
    // TODO: sin llave no se envía nada. No inventar llave, no reintentar.
    return res.status(503).json({ ok: false, error: 'SMMTURK_API_KEY no configurada en Vercel', smmturk_status: 'pending' });
  }
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { return res.status(400).json({ ok: false, error: 'JSON inválido' }); } }
  body = body || {};
  const action = body.action || 'add';
  const payload = { key, action };
  if (action === 'add') {
    const service = Number(body.smmturk_service_id || body.service);
    const quantity = Number(body.quantity);
    if (!service || !quantity || quantity < 1) return res.status(400).json({ ok: false, error: 'Faltan service / quantity' });
    if (!body.link || String(body.link).trim().length < 3) return res.status(400).json({ ok: false, error: 'Falta link' });
    payload.service = service;
    payload.link = String(body.link).trim();
    payload.quantity = quantity;
  } else if (action === 'status' || action === 'refill') {
    if (!body.order) return res.status(400).json({ ok: false, error: 'Falta order' });
    payload.order = body.order;
  } else if (action === 'refill_status') {
    if (!body.refill) return res.status(400).json({ ok: false, error: 'Falta refill' });
    payload.refill = body.refill;
  } else if (action === 'cancel') {
    if (!body.orders) return res.status(400).json({ ok: false, error: 'Faltan orders' });
    payload.orders = body.orders;
  } else if (action !== 'balance' && action !== 'services') {
    return res.status(400).json({ ok: false, error: 'action no soportada: ' + action });
  }
  try {
    const r = await fetch('https://smmturk.org/api/v2', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ ok: false, error: 'SMMTurk HTTP ' + r.status, data });
    return res.status(200).json({ ok: true, smmturk_status: action === 'add' ? 'sent' : 'ok', data });
  } catch (e) {
    return res.status(502).json({ ok: false, error: 'No se pudo contactar a SMMTurk: ' + (e.message || e) });
  }
};
