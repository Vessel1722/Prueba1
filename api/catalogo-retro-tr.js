/* GET /api/catalogo-retro-tr
 *   (sin parámetros) completo · ?parte=primera · ?fresco=1   [modos de siempre]
 *   ?parte=bloques&por_bloque=6                              [v24/v27 ligera]
 *   ?parte=pagina&pagina=1&por_pagina=24&busqueda=halo
 *     &plataforma=Xbox%20Series|retro&orden=default|priceAsc|priceDesc|name
 *     &precio_max=300                                        [v24 ligera]
 *
 * V24 (15 dic): la API paginada de la página ligera v23 se fusionó AQUÍ,
 * dentro de esta misma función, para no crear una función nueva y no
 * pasar el límite de 12 funciones de Vercel Hobby. Los modos viejos
 * (completo, parte=primera, fresco, memoria/X-VG-Cache) quedan intactos;
 * los modos nuevos leen en vivo la misma tabla automática vg_xbox_tr
 * (status=active) que edita el panel / actualiza el proceso de precios,
 * con la misma caché acotada (CDN s-maxage=900 + memoria TTL 15 min).
 * El cliente ligero nunca baja los ~9,630 juegos: bloques = 6 PC / 4
 * móvil por plataforma, página = 12 por vez. Solo precio final MXN.
 *
 * V27 fluidez: bloques hace las 5 plataformas + precio mínimo en UNA
 * tanda paralela (antes el mínimo era una 6ª consulta secuencial), la
 * caché de bloques es canónica (una sola entrada sirve por_bloque 4..12,
 * PC y móvil comparten memoria), si el catálogo completo ya está en
 * memoria los modos ligeros se derivan de ahí sin tocar Supabase, se
 * piden menos campos y el navegador cachea 30 s (CDN sigue 900 s).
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

function ponerCache(res, fresco, ligera) {
  if (fresco) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
    return;
  }
  /* V27: modos ligeros con 30 s de caché en el navegador (volver a la
     sección no revalida contra Vercel); la actualización automática se
     refleja en ≤30 s + revalidación en fondo. CDN igual que siempre. */
  const valor = ligera
    ? 'public, max-age=30, s-maxage=900, stale-while-revalidate=86400'
    : 'public, max-age=0, s-maxage=900, stale-while-revalidate=86400';
  res.setHeader('Cache-Control', valor);
  res.setHeader('CDN-Cache-Control', valor);
  res.setHeader('Vercel-CDN-Cache-Control', valor);
}


/* ===== V24 ligera: modos parte=bloques / parte=pagina =====
   Orden de bloques igual a la sección actual (Series antes de One/Series);
   distinto al orden de PLATAFORMAS de la primera parte, que no se toca. */
const PLATAFORMAS_BLOQUES = ['Xbox 360', 'Clásico', 'Xbox One', 'Xbox Series', 'Xbox One / Series'];
const ORDENES_PAGINA = {
  default: 'title.asc,slug.asc',
  priceAsc: 'venta_mxn.asc,title.asc,slug.asc',
  precio_asc: 'venta_mxn.asc,title.asc,slug.asc',
  priceDesc: 'venta_mxn.desc,title.asc,slug.asc',
  precio_desc: 'venta_mxn.desc,title.asc,slug.asc',
  name: 'title.asc,slug.asc',
  titulo: 'title.asc',
  'precio-asc': 'venta_mxn.asc,title.asc',
  'precio-desc': 'venta_mxn.desc,title.asc',
};
const CAMPOS_LIGERA = 'slug,title,platform,image,mx,venta_mxn';
const cachePagina = new Map(); // llave -> {datos,t}
const enVueloPagina = new Map();
const MAX_CACHE_PAGINA = 200;

function limpiarBusqueda(q) {
  return String(q || '').replace(/[%_,()*\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
}

function filtroPlataforma(p) {
  if (!p) return '';
  if (p === 'retro') return '&or=(platform.eq.Xbox%20360,platform.eq.Cl%C3%A1sico)';
  return '&platform=eq.' + encodeURIComponent(p);
}

async function consultarPagina(raiz, clave, qs) {
  const r = await fetch(`${raiz}/rest/v1/vg_xbox_tr?select=${CAMPOS_LIGERA}&status=eq.active${qs}`, {
    headers: Object.assign({ Prefer: 'count=exact' }, cabeceras(clave)),
  });
  if (!r.ok) throw new Error('Supabase ' + r.status);
  const juegos = (await r.json()).map(juegoLigero);
  const rango = r.headers.get('content-range') || '';
  const total = Number(String(rango).split('/')[1]);
  return { juegos, total: Number.isFinite(total) ? total : juegos.length };
}

async function generarPagina(raiz, clave, p) {
  if (p.parte === 'bloques') {
    /* V27: las 5 plataformas Y el precio mínimo en una sola tanda
       paralela (antes el mínimo esperaba a las 5: una vuelta extra).
       Se genera canónico con 12 por bloque y la respuesta se recorta a
       por_bloque: PC (6) y móvil (4) comparten la misma caché. */
    const pedidos = PLATAFORMAS_BLOQUES.map((plat) =>
      consultarPagina(raiz, clave,
        '&order=title.asc&offset=0&limit=12' + filtroPlataforma(plat)));
    pedidos.push(consultarPagina(raiz, clave, '&order=venta_mxn.asc&offset=0&limit=1')
      .catch(() => null)); // el "desde" es decorativo; no tumba la respuesta
    const partes = await Promise.all(pedidos);
    const min = partes.pop();
    const porPlataforma = {};
    const bloques = PLATAFORMAS_BLOQUES.map((plat, i) => {
      porPlataforma[plat] = partes[i].total;
      return { plataforma: plat, total: partes[i].total, juegos: partes[i].juegos };
    });
    const total = PLATAFORMAS_BLOQUES.reduce((t, plat) => t + porPlataforma[plat], 0);
    const desde = (min && min.juegos[0])
      ? (Number(min.juegos[0].venta_mxn || 0) || null) : null;
    return { bloques, total, por_plataforma: porPlataforma, desde_mxn: desde };
  }
  const desde = (p.pagina - 1) * p.porPagina;
  let qs = `&order=${ORDENES_PAGINA[p.orden]}&offset=${desde}&limit=${p.porPagina}`;
  qs += filtroPlataforma(p.plataforma);
  if (p.busqueda) qs += `&title=ilike.${encodeURIComponent('*' + p.busqueda + '*')}`;
  if (p.precioMax > 0) qs += `&venta_mxn=lte.${p.precioMax}`;
  if (p.precioMin > 0) qs += `&venta_mxn=gte.${p.precioMin}`;
  const d = await consultarPagina(raiz, clave, qs);
  return {
    juegos: d.juegos,
    total: d.total,
    pagina: p.pagina,
    por_pagina: p.porPagina,
    paginas: Math.max(1, Math.ceil(d.total / p.porPagina)),
  };
}

/* V27: si el catálogo completo ya vive en memoria (la sección actual o
   un ?fresco lo calentaron), bloques/pagina se derivan de ahí al
   instante, sin 6 consultas a Supabase. Solo si la fuente es Supabase
   (nunca del respaldo local) y con los mismos campos ligeros. */
function juegoLigero(j) {
  return {
    slug: j.slug, title: j.title, platform: j.platform,
    image: j.image || null, mx: j.mx, venta_mxn: j.venta_mxn,
  };
}
function sinAcentos(t) {
  return String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}
function derivarLigera(p) {
  const completo = cache.completo;
  if (!completo || completo.fuente !== 'supabase' || !completo.juegos.length) return null;
  const juegos = completo.juegos;
  if (p.parte === 'bloques') {
    const porPlataforma = {};
    const bloques = PLATAFORMAS_BLOQUES.map((plat) => {
      const dePlat = juegos.filter((j) => j.platform === plat);
      porPlataforma[plat] = dePlat.length;
      return {
        plataforma: plat, total: dePlat.length,
        juegos: dePlat.slice(0, 12).map(juegoLigero),
      };
    });
    let desde = null;
    for (const j of juegos) {
      const v = Number(j.venta_mxn || 0);
      if (v > 0 && (desde === null || v < desde)) desde = v;
    }
    return { bloques, total: juegos.length, por_plataforma: porPlataforma, desde_mxn: desde };
  }
  let rows = juegos;
  if (p.plataforma === 'retro') {
    rows = rows.filter((j) => j.platform === 'Xbox 360' || j.platform === 'Clásico');
  } else if (p.plataforma) {
    rows = rows.filter((j) => j.platform === p.plataforma);
  }
  if (p.busqueda) {
    const term = sinAcentos(p.busqueda);
    rows = rows.filter((j) => sinAcentos(j.title).includes(term));
  }
  if (p.precioMax > 0) rows = rows.filter((j) => Number(j.venta_mxn || 0) <= p.precioMax);
  if (p.precioMin > 0) rows = rows.filter((j) => Number(j.venta_mxn || 0) >= p.precioMin);
  const porTitulo = (a, b) => String(a.title).localeCompare(String(b.title), 'es') || String(a.slug).localeCompare(String(b.slug));
  rows = rows.slice();
  if (p.orden === 'priceAsc' || p.orden === 'precio-asc' || p.orden === 'precio_asc') {
    rows.sort((a, b) => (a.venta_mxn - b.venta_mxn) || porTitulo(a, b));
  } else if (p.orden === 'priceDesc' || p.orden === 'precio-desc' || p.orden === 'precio_desc') {
    rows.sort((a, b) => (b.venta_mxn - a.venta_mxn) || porTitulo(a, b));
  } else {
    rows.sort(porTitulo);
  }
  const desde = (p.pagina - 1) * p.porPagina;
  return {
    juegos: rows.slice(desde, desde + p.porPagina).map(juegoLigero),
    total: rows.length,
    pagina: p.pagina,
    por_pagina: p.porPagina,
    paginas: Math.max(1, Math.ceil(rows.length / p.porPagina)),
  };
}

/* Recorta la respuesta canónica de bloques a lo pedido (6 PC / 4 móvil). */
function recortarBloques(datos, p) {
  if (p.parte !== 'bloques' || !datos || !datos.bloques) return datos;
  return Object.assign({}, datos, {
    bloques: datos.bloques.map((b) => Object.assign({}, b, {
      juegos: b.juegos.slice(0, p.porBloque),
    })),
  });
}

async function responderPagina(req, res, raiz, clave, fresco) {
  const q = req.query || {};
  const ALIAS_PLAT = { 'Xbox Clásico': 'Clásico', 'Xbox Clasico': 'Clásico', 'Xbox Series X|S': 'Xbox Series', 'Xbox Series X': 'Xbox Series' };
  const platRaw = ALIAS_PLAT[String(q.plataforma || '')] || String(q.plataforma || '');
  const p = {
    parte: String(q.parte || '') === 'bloques' ? 'bloques' : 'pagina',
    porBloque: Math.max(4, Math.min(12, parseInt(q.por_bloque, 10) || 12)),
    pagina: Math.max(1, Math.min(1000, parseInt(q.pagina, 10) || 1)),
    porPagina: Math.max(4, Math.min(30, parseInt(q.por_pagina, 10) || 24)), /* V28: tandas de bloque 6/4 */
    plataforma: (PLATAFORMAS_BLOQUES.includes(platRaw) || platRaw === 'retro') ? platRaw : '',
    busqueda: limpiarBusqueda(q.busqueda),
    orden: ORDENES_PAGINA[String(q.orden || '')] ? String(q.orden) : 'default',
    precioMax: Math.max(0, Math.min(100000, parseInt(q.precio_max, 10) || 0)),
    precioMin: Math.max(0, Math.min(100000, parseInt(q.precio_min, 10) || 0)),
  };
  /* V27: bloques comparte una sola entrada canónica para PC y móvil. */
  const llave = p.parte === 'bloques' ? 'bloques' : JSON.stringify(p);
  const hit = cachePagina.get(llave);
  let datos = null;
  let estado = 'generado';

  const guardar = (d, t) => {
    cachePagina.set(llave, { datos: d, t: t || Date.now() });
    while (cachePagina.size > MAX_CACHE_PAGINA) {
      cachePagina.delete(cachePagina.keys().next().value);
    }
    return d;
  };
  const generar = () => {
    if (!enVueloPagina.has(llave)) {
      /* V27: derivado del completo en memoria = respuesta inmediata.
         La entrada hereda la edad del completo para vencer con él; si
         está vencido se refresca en fondo y se re-deriva al llegar. */
      const derivado = fresco ? null : derivarLigera(p);
      if (derivado) {
        const tCompleto = cache.completo.t;
        if (!vigente(cache.completo)) {
          generarCompleto(raiz, clave).then(() => {
            const nuevo = derivarLigera(p);
            if (nuevo) guardar(nuevo, cache.completo.t);
          }).catch(() => {});
        }
        return Promise.resolve(guardar(derivado, tCompleto));
      }
      const prom = generarPagina(raiz, clave, p)
        .then((d) => guardar(d))
        .finally(() => enVueloPagina.delete(llave));
      enVueloPagina.set(llave, prom);
    }
    return enVueloPagina.get(llave);
  };

  try {
    if (fresco) { datos = await generar(); estado = 'fresco'; }
    else if (hit && Date.now() - hit.t < TTL_MS) { datos = hit.datos; estado = 'memoria'; }
    else if (hit) { datos = hit.datos; estado = 'stale'; generar().catch(() => {}); }
    else {
      datos = await generar();
      if (cache.completo && cache.completo.fuente === 'supabase') {
        estado = vigente(cache.completo) ? 'memoria' : 'stale';
      }
    }
  } catch (e) {
    if (hit && !fresco) { datos = hit.datos; estado = 'stale'; }
    else {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(502).json({ error: 'No hay catálogo Cuenta Nueva disponible.' });
    }
  }

  ponerCache(res, fresco, true);
  res.setHeader('X-VG-Cache', estado);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  return res.status(200).json(Object.assign({}, recortarBloques(datos, p), {
    minimo_mxn: 200,
    fuente: 'supabase:vg_xbox_tr',
  }));
}

module.exports = async (req, res) => {
  const q = req.query || {};
  const fresco = String(q.fresco || '') === '1';
  const primera = String(q.parte || '') === 'primera';
  const raiz = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const clave = String(process.env.SUPABASE_ANON_KEY || '').trim().replace(/^["']|["']$/g, '');

  /* V24: modos ligeros dentro de esta misma función (sin función nueva). */
  if (String(q.parte || '') === 'bloques' || String(q.parte || '') === 'pagina') {
    return responderPagina(req, res, raiz, clave, fresco);
  }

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
