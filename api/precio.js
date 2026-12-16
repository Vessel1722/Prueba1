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
  /* Game Pass (fusión 2026-12-11, límite de 12 funciones de Vercel;
     editor 2026-12-15 fusionado AQUÍ, sin función nueva):
     GET /api/precio?gamepass=1 es PÚBLICO y devuelve { productos } con los
     dos códigos (trial 111117 y personal 157341) desde vg_gamepass_precios;
     con sesión admin verificada también costo_mxn/margen para el editor.
     POST /api/precio?gamepass=1 (solo admin) guarda el precio manual de
     Miguel y recalcula margen = precio - costo_mxn, para que el repaso
     (venta = costo + margen) conserve su ganancia. Tope 90% Xbox a $5.
     El rewrite de vercel.json mantiene viva /api/gamepass-precios (GET).
     Esta rama corre ANTES del control de admin general. */
  if (String(req.query.gamepass || '') === '1') {
    const TIPOS = { trial: 111117, personal: 157341 };
    const filasGP = async () => {
      const f = await P.supa('vg_gamepass_precios?select=kinguin_id,tipo,precio_venta,costo_mxn,margen,estado,xbox_precio,updated_at&order=kinguin_id.asc');
      return Array.isArray(f) && f.length ? f : SEMILLA;
    };
    const publicas = (filas, conCosto) => filas.map((f) => {
      const prod = {
        kinguin_id: Number(f.kinguin_id),
        tipo: String(f.tipo),
        precio_venta: Number(f.precio_venta || 0),
        estado: String(f.estado || 'activo'),
        xbox_precio: f.xbox_precio != null ? Number(f.xbox_precio) : null,
        updated_at: f.updated_at || null,
      };
      if (conCosto) {
        prod.costo_mxn = f.costo_mxn != null ? Number(f.costo_mxn) : null;
        prod.margen = f.margen != null ? Number(f.margen) : null;
      }
      return prod;
    });
    if (req.method === 'POST') {
      try {
        const admin = await P.esAdmin(req);
        if (!admin.ok) return res.status(403).json({ error: admin.motivo || 'Solo el administrador puede editar Game Pass.' });
        const cambios = req.body && Array.isArray(req.body.cambios) ? req.body.cambios : [];
        if (!cambios.length) return res.status(400).json({ error: 'No llegaron cambios.' });
        const porTipo = new Map((await filasGP()).map((f) => [String(f.tipo), f]));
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
          if (costo != null) cuerpo.margen = precio - costo;
          await P.supa('vg_gamepass_precios?kinguin_id=eq.' + TIPOS[tipo], {
            method: 'PATCH',
            headers: { Prefer: 'return=representation' },
            body: JSON.stringify(cuerpo),
          });
        }
        return res.json({ productos: publicas(await filasGP(), true) });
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
      return res.json({ productos: publicas(await filasGP(), conCosto) });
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
