/* GET /api/gamepass-precios
 *
 * Precios vigentes de los dos códigos de Xbox Game Pass Ultimate que se
 * venden en la sección «Ofertas especiales de la semana»:
 *  - trial (Kinguin 111117): Trial 1 mes, SOLO para cuentas nuevas — $185
 *  - personal (Kinguin 157341): 1 mes NON-STACKABLE, para cuenta personal — $265
 *
 * Los precios viven en la tabla vg_gamepass_precios y los actualiza el
 * repaso diario (api/repaso-catalogo.js, con los costos que trae la PC de
 * Miguel desde Kinguin). La sección lee de aquí; si la tabla no contesta,
 * la sección usa los precios semilla ($185 / $265) y no se rompe.
 * Lectura pública: son precios de venta, igual que los del catálogo.
 */
const P = require('./_precios');

const SEMILLA = [
  { kinguin_id: 111117, tipo: 'trial', precio_venta: 185, estado: 'activo' },
  { kinguin_id: 157341, tipo: 'personal', precio_venta: 280, estado: 'activo' },
];

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const filas = await P.supa('vg_gamepass_precios?select=kinguin_id,tipo,precio_venta,estado,xbox_precio,updated_at&order=kinguin_id.asc');
    const productos = (Array.isArray(filas) && filas.length ? filas : SEMILLA).map((f) => ({
      kinguin_id: Number(f.kinguin_id),
      tipo: String(f.tipo),
      precio_venta: Number(f.precio_venta || 0),
      estado: String(f.estado || 'activo'),
      xbox_precio: f.xbox_precio != null ? Number(f.xbox_precio) : null,
      updated_at: f.updated_at || null,
    }));
    return res.json({ productos });
  } catch (e) {
    return res.json({ productos: SEMILLA, aviso: 'tabla no disponible, precios semilla' });
  }
};
