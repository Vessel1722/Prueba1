/* GET /api/catalogo-retro-tr
 *
 * Catálogo Xbox Cuentas (cuenta nueva). Solo pesos a la vista; el precio
 * en liras NO viaja al cliente.
 *
 * V17 fluidez (15 dic): tras v16, ?parte=primera pesa solo 6,329 bytes
 * gzip pero medimos 1.61 s y 1.10 s con X-Vercel-Cache MISS Age 0, y
 * 1.02 s MISS / 0.52 s HIT al re-medir. La caché de borde es por región
 * y no siempre pega; cuando no pega, la función regeneraba: 6 consultas
 * Supabase (5 plataformas + conteo) y, en frío, el tipo de cambio
 * externo (frankfurter/er-api) bloqueando la respuesta.
 *
 * Arreglo: caché EN MEMORIA del módulo (instancia caliente):
 *  - completo, primera parte y tipo de cambio, TTL 15 min;
 *  - vencido = se sirve el stale al instante y se refresca en fondo
 *    (una sola promesa en vuelo, sin estampida);
 *  - primera parte se deriva del completo cacheado si está; si solo se
 *    pidió primera en frío, se cachea y se calienta el completo en
 *    fondo para que la bajada completa del cliente también sea rápida;
 *  - tipo de cambio en frío no bloquea: carrera de 200 ms y respaldo,
 *    el valor real queda cacheado para la siguiente;
 *  - ?fresco=1 (admin) salta la caché y la actualiza.
 * Objetivo: primera parte caliente <300 ms típico (memoria + red).
 * Fría sigue costando lo de v16 una vez por instancia/región.
 * Header X-VG-Cache: memoria|stale|generado|fresco para medir en vivo.
 */

const T = require('./_precios-tr');

const CAMPOS = 'slug,title,platform,ms_id,image,mx,venta_mxn,paquete';
const PAGINA = 1000;
const MAXIMO = 20000;
const PLATAFORMAS = ['Xbox 360', 'Clásico', 'Xbox One', 'Xbox One / Series', 'Xbox Series'];
const POR_PLATAFORMA_PRIMERA = 12;
const TTL_MS = 15 * 60 * 1000;
const TTL_TC_MS = 60 * 60 * 1000;

/* Caché del módulo: vive mientras la instancia serverless siga caliente. */
const cache = {
  completo: null, // {juegos,total,fuente,t}
  primera: null, // {juegos,total,fuente,t}
  tc: null, // {tc,t}
};
const enVuelo = { completo: null, primera: null, tc: null };

function vigente(entrada, ttl) {
  return !!(entrada && Date.now() - entrada.t < (ttl || TTL_MS));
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

function derivarPrimera(completo) {
  const juegos = [];
  for (const plat of PLATAFORMAS) {
    juegos.push.apply(juegos,
      completo.juegos.filter((j) => j.platform === plat).slice(0, POR_PLATAFORMA_PRIMERA));
  }
  return { juegos, total: completo.total, fuente: completo.fuente, t: completo.t };
}

/* Genera el completo (Supabase o respaldo) y lo deja en caché,
   derivando también la primera parte. Una sola promesa en vuelo. */
function generarCompleto(raiz, clave) {
  if (enVuelo.completo) return enVuelo.completo;
  enVuelo.completo = (async () => {
    let entrada = null;
    if (raiz && clave) {
      try {
        const todos = await catalogoSupabase(raiz, clave);
        if (todos.length) {
          entrada = { juegos: todos, total: todos.length, fuente: 'supabase', t: Date.now() };
        }
      } catch (e) { /* cae al respaldo */ }
    }
    if (!entrada) {
      const todos = respaldoLocal();
      if (!todos.length) throw new Error('sin catálogo');
      entrada = { juegos: todos, total: todos.length, fuente: 'respaldo', t: Date.now() };
    }
    cache.completo = entrada;
    cache.primera = derivarPrimera(entrada);
    return entrada;
  })();
  enVuelo.completo.catch(() => {}).finally(() => { enVuelo.completo = null; });
  return enVuelo.completo;
}

function generarPrimera(raiz, clave) {
  if (enVuelo.primera) return enVuelo.primera;
  enVuelo.primera = (async () => {
    let entrada = null;
    if (raiz && clave) {
      try {
        const parte = await primeraParteSupabase(raiz, clave);
        if (parte.juegos.length) {
          entrada = { juegos: parte.juegos, total: parte.total, fuente: 'supabase', t: Date.now() };
        }
      } catch (e) { /* cae al respaldo */ }
    }
    if (!entrada) {
      const todos = respaldoLocal();
      if (!todos.length) throw new Error('sin catálogo');
      entrada = derivarPrimera(
        { juegos: todos, total: todos.length, fuente: 'respaldo', t: Date.now() });
    }
    cache.primera = entrada;
    /* Calienta el completo en fondo: el cliente lo pide enseguida. */
    generarCompleto(raiz, clave).catch(() => {});
    return entrada;
  })();
  enVuelo.primera.catch(() => {}).finally(() => { enVuelo.primera = null; });
  return enVuelo.primera;
}

/* Tipo de cambio: cacheado 1 h; en frío no bloquea más de 200 ms. */
async function tipoCambio() {
  if (vigente(cache.tc, TTL_TC_MS)) return cache.tc.tc;
  if (!enVuelo.tc) {
    enVuelo.tc = (async () => {
      try {
        const r = await T.tipoCambioTRY();
        cache.tc = { tc: r.tc, t: Date.now() };
        return r.tc;
      } catch (e) {
        return T.CFG_TR.TC_RESPALDO;
      }
    })();
    enVuelo.tc.catch(() => {}).finally(() => { enVuelo.tc = null; });
  }
  if (cache.tc) return cache.tc.tc; // stale mientras refresca
  return Promise.race([
    enVuelo.tc,
    new Promise((resolve) => setTimeout(() => resolve(T.CFG_TR.TC_RESPALDO), 200)),
  ]);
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

  const tcP = tipoCambio();
  let entrada = null;
  let estadoCache = 'generado';

  try {
    if (fresco) {
      entrada = primera
        ? await generarPrimera(raiz, clave)
        : await generarCompleto(raiz, clave);
      if (primera) entrada = cache.primera;
      estadoCache = 'fresco';
    } else if (primera) {
      if (vigente(cache.primera)) {
        entrada = cache.primera;
        estadoCache = 'memoria';
      } else if (vigente(cache.completo)) {
        entrada = derivarPrimera(cache.completo);
        cache.primera = entrada;
        estadoCache = 'memoria';
      } else if (cache.primera) {
        entrada = cache.primera; // stale al instante, refresca en fondo
        estadoCache = 'stale';
        generarPrimera(raiz, clave).catch(() => {});
      } else {
        entrada = await generarPrimera(raiz, clave);
      }
    } else if (vigente(cache.completo)) {
      entrada = cache.completo;
      estadoCache = 'memoria';
    } else if (cache.completo) {
      entrada = cache.completo;
      estadoCache = 'stale';
      generarCompleto(raiz, clave).catch(() => {});
    } else {
      entrada = await generarCompleto(raiz, clave);
    }
  } catch (e) {
    /* Último recurso: lo que haya en memoria, aunque esté vencido. */
    entrada = primera ? (cache.primera || (cache.completo && derivarPrimera(cache.completo)))
      : cache.completo;
    if (!entrada) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(502).json({ error: 'No hay catálogo Cuenta Nueva disponible.' });
    }
    estadoCache = 'stale';
  }

  const tc = await tcP;
  ponerCache(res, fresco);
  res.setHeader('X-VG-Cache', estadoCache);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.status(200).json({
    juegos: entrada.juegos,
    total: entrada.total,
    tipo_cambio: tc,
    minimo_mxn: 200,
    fuente: entrada.fuente,
    parcial: primera,
  });
};
