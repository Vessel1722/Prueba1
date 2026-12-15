/* GET /api/catalogo-retro-tr
 *
 * Catálogo Xbox Cuentas (cuenta nueva). Solo pesos a la vista; el precio
 * en liras NO viaja al cliente.
 *
 * V15 fluidez (15 dic): antes la función en vivo respondía
 * Cache-Control: public, max-age=0 sin s-maxage (X-Vercel-Cache: MISS y
 * Age: 0 en cada visita, medido 1.5-3.7 s) y bajaba Supabase en 10
 * páginas secuenciales tras esperar el tipo de cambio externo.
 * Ahora: caché de borde 15 min + stale-while-revalidate 1 día, páginas
 * Supabase en paralelo y tipo de cambio en paralelo con memoria 1 h.
 * Misma forma JSON de siempre. ?fresco=1 sigue sin caché (admin).
 */

const T = require('./_precios-tr');

const CAMPOS = 'slug,title,platform,ms_id,image,mx,venta_mxn,paquete';
const PAGINA = 1000;
const MAXIMO = 20000;

let tcMemoria = null; // {tc, t}

async function tipoCambio() {
  if (tcMemoria && Date.now() - tcMemoria.t < 3600000) return tcMemoria.tc;
  try {
    const r = await T.tipoCambioTRY();
    tcMemoria = { tc: r.tc, t: Date.now() };
    return r.tc;
  } catch (e) {
    return T.CFG_TR.TC_RESPALDO;
  }
}

async function paginaSupabase(raiz, clave, desde) {
  const url = `${raiz}/rest/v1/vg_xbox_tr?select=${CAMPOS}&status=eq.active&order=platform.asc&order=title.asc&offset=${desde}&limit=${PAGINA}`;
  const r = await fetch(url, { headers: { apikey: clave, Authorization: 'Bearer ' + clave } });
  if (!r.ok) throw new Error('Supabase ' + r.status);
  return r.json();
}

async function catalogoSupabase(raiz, clave) {
  const primera = await paginaSupabase(raiz, clave, 0);
  if (primera.length < PAGINA) return primera;
  // Resto en paralelo (antes: 9 rondas secuenciales).
  const offsets = [];
  for (let d = PAGINA; d < MAXIMO; d += PAGINA) offsets.push(d);
  const lotes = await Promise.all(offsets.map((d) => paginaSupabase(raiz, clave, d)));
  const todos = primera.slice();
  for (const lote of lotes) {
    todos.push.apply(todos, lote);
    if (lote.length < PAGINA) break;
  }
  return todos;
}

module.exports = async (req, res) => {
  const fresco = String((req.query && req.query.fresco) || '') === '1';
  const raiz = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const clave = String(process.env.SUPABASE_ANON_KEY || '').trim().replace(/^["']|["']$/g, '');

  let juegos = [];
  let fuente = 'respaldo';

  const tcP = tipoCambio();
  if (raiz && clave) {
    try {
      const todos = await catalogoSupabase(raiz, clave);
      if (todos.length) { juegos = todos; fuente = 'supabase'; }
    } catch (e) { /* cae al respaldo */ }
  }
  const tc = await tcP;

  if (!juegos.length) {
    try {
      const respaldo = require('./tr-catalogo.json');
      juegos = respaldo
        .filter((j) => j && j.venta_mxn > 0)
        .map((j) => ({
          slug: j.slug, title: j.title, platform: j.platform,
          ms_id: j.ms_id || null, image: j.image || null,
          mx: Number(j.mx),
          venta_mxn: Number(j.venta_mxn), paquete: !!j.paquete,
        }));
    } catch (e) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(502).json({ error: 'No hay catálogo Cuenta Nueva disponible.' });
    }
  }

  if (fresco) {
    res.setHeader('Cache-Control', 'no-store');
  } else {
    res.setHeader('Cache-Control',
      'public, max-age=0, s-maxage=900, stale-while-revalidate=86400');
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.status(200).json({
    juegos,
    total: juegos.length,
    tipo_cambio: tc,
    minimo_mxn: 200,
    fuente,
  });
};
