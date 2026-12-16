/* GET /api/catalogo-retro-tr
 *
 * Catálogo Xbox Cuentas (cuenta nueva). Solo pesos a la vista; el precio
 * en liras NO viaja al cliente.
 *
 * V16 fluidez (15 dic): diagnóstico medido tras v15 — la caché de borde
 * SÍ funciona, pero es POR REGIÓN: peticiones seguidas cayeron en
 * iad1/cle1/pdx1/sfo1; al repetir región: X-Vercel-Cache: HIT con Age
 * subiendo (2, 4...). El "public, max-age=0" visible es normal: Vercel
 * quita s-maxage/stale-while-revalidate antes de entregar al navegador.
 * El cuello real es el tamaño: 3,085,751 bytes / ~984 KB gzip que el
 * teléfono baja y parsea antes de pintar la primera tarjeta (aun en
 * HIT medimos 1.45-1.75 s solo de descarga).
 *
 * Arreglo: ?parte=primera devuelve solo los primeros 12 juegos de cada
 * plataforma (~19 KB, ~7 KB gzip) para pintar la sección al instante;
 * el cliente baja el catálogo completo en fondo y actualiza. Headers
 * de caché explícitos también en Vercel-CDN-Cache-Control.
 * ?fresco=1 sigue sin caché (admin). Misma forma JSON de siempre.
 */

const T = require('./_precios-tr');

const CAMPOS = 'slug,title,platform,ms_id,image,mx,venta_mxn,paquete';
const PAGINA = 1000;
const MAXIMO = 20000;
const PLATAFORMAS = ['Xbox 360', 'Clásico', 'Xbox One', 'Xbox One / Series', 'Xbox Series'];
const POR_PLATAFORMA_PRIMERA = 12;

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

function cabeceras(clave) {
  return { apikey: clave, Authorization: 'Bearer ' + clave };
}

async function paginaSupabase(raiz, clave, desde) {
  const url = `${raiz}/rest/v1/vg_xbox_tr?select=${CAMPOS}&status=eq.active&order=platform.asc&order=title.asc&offset=${desde}&limit=${PAGINA}`;
  const r = await fetch(url, { headers: cabeceras(clave) });
  if (!r.ok) throw new Error('Supabase ' + r.status);
  return r.json();
}

async function catalogoSupabase(raiz, clave) {
  const primera = await paginaSupabase(raiz, clave, 0);
  if (primera.length < PAGINA) return primera;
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

/* Primera parte: 12 por plataforma + total real, en paralelo.
   El conteo usa HEAD con Prefer: count=exact (Content-Range: 0-0/9630). */
async function primeraParteSupabase(raiz, clave) {
  const pedidos = PLATAFORMAS.map(async (plat) => {
    const url = `${raiz}/rest/v1/vg_xbox_tr?select=${CAMPOS}&status=eq.active`
      + `&platform=eq.${encodeURIComponent(plat)}&order=title.asc&limit=${POR_PLATAFORMA_PRIMERA}`;
    const r = await fetch(url, { headers: cabeceras(clave) });
    if (!r.ok) throw new Error('Supabase ' + r.status);
    return r.json();
  });
  const conteo = (async () => {
    const url = `${raiz}/rest/v1/vg_xbox_tr?select=slug&status=eq.active&limit=1`;
    const r = await fetch(url, {
      headers: Object.assign({ Prefer: 'count=exact' }, cabeceras(clave)),
    });
    if (!r.ok) return 0;
    const rango = r.headers.get('content-range') || '';
    const total = Number(String(rango).split('/')[1]);
    return Number.isFinite(total) ? total : 0;
  })();
  const [lotes, total] = await Promise.all([Promise.all(pedidos), conteo]);
  const juegos = [];
  for (const lote of lotes) juegos.push.apply(juegos, lote);
  return { juegos, total: total || juegos.length };
}

function respaldoLocal() {
  const respaldo = require('./tr-catalogo.json');
  return respaldo
    .filter((j) => j && j.venta_mxn > 0)
    .map((j) => ({
      slug: j.slug, title: j.title, platform: j.platform,
      ms_id: j.ms_id || null, image: j.image || null,
      mx: Number(j.mx),
      venta_mxn: Number(j.venta_mxn), paquete: !!j.paquete,
    }));
}

function ponerCache(res, fresco) {
  if (fresco) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
    return;
  }
  const valor = 'public, max-age=0, s-maxage=900, stale-while-revalidate=86400';
  res.setHeader('Cache-Control', valor);
  res.setHeader('CDN-Cache-Control', valor);
  res.setHeader('Vercel-CDN-Cache-Control', valor);
}

module.exports = async (req, res) => {
  const q = req.query || {};
  const fresco = String(q.fresco || '') === '1';
  const primera = String(q.parte || '') === 'primera';
  const raiz = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const clave = String(process.env.SUPABASE_ANON_KEY || '').trim().replace(/^["']|["']$/g, '');

  let juegos = [];
  let total = 0;
  let fuente = 'respaldo';

  const tcP = tipoCambio();
  if (raiz && clave) {
    try {
      if (primera) {
        const parte = await primeraParteSupabase(raiz, clave);
        if (parte.juegos.length) {
          juegos = parte.juegos;
          total = parte.total;
          fuente = 'supabase';
        }
      } else {
        const todos = await catalogoSupabase(raiz, clave);
        if (todos.length) { juegos = todos; total = todos.length; fuente = 'supabase'; }
      }
    } catch (e) { /* cae al respaldo */ }
  }
  const tc = await tcP;

  if (!juegos.length) {
    try {
      const todos = respaldoLocal();
      total = todos.length;
      if (primera) {
        juegos = [];
        for (const plat of PLATAFORMAS) {
          juegos.push.apply(juegos,
            todos.filter((j) => j.platform === plat).slice(0, POR_PLATAFORMA_PRIMERA));
        }
      } else {
        juegos = todos;
      }
    } catch (e) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(502).json({ error: 'No hay catálogo Cuenta Nueva disponible.' });
    }
  }

  ponerCache(res, fresco);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.status(200).json({
    juegos,
    total,
    tipo_cambio: tc,
    minimo_mxn: 200,
    fuente,
    parcial: primera,
  });
};
