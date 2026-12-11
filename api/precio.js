/* GET /api/precio?slug=…   ó   /api/precio?titulo=…
 *
 * Le pregunta a Kinguin cuánto cuesta ese juego AHORA MISMO y contesta con lo
 * que te costaría, lo que ganarías al precio que tienes puesto, y el enlace
 * para comprarlo. Es lo que el navegador no puede hacer solo: Kinguin no
 * acepta llamadas desde una página web (CORS), pero sí desde un servidor.
 *
 * Si Kinguin no responde (bloquea las IPs de Vercel con HTTP 403), no se
 * falla toda la consulta: se contesta igual con el precio de Xbox de hoy,
 * que no depende de Kinguin, y el costo de hoy queda en null.
 *
 * Solo contesta al administrador.
 */
const P = require('./_precios');
/* Precios semilla de Game Pass (fusión 2026-12-11): si la tabla no
   contesta, la sección usa éstos y no se rompe. */
const SEMILLA = [
  { kinguin_id: 111117, tipo: 'trial', precio_venta: 185, estado: 'activo' },
  { kinguin_id: 157341, tipo: 'personal', precio_venta: 280, estado: 'activo' },
];

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
    return res.status(500).json({ error: 'Faltan las variables de entorno de Supabase en Vercel.' });
  }
  /* Game Pass (fusión 2026-12-11, límite de 12 funciones de Vercel):
     /api/precio?gamepass=1 es PÚBLICO y devuelve { productos } con los dos
     códigos (trial 111117 y personal 157341) desde vg_gamepass_precios.
     El rewrite de vercel.json mantiene viva la dirección vieja
     /api/gamepass-precios. Esta rama corre ANTES del control de admin. */
  if (String(req.query.gamepass || '') === '1') {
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
  }
  const quien = await P.esAdmin(req);
  if (!quien.ok) {
    return res.status(403).json({ error: 'Solo el administrador. ' + quien.motivo });
  }

  const slug = String(req.query.slug || '').trim();
  const titulo = String(req.query.titulo || '').trim();
  if (!slug && !titulo) return res.status(400).json({ error: 'Dime slug o titulo.' });

  try {
    // Lo que hay guardado, para comparar contra lo de ahora.
    let fila = null;
    if (slug) {
      const r = await P.supa('vg_xbox_games?select=slug,title,edicion,price,precio_lista,ms_id,status&slug=eq.' + encodeURIComponent(slug));
      fila = (r && r[0]) || null;
    }

    const frase = titulo || (fila && fila.title) || slug.replace(/-/g, ' ');
    const tipoCambio = await P.tipoDeCambio();

    /* Kinguin bloquea las IPs de Vercel (HTTP 403): si no responde, se sigue
       con el precio de Xbox, que no depende de Kinguin. El costo de hoy
       queda en null y el botón lo muestra así. */
    let oferta = null, kinguinError = null;
    try {
      const crudos = await P.buscarUno(frase);
      const mapa = P.agrupar(crudos, tipoCambio);

      // Se busca por slug exacto; si no, el más parecido por nombre.
      oferta = slug ? mapa.get(slug) : null;
      if (!oferta) {
        const objetivo = (frase || '').toLowerCase();
        let mejor = null, puntos = 0;
        for (const o of mapa.values()) {
          const a = new Set(o.titulo.toLowerCase().split(/\s+/));
          const b = new Set(objetivo.split(/\s+/));
          let comunes = 0;
          for (const w of a) if (b.has(w)) comunes++;
          const p = comunes / Math.max(a.size, b.size);
          if (p > puntos) { puntos = p; mejor = o; }
        }
        if (puntos >= 0.5) oferta = mejor;
      }
    } catch (e) { kinguinError = String(e.message).slice(0, 120); }

    if (!oferta && !kinguinError) {
      return res.json({
        encontrado: false,
        buscado: frase,
        aviso: 'Kinguin ya no lo tiene con ese nombre. Búscalo a mano antes de venderlo.',
        enlaceBusqueda: 'https://www.kinguin.net/listing?phrase=' + encodeURIComponent(frase) + '&platforms=10,20&hideUnavailable=1&active=1',
      });
    }
    if (!oferta && !fila) {
      return res.status(502).json({ error: 'No se pudo consultar Kinguin: ' + kinguinError });
    }

    const costo = oferta ? Math.round(oferta.costoBase * (1 + P.CFG.cuota)) : null;

    /* El precio de Xbox se pregunta ahora, no se lee el guardado: sus rebajas
       duran días y es justo contra ese número contra el que compites. */
    let listaMXN = fila ? Number(fila.precio_lista || 0) : 0;
    let fichaNueva = null;
    let msId = (fila && fila.ms_id) || '';

    /* Sin ms_id el panel se quedaba en blanco: 390 juegos de la tienda no
       tenían ficha de Microsoft guardada y no había manera de saber si su
       precio estaba por debajo del oficial. Ahora se busca en el momento por
       el nombre. Lo que se encuentra se guarda, así que cada juego se busca
       una sola vez y a partir de ahí el repaso diario ya lo compara solo. */
    if (!msId) {
      try {
        const encontrada = await P.buscarEnMicrosoft((oferta && oferta.titulo) || (fila && fila.title), (fila && fila.edicion) || (oferta && oferta.edicion));
        if (encontrada) { msId = encontrada.id; fichaNueva = encontrada.titulo; }
      } catch (e) { /* sin ficha, se usa el precio guardado */ }
    }

    if (msId) {
      const vivos = await P.preciosDeMicrosoft([msId]);
      if (vivos[msId]) listaMXN = vivos[msId];
    }

    /* Se guarda lo aprendido: el número de ficha nuevo y el precio de hoy.
       No se toca ni el precio de venta ni la portada: el precio lo decides tú
       o el repaso diario, y las portadas emparejadas por nombre fueron las
       que cruzaron 328 carátulas entre juegos de la misma saga. */
    if (fila && (fichaNueva || (listaMXN && listaMXN !== Number(fila.precio_lista || 0)))) {
      const guardar = {};
      if (fichaNueva) guardar.ms_id = msId;
      if (listaMXN) guardar.precio_lista = listaMXN;
      try {
        await P.supa('vg_xbox_games?slug=eq.' + encodeURIComponent(fila.slug), {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify(guardar),
        });
      } catch (e) { /* si no se puede guardar, el informe sale igual */ }
    }

    const sugerido = oferta ? P.precioDeVenta(costo, oferta.ofertas, listaMXN, slug) : { venta: null, motivo: null };
    const tuPrecio = fila ? Number(fila.price || 0) : 0;
    const ganas = (tuPrecio && costo) ? tuPrecio - costo : null;
    const margen = (tuPrecio && costo) ? Math.round((tuPrecio - costo) / costo * 100) : null;
    const masCaroQueXbox = !!(tuPrecio && listaMXN && tuPrecio >= listaMXN);

    res.json({
      encontrado: true,
      titulo: (oferta && oferta.titulo) || (fila && fila.title) || frase,
      edicion: (oferta && oferta.edicion) || (fila && fila.edicion) || null,
      region: (oferta && oferta.region) || null,
      ofertas: (oferta && oferta.ofertas) || 0,
      tipoCambio: Number(tipoCambio.toFixed(4)),
      costoAhora: costo,
      tuPrecio: tuPrecio || null,
      ganas,
      margen,
      precioSugerido: sugerido.venta,
      motivoSinPrecio: sugerido.motivo || null,
      precioXbox: listaMXN || null,
      fichaDeXboxEncontrada: fichaNueva,
      masCaroQueXbox,
      aviso: kinguinError ? 'Kinguin no respondió (' + kinguinError + '): el costo de hoy no se pudo consultar; el precio de Xbox sí es el de hoy.' : null,
      // Las dos señales que importan: ¿te deja dinero? ¿le ganas a Xbox?
      alerta: masCaroQueXbox
        ? 'MÁS CARO que en la tienda de Xbox ($' + listaMXN.toLocaleString('es-MX') + ')'
        : (ganas !== null && ganas < P.CFG.gananciaMinima)
          ? (ganas <= 0 ? 'PIERDES dinero a tu precio actual' : 'Ganas menos de $' + P.CFG.gananciaMinima)
          : null,
      enlace: (oferta && oferta.url) || null,
      enlaceBusqueda: 'https://www.kinguin.net/listing?phrase=' + encodeURIComponent((oferta && oferta.titulo) || frase) + '&platforms=10,20&hideUnavailable=1&active=1',
    });
  } catch (e) {
    res.status(502).json({ error: 'No se pudo consultar: ' + String(e.message).slice(0, 160) });
  }
};
