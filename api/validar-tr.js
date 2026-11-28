/* POST /api/validar-tr
 *
 * Revalidación al momento de pagar: vuelve a leer el precio de México y
 * de Turquía de cada juego del pedido, con el tipo de cambio vivo, y
 * recalcula la venta con la regla v3 (ganancia 120% del costo entre $15
 * y $400; MX < $60 a ~80% del precio MX; topes 90% MX y precio de la
 * sección One/Series).
 *
 * La tienda lo llama antes de abrir el pago de un pedido Cuenta Nueva. Si
 * algo cambió (un juego ya no deja $15 o se acabó la oferta en Turquía),
 * responde ok:false y la tienda no deja pagar con los precios viejos.
 *
 * Seguridad (S-5/S-6/S-13/S-23, 2026-11-28):
 *  · Solo se validan filas con status 'active': un juego escondido no
 *    valida, aunque el cliente conozca su slug.
 *  · El mínimo de $200 MXN por cuenta lo aplica el servidor: si el total
 *    recalculado es menor, ok:false.
 *  · El cliente puede mandar su `total` (opcional): se compara con el
 *    total recalculado y, si difiere, ok:false.
 *  · El respaldo tr-catalogo.json solo se usa si la tabla no responde en
 *    absoluto. Si la tabla responde y un slug falta (o está escondido),
 *    ese juego es ok:false con motivo 'ya no está en el catálogo'.
 *  · Los errores del servidor devuelven un mensaje genérico, sin exponer
 *    el detalle interno (el detalle queda en console.error).
 * El total en liras se reporta solo como referencia del dueño y ya no
 * bloquea el pago.
 *
 * Si Microsoft no responde para un juego, ese juego se marca no válido:
 * no se vende a precio desactualizado. Falla cerrada, como el cron.
 */

const P = require('./_precios');
const T = require('./_precios-tr');

const MINIMO_MXN = 200;

function leerRespaldo() {
  try {
    const datos = require('./tr-catalogo.json');
    const mapa = {};
    for (const j of datos) mapa[j.slug] = j;
    return mapa;
  } catch (e) {
    return {};
  }
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  let cuerpo = req.body;
  if (typeof cuerpo === 'string') {
    try { cuerpo = JSON.parse(cuerpo); } catch (e) { cuerpo = {}; }
  }
  let slugs = (cuerpo && cuerpo.slugs) || [];
  if (!slugs.length && req.query.slugs) slugs = String(req.query.slugs).split(',').map((s) => s.trim()).filter(Boolean);
  slugs = [...new Set(slugs.map(String))].slice(0, 50);
  if (!slugs.length) {
    return res.status(400).json({ ok: false, error: 'Faltan los juegos del pedido (slugs).' });
  }
  /* Total opcional que manda el cliente: se compara con el total
     recalculado; si difiere (o no es un número), el pedido no valida. */
  let totalCliente = null;
  const totalBruto = (cuerpo && cuerpo.total != null) ? cuerpo.total : req.query.total;
  if (totalBruto != null && totalBruto !== '') {
    const n = Number(totalBruto);
    totalCliente = Number.isFinite(n) ? n : NaN;
  }

  try {
    const { tc } = await T.tipoCambioTRY();

    /* Filas actuales. La tabla manda: solo filas active. El respaldo
       (tr-catalogo.json, sin campo status) solo se usa si la tabla no
       responde en absoluto; si la tabla responde y un slug falta o está
       escondido, ese juego no valida (ver el bucle de abajo). */
    let tablaRespondio = false;
    let filasTabla = [];
    try {
      filasTabla = await T.leerTablaTR();
      tablaRespondio = true;
    } catch (e) { /* cae al respaldo */ }
    let filas = [];
    if (tablaRespondio) {
      filas = filasTabla.filter((f) => slugs.includes(f.slug) && f.status === 'active');
    } else {
      const respaldo = leerRespaldo();
      filas = slugs.map((s) => respaldo[s]).filter(Boolean);
    }
    if (!filas.length && !tablaRespondio) {
      return res.status(404).json({ ok: false, error: 'Ningún juego del pedido está en el catálogo Cuenta Nueva.' });
    }

    /* Precios vivos por ms_id; sin ficha, por nombre. Y el precio de la
       sección One/Series para el tope (nunca más caro que el código). */
    const conId = filas.filter((f) => f.ms_id);
    const sinId = filas.filter((f) => !f.ms_id);
    const [mxMapa, trMapa, kingMapa] = await Promise.all([
      P.preciosDeMicrosoft(conId.map((f) => f.ms_id)).catch(() => ({})),
      T.preciosDeMicrosoftTR(conId.map((f) => f.ms_id)).catch(() => ({})),
      T.mapaKinguin(conId.map((f) => f.ms_id)).catch(() => ({})),
    ]);
    const porTitulo = {};
    await P.enTanda(sinId, 4, async (f) => {
      const m = await T.buscarEnMicrosoftTR(f.title).catch(() => null);
      if (m) porTitulo[f.slug] = m;
    });

    const juegos = [];
    let tryTotal = 0;
    let totalMxn = 0;
    let todoOk = true;
    /* Se recorre lo pedido, no solo lo encontrado: un slug que la tabla
       no trae (o trae escondido) queda marcado, nunca se ignora. */
    for (const slug of slugs) {
      const f = filas.find((x) => x.slug === slug);
      if (!f) {
        juegos.push({ slug, ok: false, motivo: 'ya no está en el catálogo' });
        todoOk = false;
        continue;
      }
      let mx = null;
      let tr = null;
      if (f.ms_id) {
        const a = mxMapa[f.ms_id];
        const b = trMapa[f.ms_id];
        mx = a && (a.precio || a.ListPrice || Number(a) || null);
        tr = b && (b.precio || b.ListPrice || Number(b) || null);
      } else if (porTitulo[f.slug]) {
        mx = porTitulo[f.slug].mx;
        tr = porTitulo[f.slug].tr;
      }
      if (!(mx > 0) || !(tr > 0)) {
        juegos.push({ slug: f.slug, ok: false, motivo: 'sin precio actual en Microsoft' });
        todoOk = false;
        continue;
      }
      const v = T.precioVentaTR(mx, tr, tc, f.ms_id ? kingMapa[f.ms_id] : 0);
      if (!v.publica) {
        juegos.push({ slug: f.slug, ok: false, motivo: v.motivo || 'ya no deja ganancia', mx, tr });
        todoOk = false;
        continue;
      }
      tryTotal += Number(tr);
      totalMxn += v.venta;
      juegos.push({ slug: f.slug, ok: true, venta_mxn: v.venta, mx, tr });
    }

    /* El pago lo decide el mínimo de $200 MXN, aplicado aquí en el
       servidor; el total en liras es solo referencia del dueño. */
    const tryOk = tryTotal >= T.CFG_TR.MINIMO_TRY;
    const minimoOk = totalMxn >= MINIMO_MXN;
    const totalOk = totalCliente == null ||
      (Number.isFinite(totalCliente) && Math.abs(totalCliente - totalMxn) < 0.01);
    res.status(200).json({
      ok: todoOk && minimoOk && totalOk,
      tipo_cambio: tc,
      try_total: Math.round(tryTotal * 100) / 100,
      try_ok: tryOk,
      minimo_try: T.CFG_TR.MINIMO_TRY,
      minimo_mxn: MINIMO_MXN,
      minimo_ok: minimoOk,
      total_mxn: totalMxn,
      total_cliente: (totalCliente == null || Number.isNaN(totalCliente)) ? null : totalCliente,
      total_coincide: totalOk,
      juegos,
    });
  } catch (e) {
    console.error('validar-tr:', e);
    return res.status(502).json({ ok: false, error: 'No se pudo validar el pedido, intenta de nuevo' });
  }
};
