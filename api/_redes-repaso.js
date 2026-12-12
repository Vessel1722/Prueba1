/* api/_redes-repaso.js — repaso diario de Redes SMMTurk.
 * Archivo con guion bajo: Vercel NO lo cuenta como funcion (limite 12).
 * Se llama desde api/repaso-catalogo.js con ?redes=1 (cron o admin),
 * ?redes=1&ensayo=1 para no escribir nada.
 */
const USD_MXN = 20;
const ID_CONOCIDO_MAX = 15025;
function r5up(x) { return Math.max(5, Math.ceil(x / 5) * 5); }
async function bajarServicios() {
  const key = process.env.SMMTURK_API_KEY || '';
  if (!key) throw new Error('Falta SMMTURK_API_KEY en Vercel.');
  const r = await fetch('https://smmturk.org/api/v2', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, action: 'services' }) });
  const data = await r.json().catch(() => null);
  if (!r.ok || !Array.isArray(data) || data.length < 1000) throw new Error('SMMTurk no devolvio el catalogo completo (' + r.status + '). No se toca nada.');
  return data;
}
function calcularCambios(productos, catalogo) {
  const porId = new Map(catalogo.map((s) => [Number(s.service), s]));
  const cambios = [];
  const reporte = { revisados: 0, subidos: [], escondidos: [], nuevos: [] };
  for (const s of catalogo) { if (Number(s.service) > ID_CONOCIDO_MAX) reporte.nuevos.push(Number(s.service)); }
  for (const p of productos) {
    const m = /SMMTURK:\s*service\s+(\d+)/.exec(p.description || '');
    if (!m) continue;
    reporte.revisados++;
    const svc = porId.get(Number(m[1]));
    const opts = Array.isArray(p.options) ? p.options : [];
    if (!svc || (opts.length && Number(svc.min) > Number(opts[0].qty || 0))) {
      if (p.active !== false) {
        cambios.push({ legacy_id: p.legacy_id, title: p.title, patch: { active: false } });
        reporte.escondidos.push({ title: p.title, service: Number(m[1]), motivo: !svc ? 'ya no existe en SMMTurk' : 'minimo ' + svc.min + ' supera el paquete chico' });
      }
      continue;
    }
    const rate = Number(svc.rate);
    let tocado = false;
    const nuevas = opts.map((o) => {
      const qty = Number(o.qty || 0);
      const enVivo = /min en vivo/.test(o.name || '');
      const costo = (enVivo ? qty / 60 : qty / 1000) * rate * USD_MXN;
      const piso = r5up(costo + Math.max(10, costo * 0.20));
      if (Number(o.price) >= piso) return o;
      tocado = true;
      const price = piso;
      const old = Math.max(Number(o.old_price || 0), price);
      reporte.subidos.push({ title: p.title, qty, de: Number(o.price), a: price, costo: Math.round(costo) });
      return Object.assign({}, o, { price, old_price: old, discount_pct: old > price ? Math.round((1 - price / old) * 100) : 0 });
    });
    if (tocado) cambios.push({ legacy_id: p.legacy_id, title: p.title, patch: { options: nuevas, price_label: '$' + nuevas[0].price + ' MXN', active: true } });
  }
  return { cambios, reporte };
}
async function repasarRedes(P, ensayo) {
  const catalogo = await bajarServicios();
  const productos = await P.supa('products?select=legacy_id,title,description,options,price_label,active&legacy_id=gte.9501001&legacy_id=lte.9501052&order=legacy_id.asc');
  const { cambios, reporte } = calcularCambios(productos || [], catalogo);
  if (!ensayo) {
    for (const c of cambios) {
      await P.supa('products?legacy_id=eq.' + encodeURIComponent(c.legacy_id), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(c.patch) });
    }
  }
  return Object.assign({ ensayo: !!ensayo, totalSMMTurk: catalogo.length, cambiosAplicados: ensayo ? 0 : cambios.length }, reporte);
}
module.exports = { repasarRedes, calcularCambios };
