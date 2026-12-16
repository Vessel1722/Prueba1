/* /api/gamepass-precios
 *
 * GET: precios vigentes de los dos códigos de Xbox Game Pass Ultimate
 *  - trial (Kinguin 111117): Trial 1 mes, SOLO cuentas nuevas
 *  - personal (Kinguin 157341): 1 mes NON-STACKABLE, cuenta personal
 * Lectura pública (precios de venta). Con sesión de admin verificada
 * (Authorization: Bearer <token>) también devuelve costo_mxn y margen
 * para el editor del panel; sin admin nunca salen.
 *
 * POST (solo admin, P.esAdmin): guarda precio manual de Miguel.
 * Body: { cambios: [{ tipo:'trial'|'personal', precio_venta, estado }] }
 * Al guardar se recalcula margen = precio - costo_mxn guardado, para
 * que el repaso (venta = costo + margen) conserve la ganancia que
 * Miguel fijó y no pise su precio sin avisar. Tope: 90% del precio
 * Xbox guardado, redondeado a $5 (regla de Miguel, nunca arriba).
 */
const P = require('./_precios');

const SEMILLA = [
  { kinguin_id: 111117, tipo: 'trial', precio_venta: 185, estado: 'activo' },
  { kinguin_id: 157341, tipo: 'personal', precio_venta: 280, estado: 'activo' },
];
const TIPOS = { trial: 111117, personal: 157341 };

async function filas() {
  const f = await P.supa('vg_gamepass_precios?select=kinguin_id,tipo,precio_venta,costo_mxn,margen,estado,xbox_precio,updated_at&order=kinguin_id.asc');
  return Array.isArray(f) && f.length ? f : SEMILLA;
}

function publicas(filasGP, conCosto) {
  return filasGP.map((f) => {
    const p = {
      kinguin_id: Number(f.kinguin_id),
      tipo: String(f.tipo),
      precio_venta: Number(f.precio_venta || 0),
      estado: String(f.estado || 'activo'),
      xbox_precio: f.xbox_precio != null ? Number(f.xbox_precio) : null,
      updated_at: f.updated_at || null,
    };
    if (conCosto) {
      p.costo_mxn = f.costo_mxn != null ? Number(f.costo_mxn) : null;
      p.margen = f.margen != null ? Number(f.margen) : null;
    }
    return p;
  });
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'POST') {
    try {
      const admin = await P.esAdmin(req);
      if (!admin.ok) return res.status(403).json({ error: admin.motivo || 'Solo el administrador puede editar Game Pass.' });
      const cambios = req.body && Array.isArray(req.body.cambios) ? req.body.cambios : [];
      if (!cambios.length) return res.status(400).json({ error: 'No llegaron cambios.' });
      const actuales = await filas();
      const porTipo = new Map(actuales.map((f) => [String(f.tipo), f]));
      for (const c of cambios) {
        const tipo = String(c.tipo || '');
        if (!TIPOS[tipo]) return res.status(400).json({ error: 'Tipo no válido: ' + tipo });
        const precio = Math.round(Number(c.precio_venta));
        const estado = String(c.estado || 'activo');
        if (!Number.isFinite(precio) || precio < 1) return res.status(400).json({ error: 'Precio no válido para ' + tipo + '.' });
        if (estado !== 'activo' && estado !== 'oculto') return res.status(400).json({ error: 'Estado no válido para ' + tipo + '.' });
        const fila = porTipo.get(tipo) || {};
        const xbox = Number(fila.xbox_precio || 339);
        const tope = Math.floor((xbox * 0.9) / 5) * 5;
        if (precio > tope) return res.status(400).json({ error: 'El precio de ' + tipo + ' no puede pasar el tope de $' + tope + ' MXN (90% de Xbox $' + xbox + ').' });
        const costo = fila.costo_mxn != null ? Number(fila.costo_mxn) : null;
        const cuerpo = { precio_venta: precio, estado, updated_at: new Date().toISOString() };
        /* Ganancia que Miguel fijó con este precio: el repaso recalcula
           venta = costo + margen, así su precio se conserva. */
        if (costo != null) cuerpo.margen = precio - costo;
        await P.supa('vg_gamepass_precios?kinguin_id=eq.' + TIPOS[tipo], {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify(cuerpo),
        });
      }
      return res.json({ productos: publicas(await filas(), true) });
    } catch (e) {
      return res.status(500).json({ error: 'No se pudo guardar: ' + String(e.message || e).slice(0, 160) });
    }
  }
  try {
    let conCosto = false;
    if (req.headers.authorization) {
      const admin = await P.esAdmin(req);
      conCosto = !!admin.ok;
    }
    return res.json({ productos: publicas(await filas(), conCosto) });
  } catch (e) {
    return res.json({ productos: SEMILLA, aviso: 'tabla no disponible, precios semilla' });
  }
};
