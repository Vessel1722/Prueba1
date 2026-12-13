/* Vessel Games · las reglas de precio y las tuberías hacia Kinguin y Supabase.
 *
 * Este archivo no es una ruta: Vercel ignora los que empiezan con guion bajo.
 *
 * Además de los precios, aquí vive la validación de ingesta (puertas 1 y 2):
 * ningún producto entra al catálogo de códigos sin pasar el título y la ficha
 * de Microsoft Store. Ver el bloque "Validación de ingesta" antes de agrupar().
 *
 * OJO: las reglas de abajo son las mismas que las de nucleo.mjs, en la carpeta
 * vessel-precios de tu PC. Si cambias una, cámbiala en las dos, o la tienda y
 * el script te van a dar precios distintos.
 * NOTA 2026-12-05: esa frase quedó vieja — nucleo.mjs solo descarga Kinguin
 * y NO tiene reglas de precio. El espejo real de este archivo son las otras
 * copias idénticas de _precios.js (retro-tr/api y admin-fix-upload/api):
 * si cambias una, cámbialas todas. */

// ═══════════════ LAS REGLAS ═══════════════
const CFG = {
  cuota: 0.16,                  // cuota de servicio de Kinguin (medida: 15.5%)
  gananciaMinima: 100,
  /* En los juegos de dos pesos los extras se acumulaban y salía un precio que
     espantaba: uno de $35 de costo terminaba en $220. Debajo de este costo se
     gana una cantidad fija y no se le suma nada, así que sale en $165. */
  bandaBarata: { hasta: 150, ganancia: 130 },
  escalones: [[200, 100], [400, 140], [700, 190], [1200, 260], [Infinity, 340]],
  extraDemanda: [[8, 80], [4, 40]],
  extraAAA: [[1500, 60], [900, 30]],
  extrasAlLleno: 400,           // por debajo de este costo, los extras entran a medias
  pisoPorcentual: 0.15,
  topeVenta: 5000,
  debajoDeStore: 0.90,
  margenAjustado: 0.12,
  tipoCambioRespaldo: 20.310158,
};
// ══════════════════════════════════════════

const LIB = 'https://www.kinguin.net/services/library/api/v1/products/search?';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36';

/* GANANCIA FIJA $250 (2026-12-05, orden de Miguel, corregida 15:12):
   SOLO los 2 Forza Horizon 4 llevan ganancia fija de $250
   (sin bandaBarata, sin escalones, sin extras). Los demas juegos usan
   la regla de la pagina (bandaBarata / escalones / extras de siempre).
   El resto de la logica NO cambia: redondeo a $5, tope $5,000 y la rama
   del 90% del precio de Microsoft siguen mandando. */
const GANANCIA_FIJA_250 = new Set([
  'forza-horizon-4-ultimate-edition-ultimate',
  'forza-horizon-4-deluxe-edition-deluxe',
]);

/* BARATOS DE MIGUEL (2026-12-12): códigos de costo $10–$40 que Miguel
   aprobó vender a $85 (margen $45–$75, bajo la ganancia mínima histórica
   de $100: decisión suya). Lista cerrada por slug a propósito: una banda
   general por costo repriciaría a $85 los ~101 baratos que ya están
   activos con la fórmula normal. La venta nunca pasa el precio Xbox:
   si Xbox cobra $85 o menos, baja al 90% redondeado a $5 (y si eso
   pasara el precio Xbox, al múltiplo de $5 de abajo); si el margen cae
   bajo $15, no se publica. */
const BARATOS_MIGUEL = new Set([
  'oh-my-eggs-standard', 'chromagun-standard', 'limb-hunter-standard',
  'space-adventure-mercury-standard', 'space-adventure-venus-standard',
  'grizzland-standard', 'weakwood-throne-standard', 'yuoni-standard',
  'whispering-willows-standard', 'cris-tales-standard',
  'hellbreachers-standard', 'virginia-standard', 'sonic-mania-standard',
  '1-square-standard', 'blacksad-under-the-skin-standard',
  'bunny-park-standard', 'ravva-and-the-cyclops-curse-standard',
  'robozarro-standard', 'battlefield-1-standard', 'legal-dungeon-standard',
  'xcom-2-standard', 'wingstormx-standard',
]);

function ganancia(costo, ofertas, listaMXN, slug) {
  if (slug && GANANCIA_FIJA_250.has(slug)) return 250;
  if (CFG.bandaBarata && costo <= CFG.bandaBarata.hasta) return CFG.bandaBarata.ganancia;

  let base = CFG.escalones[CFG.escalones.length - 1][1];
  for (const [tope, v] of CFG.escalones) if (costo <= tope) { base = v; break; }

  /* Los extras entran poco a poco: si no, un juego de $151 saltaba de $280 a
     $335 por un peso más de costo. */
  const factor = Math.min(1, costo / CFG.extrasAlLleno);
  let extra = 0;
  for (const [min, v] of CFG.extraDemanda) if ((ofertas || 0) >= min) { extra += v; break; }
  for (const [min, v] of CFG.extraAAA) if ((listaMXN || 0) >= min) { extra += v; break; }

  return Math.max(base + extra * factor, costo * CFG.pisoPorcentual, CFG.gananciaMinima);
}

const redondear = (n) => Math.ceil(n / 5) * 5;

/* Devuelve el precio de venta, o null si este juego no se debe publicar.
   slug (4º, opcional): si está en GANANCIA_FIJA_250, la ganancia es $250
   fija. Sin slug, el comportamiento es el de siempre. */
function precioDeVenta(costo, ofertas, listaMXN, slug) {
  if (slug && BARATOS_MIGUEL.has(slug)) {
    let venta = 85;
    if (listaMXN > 0 && venta >= listaMXN) {
      venta = redondear(listaMXN * CFG.debajoDeStore);
      if (venta > listaMXN) venta = Math.floor(listaMXN / 5) * 5;
    }
    if (venta - costo < 15) return { venta: null, motivo: 'barato de Miguel sin margen de $15 contra el precio Xbox' };
    return { venta, ajustado: venta !== 85 };
  }
  let venta = redondear(costo + ganancia(costo, ofertas, listaMXN, slug));
  if (venta > CFG.topeVenta) return { venta: null, motivo: 'pasa del tope de $' + CFG.topeVenta };

  if (listaMXN > 0 && venta >= listaMXN) {
    const rebajado = redondear(listaMXN * CFG.debajoDeStore);
    const minimo = Math.max(CFG.gananciaMinima, costo * CFG.margenAjustado);
    if (rebajado - costo >= minimo) return { venta: rebajado, ajustado: true };
    return { venta: null, motivo: 'no queda debajo del precio de la Microsoft Store' };
  }
  return { venta, ajustado: false };
}

const slugDe = (titulo, edicion) =>
  (titulo + '-' + edicion).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 90);

/* ───────── Géneros ─────────
   Kinguin manda sus géneros por id (FPS, RPG, Carreras…) y las etiquetas de
   IGDB, que van más de modo de juego (multijugador, cooperativo, mundo
   abierto). Se juntan en una lista corta y en español, que es lo que ve el
   cliente en los filtros de la tienda.
   OJO: esta tabla es la misma que la de nucleo.mjs en la carpeta
   vessel-precios. Si cambias una, cambia la otra. */
const GENEROS_ID = {
  1: 'Acción', 2: 'Aventura', 3: 'Estrategia', 4: 'RPG', 5: 'MMO',
  7: 'Carreras', 8: 'Deportes', 9: 'Shooter', 12: 'Simulación',
  16: 'Simulación', 17: 'Indie', 19: 'Casual', 20: 'Puzzle',
  23: 'Mundo abierto', 27: 'Puzzle', 28: 'Terror', 29: 'Plataformas',
  30: 'Aventura', 31: 'Historia', 33: 'Shooter', 34: 'Novela visual',
  35: 'Supervivencia', 37: 'Lucha', 40: 'Hack and slash', 41: 'Cooperativo',
};

const GENEROS_TAG = {
  'multiplayer': 'Multijugador', 'co-operative': 'Cooperativo',
  'single player': 'Un jugador', 'split screen': 'Pantalla dividida',
  'battle royale': 'Battle Royale', 'massively multiplayer online (mmo)': 'MMO',
  'open world': 'Mundo abierto', 'survival': 'Supervivencia', 'horror': 'Terror',
  'sandbox': 'Sandbox', 'science fiction': 'Ciencia ficción', 'fantasy': 'Fantasía',
  'stealth': 'Sigilo', 'warfare': 'Bélico', 'kids': 'Para niños',
  'sport': 'Deportes', 'racing': 'Carreras', 'party': 'Fiesta',
};

function generosDe(p) {
  const a = p.attributes || {};
  const salida = [];
  for (const id of a.genres || []) {
    const g = GENEROS_ID[id];
    if (g && salida.indexOf(g) < 0) salida.push(g);
  }
  for (const t of a.igdbTags || []) {
    const g = GENEROS_TAG[String(t).toLowerCase()];
    if (g && salida.indexOf(g) < 0) salida.push(g);
  }
  return salida;
}

const REG = 'AR|TR|BR|US|EU|UK|GB|IN|MX|CA|AU|DE|NG|EG|SA|ZA|SG|KR|TW|CL|CO|CH|LATAM|NA|ROW|GLOBAL|EMEA|APAC';

function tituloLimpio(nombre) {
  let t = String(nombre);
  t = t.replace(/\s*[-–]?\s*(XBOX|Xbox)\s*(One|Series)[^]*$/i, ' ');
  t = t.replace(/\b(CD Key|Digital Download|Key|Account|PRE-?ORDER|Pre-?purchase)\b/gi, ' ');

  /* Kinguin marca así los códigos que hay que canjear con VPN:
     "Far Cry 6 AR VPN Activated XBOX One CD Key". La línea de los paréntesis
     de abajo solo lo quita cuando viene entre ellos, así que suelto se
     colaba al título de la tienda: llegó a haber 22 fichas publicadas que
     decían "VPN Activated". Eso no puede salir —la región y el VPN son
     información interna, van en vg_xbox_costos— y además partía el catálogo
     en dos: el mismo juego competía consigo mismo y ganaba el peor.
     La MISMA regla está en vessel-precios/nucleo.mjs. Si se cambia una hay
     que cambiar la otra: este cron y esa herramienta hacen el mismo trabajo
     sobre la misma base, y el que corra después manda. */
  t = t.replace(/\bVPN\s*(Activated|Required|Needed|Only)?\b/gi, ' ');

  t = t.replace(new RegExp('\\s+\\b(' + REG + ')\\b\\s*', 'g'), ' ');
  t = t.replace(/\s*\(.*?(key|region|vpn).*?\)\s*/gi, ' ');
  t = t.replace(/^Copy of\s+/i, '');
  return t.replace(/[\s/|-]+$/, '').replace(/\s{2,}/g, ' ').trim();
}

function regionDe(p) {
  const c = (p.attributes.region && p.attributes.region.activationCountries) || [];
  if (c.length > 100) return 'Global';
  if (c.indexOf('MX') >= 0) return 'Latam';
  const uno = { AR: 'Argentina', TR: 'Turquía', BR: 'Brasil', US: 'Estados Unidos', GB: 'Reino Unido', IN: 'India', CA: 'Canadá', AU: 'Australia', DE: 'Alemania', EG: 'Egipto', NG: 'Nigeria', ZA: 'Sudáfrica', SG: 'Singapur', KR: 'Corea', TW: 'Taiwán', CL: 'Chile', CO: 'Colombia', CH: 'Suiza', SA: 'Arabia Saudita' };
  if (c.length === 1) return uno[c[0]] || c[0];
  if (c.length <= 60) return 'Europa';
  return 'Otra región';
}

/* La dirección de la ficha en Kinguin lleva el número del producto delante
   del nombre: /category/122709/cuphead-...  Sin el número contesta con un
   redirección a su página de 404, que es lo que salía al darle a "Comprar".
   La ficha abre ya con la oferta más barata de ese producto seleccionada,
   que es justo la que se usó para calcular el precio. */
function urlDeKinguin(p) {
  const a = p.attributes || {};
  const id = p.externalId;
  const nombre = a.urlKey || '';
  if (id && nombre) return 'https://www.kinguin.net/category/' + id + '/' + nombre;
  if (id) return 'https://www.kinguin.net/category/' + id;
  return 'https://www.kinguin.net/listing?phrase=' + encodeURIComponent(p.name || '') + '&platforms=10,20&hideUnavailable=1&active=1';
}

async function json(url) {
  const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

async function enTanda(items, n, fn) {
  const salida = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) {
      const k = i++;
      try { salida[k] = await fn(items[k], k); } catch (e) { salida[k] = null; }
    }
  }));
  return salida;
}

/* El tipo de cambio que Kinguin le aplica a México, leído de su propia página.
   Si no se puede, se usa el de respaldo: más vale cotizar de más que de menos. */
async function tipoDeCambio() {
  try {
    const r = await fetch('https://www.kinguin.net/listing?platforms=20&size=1', {
      headers: { 'user-agent': UA, 'accept-language': 'es-MX,es;q=0.9' },
    });
    const h = await r.text();
    const i = h.indexOf('window._preloadedState');
    if (i < 0) return CFG.tipoCambioRespaldo;
    const s = h.indexOf('=', i) + 1, e = h.indexOf('</script>', s);
    const j = JSON.parse(h.slice(s, e).trim().replace(/;\s*$/, ''));
    const c = j && j.currencies && j.currencies.current;
    return (c && c.code === 'MXN' && c.rate) ? c.rate : CFG.tipoCambioRespaldo;
  } catch (e) { return CFG.tipoCambioRespaldo; }
}

/* ───────── Validación de ingesta: que no entre lo que no es código One/Series ─────────
 *
 * Causa raíz (auditoría 2026-11-28/29, 51 juegos mal clasificados): el barrido
 * derivaba `platform` del array `platforms` de Kinguin sin validar nada, y
 * Kinguin no distingue una clave 360 de una One dentro de su plataforma 10,
 * ni Series de One, y los vendedores listan claves PS5/Steam/PC bajo esa
 * misma plataforma. Corregir la columna a mano no basta: el próximo barrido
 * vuelve a meter los mismos errores. La puerta está aquí, por producto: un
 * producto rechazado se salta y se registra, y NUNCA aborta la corrida.
 *
 * Dos puertas, en orden:
 *   1. Título (síncrona, sin red): el título de Kinguin delata la plataforma
 *      real. Se aplica en agrupar(), a cada producto crudo.
 *   2. Ficha de Microsoft (asíncrona): validarIngesta() exige ficha One/Series
 *      en la Store (buscarEnMicrosoft, el mismo autosuggest que ya usa el cron)
 *      y corrige la plataforma con XboxConsoleGenOptimized del producto.
 *
 * Si la herramienta de la PC (vessel-precios/nucleo.mjs) ingiere Kinguin en
 * las mismas tablas, aplícale la misma lista: si no, el que corra después
 * vuelve a meter lo que este cron rechazó. */

/* Palabras que delatan que la clave NO es de Xbox One/Series, en el título
   tal como lo manda Kinguin (p.name, ANTES de tituloLimpio, que ya quita
   palabras de plataforma y códigos de región).
   Insensible a mayúsculas; con límites de palabra para no cazar títulos
   legítimos que contengan esas letras dentro de otra palabra.
   La etiqueta es el motivo que se registra en la lista de rechazados. */
const TITULOS_RECHAZADOS = [
  { re: /xbox\s*360/i, etiqueta: 'XBOX 360' },
  { re: /\bps5\b/i, etiqueta: 'PS5' },
  { re: /\bps4\b/i, etiqueta: 'PS4' },
  { re: /\bsteam\b/i, etiqueta: 'Steam' },
  /* "Windows" con Xbox en el título es una clave Play Anywhere
     ("XBOX One / Xbox Series X|S / Windows 10 CD Key"): la misma clave de
     Microsoft Store sirve en consola y en PC, no es una clave solo de PC.
     Verificado 2026-12-04 con el catálogo: de 544 productos con
     "Windows 10/11" en el nombre, 390 de los 392 tipo GAME dicen XBOX
     (TUNIC, Halo Infinite, Forza Horizon 4/5, Stray, Deep Rock Galactic…,
     todos con sello Play Anywhere en xbox.com) y solo 2 son solo-PC
     ("ARK: Survival Evolved US Windows 10", inactivo, y "Microsoft Flight
     Simulator Premium Deluxe Bundle EU Windows 10"). Esos 2 NO dicen Xbox
     y siguen rechazándose. Por eso la excepción es solo para las dos
     reglas de Windows, y solo cuando el título menciona Xbox: la regla
     "XBOX 360" NO la tiene, porque "Fable III XBOX 360 / XBOX One" dice
     Xbox y sigue siendo una clave 360. */
  { re: /\bpc\s+windows\b/i, etiqueta: 'PC Windows', salvoSiXbox: true },
  { re: /\bwindows\s*\d/i, etiqueta: 'Windows 10/11', salvoSiXbox: true },
];

/* Devuelve el motivo del rechazo, o null si el título pasa.
   Casos límite considerados:
   - "Steam" solo como palabra suelta: "Steampunk" y "SteamWorld Dig" NO
     coinciden (no hay límite de palabra tras "steam") y pasan.
   - "PS4"/"PS5" solo como token: no cazan subcadenas dentro de otra palabra.
   - "360" solo NO basta: hace falta "xbox 360", para no rechazar juegos con
     360 en el nombre por otro motivo.
   - "Windows" solo NO basta: hace falta "PC Windows" o "Windows 10/11",
     y ni siquiera entonces si el título menciona Xbox (Play Anywhere,
     ver la nota de la tabla).
   - "XBOX 360" en nota de compatibilidad ("incluye versión Xbox 360") también
     rechaza: fail-closed; va a la lista de rechazados para revisión manual.
   - "PlayStation 5/4" escrito con letras NO está en la lista: los títulos de
     Kinguin usan PS5/PS4 (así vienen los 6 casos de la auditoría); si aparece
     uno escrito, lo caza la puerta 2 (no hay ficha One/Series con ese título). */
function tituloRechazado(nombre) {
  const t = String(nombre || '');
  const esXbox = /xbox/i.test(t);
  for (const r of TITULOS_RECHAZADOS) {
    if (r.salvoSiXbox && esXbox) continue;
    if (r.re.test(t)) return 'título contiene "' + r.etiqueta + '"';
  }
  return null;
}

/* Convierte productos crudos de Kinguin en {slug: {costoBase, ofertas, …}},
   quedándose siempre con la oferta más barata de cada juego.
   Puerta 1 de la validación: los productos cuyo título delata otra plataforma
   no entran al mapa. Quedan en mapa.rechazados (uno por slug, con cuántas
   ofertas se rechazaron) para que el admin los revise; validarIngesta()
   recoge esa lista en su salida. */
function agrupar(crudos, tipoCambio) {
  const mapa = new Map();
  const rechazados = [];
  const rechazadosPorSlug = new Map();
  function anotarRechazo(p, motivo) {
    const titulo = tituloLimpio(p.name);
    if (titulo.length < 3) return;
    const slug = slugDe(titulo, (p.attributes || {}).edition || 'Standard');
    const previo = rechazadosPorSlug.get(slug);
    if (previo) { previo.ofertas++; return; }
    const r = { slug, titulo, motivo, ofertas: 1 };
    rechazadosPorSlug.set(slug, r);
    rechazados.push(r);
  }
  for (const p of crudos) {
    const a = p.attributes || {};
    /* La puerta 1 va primero: se registra aunque el producto además sea demo,
       esté oculto o no tenga precio. Lo que se rechaza por título no entra al
       mapa ni aunque sea lo más barato de su juego. */
    const motivoRechazo = tituloRechazado(p.name);
    if (motivoRechazo) { anotarRechazo(p, motivoRechazo); continue; }
    if (a.marketingProductType !== 'GAME') continue;
    if (!p.active || !p.visible || p.isDeleted) continue;
    const centavos = (p.price && p.price.calculated) || 0;
    if (centavos < 100) continue;
    if (/beta|early access|\bdemo\b/i.test(p.name)) continue;

    const titulo = tituloLimpio(p.name);
    if (titulo.length < 3) continue;
    const edicion = a.edition || 'Standard';
    const slug = slugDe(titulo, edicion);
    const costoBase = (centavos / 100) * tipoCambio;

    const previo = mapa.get(slug);
    if (!previo) {
      mapa.set(slug, {
        slug, titulo, edicion, costoBase, ofertas: 1,
        generos: generosDe(p),
        region: regionDe(p),
        url: urlDeKinguin(p),
        plataforma: ((a.platforms || []).indexOf('20') >= 0 && (a.platforms || []).indexOf('10') >= 0)
          ? 'Xbox One / Series' : (a.platform === 20 ? 'Xbox Series' : 'Xbox One'),
        portada: p.coverImageUrl || p.hiImageUrl || p.imageUrl || '',
      });
    } else {
      previo.ofertas++;
      /* Los géneros se juntan de todas las ofertas del mismo juego: unas los
         traen y otras no. */
      for (const g of generosDe(p)) if (previo.generos.indexOf(g) < 0) previo.generos.push(g);
      if (costoBase < previo.costoBase) {
        previo.costoBase = costoBase;
        previo.region = regionDe(p);
        previo.url = urlDeKinguin(p);
      }
    }
  }
  /* Se cuelga del mapa para no cambiar la firma: quien llama sigue usando
     .get/.delete/iteración como antes y lee mapa.rechazados si quiere enseñar
     la lista. */
  mapa.rechazados = rechazados;
  return mapa;
}

/* Baja el catálogo Xbox entero de Kinguin.
 *
 * Kinguin no devuelve más de 10,000 productos por consulta y su catálogo de
 * Xbox tiene unos 26,000: pidiendo "todo lo de Xbox One" se veía el 38% y
 * faltaban juegos tan normales como el GTA Trilogy. Partiendo por bandas de
 * precio ninguna llega al tope. Los números van en céntimos de euro. */
const BANDAS = [
  [0, 200], [200, 400], [400, 700], [700, 1200],
  [1200, 2000], [2000, 3500], [3500, 6000], [6000, 999999],
];

async function bajarCatalogo(concurrencia) {
  const vistos = new Set();
  const crudos = [];
  /* Si Kinguin falla, que se note: antes cada banda se tragaba su error y
     el cron seguía con el catálogo a medias —o vacío— y escondía juegos
     que en realidad siguen en venta. Ahora cualquier fallo de descarga
     (también una sola página) aborta la bajada con un error distinguible,
     y quien llama decide: el cron responde 502 sin escribir nada. */
  const fallos = [];

  function guardar(lote) {
    for (const p of lote || []) {
      if (!p || vistos.has(p.id)) continue;   // el mismo producto sale en las dos plataformas
      vistos.add(p.id);
      crudos.push(p);
    }
  }

  const trabajos = [];
  for (const plat of [10, 20]) for (const b of BANDAS) trabajos.push({ plat, desde: b[0], hasta: b[1] });

  await enTanda(trabajos, 4, async (t) => {
    const base = LIB + 'platforms=' + t.plat + '&size=100&priceFrom=' + t.desde + '&priceTo=' + t.hasta;
    let total = 0;
    try {
      const primera = await json(base + '&page=0');
      total = (primera.page && primera.page.totalElements) || 0;
      guardar(primera._embedded && primera._embedded.products);
    } catch (e) { fallos.push('banda ' + t.plat + ' ' + t.desde + '-' + t.hasta + ': ' + e.message); return; }

    const paginas = Math.min(Math.ceil(total / 100), 100) - 1;
    if (paginas <= 0) return;
    const lotes = await enTanda(Array.from({ length: paginas }, (_, i) => i + 1), concurrencia, async (p) => {
      const j = await json(base + '&page=' + p);
      return (j._embedded && j._embedded.products) || [];
    });
    /* enTanda devuelve null en la página que falló: un hueco aquí son
       juegos que luego parecerían "ya no están en Kinguin". */
    for (const l of lotes) {
      if (l) guardar(l);
      else fallos.push('página sin respuesta en banda ' + t.plat + ' ' + t.desde + '-' + t.hasta);
    }
  });

  if (fallos.length) {
    const e = new Error('No se pudo consultar Kinguin (' + fallos[0] +
      (fallos.length > 1 ? ' · +' + (fallos.length - 1) + ' fallos más' : '') + ')');
    e.codigo = 'kinguin_no_disponible';
    throw e;
  }
  if (!crudos.length) {
    const e = new Error('No se pudo consultar Kinguin (catálogo vacío)');
    e.codigo = 'kinguin_no_disponible';
    throw e;
  }

  return crudos;
}

/* ───────── Microsoft: lo que cuesta HOY en la tienda de Xbox México ─────────
 *
 * Devuelve el precio que de verdad se paga, no el de lista. Microsoft manda
 * los dos: MSRP es el tachado y ListPrice el vigente. Battlefield 6 Phantom
 * estaba a 1,999 de lista y 1,299 por rebaja, y mirar el de lista dejaba
 * publicarlo a 1,390 —más caro que la propia tienda de Xbox—.
 *
 * Las rebajas de Microsoft duran días, así que esto se relee en cada repaso:
 * un juego que hoy no conviene puede convenir la semana que viene, y al revés.
 *
 * Además devuelve __gen: id -> ['Gen8'|'Gen9'] con la generación de la ficha
 * (ver generacionesDeMicrosoft): es la misma respuesta, sin llamada nueva, y
 * es lo que usa validarIngesta() para corregir la plataforma. Como __fallidos,
 * es una clave extra junto a los precios; quien itere las claves debe saltar
 * las que empiezan por '__' (el cron ya lo hace con __fallidos).
 */
const MS_CATALOGO = 'https://displaycatalog.mp.microsoft.com/v7.0/';

async function preciosDeMicrosoft(ids) {
  const precios = {};
  const genPorId = {};
  const limpios = [...new Set((ids || []).filter(Boolean))];
  const bloques = [];
  for (let i = 0; i < limpios.length; i += 20) bloques.push(limpios.slice(i, i + 20));

  /* Se reintenta lo que falle. enTanda se traga los errores, y estas
     consultas van de veinte en veinte: cuando una se caía, esos veinte
     juegos se quedaban sin precio de la Store y pasaban sin comprobar que no
     salieran más caros que Microsoft. Una auditoría encontró 23 publicados
     por encima del precio oficial justo por esto, uno a $4,065 contra $999. */
  let fallidos = 0;
  await enTanda(bloques, 8, async (bloque) => {
    let r = null;
    for (let intento = 0; intento < 3 && !r; intento++) {
      try {
        r = await json(`${MS_CATALOGO}products?bigIds=${bloque.join(',')}&market=MX&languages=es-MX&MS-CV=DGU1mcuYo0WMMp%2BF.1`);
      } catch (e) {
        if (intento === 2) { fallidos++; return; }
        await new Promise((ok) => setTimeout(ok, 400 * (intento + 1)));
      }
    }
    if (!r) { fallidos++; return; }
    for (const prod of r.Products || []) {
      let ahora = 0;
      for (const s of prod.DisplaySkuAvailabilities || []) {
        for (const av of s.Availabilities || []) {
          const p = av.OrderManagementData && av.OrderManagementData.Price;
          if (!p || p.CurrencyCode !== 'MXN') continue;
          const efectivo = p.ListPrice || p.MSRP || 0;
          if (efectivo > 0 && (ahora === 0 || efectivo < ahora)) ahora = efectivo;
        }
      }
      if (ahora > 0) precios[prod.ProductId] = Math.round(ahora);
      /* La generación se guarda haya precio o no: que la ficha exista ya es
         la prueba de que el juego está en la Store, aunque hoy no dé precio. */
      const gens = generacionesDeMicrosoft(prod);
      if (gens.length) genPorId[prod.ProductId] = gens;
    }
  });
  /* Se avisa de lo que se perdió: un precio que falta no es un precio
     bueno, y el resumen del panel debe poder decirlo. */
  if (fallidos) precios.__fallidos = fallidos;
  if (Object.keys(genPorId).length) precios.__gen = genPorId;
  return precios;
}

/* ───────── Generación de la ficha de Microsoft (One vs Series) ─────────
 *
 * La API pública de Microsoft Store (el mismo products?bigIds= que usa
 * preciosDeMicrosoft, sin llamada nueva) trae por producto la propiedad
 * XboxConsoleGenOptimized: Gen8 = Xbox One, Gen9 = Xbox Series X|S.
 * La auditoría 2026-11-28 lo verificó con los 1,555 ms_id no vacíos de
 * Cuentas: los 1,555 resolvieron. Reglas, iguales que las de la auditoría:
 *   · [Gen9] solo → no hay versión One → 'Xbox Series'.
 *   · [Gen8] solo → no hay versión Series → 'Xbox One'.
 *   · [Gen8, Gen9] → AMBIGUO (Smart Delivery o juego One con parche Series):
 *     NO se usa para corregir; se queda la etiqueta de Kinguin.
 *   · Sin señal → se queda la etiqueta de Kinguin (nunca se adivina).
 * No sirven como árbitro: XboxCrossGenSetId (solo 16/1,555 lo tienen) y
 * gen_comp (casi siempre [Gen8, Gen9]). La propiedad se lee a nivel de
 * producto y, por si acaso, también en cada SKU: si no está en ningún sitio
 * se devuelve [] (sin señal), nunca se inventa una generación. */
function generacionesDeMicrosoft(prod) {
  const gens = new Set();
  const leer = (props) => {
    if (!props || typeof props !== 'object') return;
    const v = props.XboxConsoleGenOptimized;
    const lista = Array.isArray(v) ? v : (v != null ? [v] : []);
    for (const g of lista) {
      const s = String(g).trim();
      if (s === 'Gen8' || s === 'Gen9') gens.add(s);
    }
  };
  leer(prod && prod.Properties);
  for (const sku of (prod && prod.DisplaySkuAvailabilities) || []) {
    leer(sku && sku.Sku && sku.Sku.Properties);
  }
  return [...gens].sort();
}

/* Corrige la plataforma con la generación de Microsoft, o deja la que
   venía (de Kinguin) cuando la señal es ambigua o no existe. */
function plataformaPorGeneracion(gens, actual) {
  const lista = (gens || []).filter((g) => g === 'Gen8' || g === 'Gen9');
  if (lista.length === 1 && lista[0] === 'Gen9') return 'Xbox Series';
  if (lista.length === 1 && lista[0] === 'Gen8') return 'Xbox One';
  return actual;
}

/* ───────── Encontrar la ficha de Microsoft por el nombre ─────────

   El panel enseña el precio de la Xbox Store leyendo ms_id, y 390 juegos de
   la tienda no tienen ninguno: a ésos el panel no les enseñaba precio y no
   había forma de saber si estaban por debajo de la tienda oficial o no.
   Aquí se busca la ficha en el momento, igual que hace la herramienta de la
   PC (vessel-precios/nucleo.mjs). Las reglas de abajo son LAS MISMAS que las
   de ese archivo: si cambias una, cambia la otra, o cada uno emparejará los
   juegos con una ficha distinta.

   Lo que NO hace: tocar la portada. Emparejar por nombre fue lo que cruzó
   328 carátulas entre juegos de la misma saga. De aquí solo sale el número
   de la ficha y el precio; la foto se queda como está. */
const EDICIONES = /\b(standard|deluxe|gold|ultimate|premium|complete|legendary|definitive|goty|game of the year|digital|collector'?s?|anniversary|special|enhanced|vault|legend|tournament|super deluxe|year \d|edici[oó]n|est[aá]ndar|completa?|definitiva|mejorada|especial|coleccionista)\b/gi;
const sinEdicion = (t) => String(t).replace(EDICIONES, ' ').replace(/\bedition\b/gi, ' ').replace(/[-–:+]\s*$/, '').replace(/\s{2,}/g, ' ').trim();
const norm = (s) => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

function parecido(a, b) {
  const A = new Set(norm(a).split(' ')), B = new Set(norm(b).split(' '));
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / Math.max(A.size, B.size);
}

/* Palabras que NO distinguen un juego de otro dentro de una misma saga. */
const RELLENO = new Set([
  'the', 'of', 'and', 'a', 'an', 'for', 'de', 'del', 'la', 'el', 'y', 'para',
  'game', 'games', 'xbox', 'one', 'series', 'pc', 'windows',
  'bundle', 'pack', 'lote', 'edition', 'ed', 'remaster', 'remastered', 'hd',
  'cross', 'gen', 'crossgen', 'multigeneracion', 'plus', 'contiene',
  'vpn', 'activated', 'required', 'needed', 'only',
]);

const NUMEROS = {
  one: '1', two: '2', three: '3', four: '4', five: '5',
  six: '6', seven: '7', eight: '8', nine: '9', ten: '10',
  dos: '2', tres: '3', cuatro: '4', cinco: '5',
};

/* La 'x' NO está aquí a propósito: "Mega Man X" y "Mega Man 10" son dos
   juegos distintos, y convertirla los haría iguales. */
const ROMANOS = {
  i: '1', ii: '2', iii: '3', iv: '4', v: '5', vi: '6', vii: '7',
  viii: '8', ix: '9', xi: '11', xii: '12', xiii: '13',
};

function fichas(t) {
  return norm(sinEdicion(t)).split(' ')
    .map((w) => NUMEROS[w] || w)
    .filter((w) => w && !RELLENO.has(w))
    .map((w) => ROMANOS[w] || w);
}

/* Microsoft mezcla el juego con sus añadidos, y colarse en un DLC trae el
   precio de lista del DLC, que es el que decide si el juego se puede
   publicar. */
const NO_ES_EL_JUEGO = /\b(dlc|contenido extra|mejora|complemento|pase de temporada|season pass|add-?on|upgrade|demo|trial|prueba)\b/i;

function mismoJuego(nuestro, suyo) {
  if (NO_ES_EL_JUEGO.test(suyo) && !NO_ES_EL_JUEGO.test(nuestro)) return false;
  const A = fichas(nuestro), B = fichas(suyo);
  if (!A.length || !B.length) return false;
  if (A.slice().sort().join(' ') === B.slice().sort().join(' ')) return true;
  /* "Far Cry 6" y "FARCRY 6": las mismas letras, distinto espaciado. */
  return A.join('') === B.join('');
}

/* Una edición cara no vale por la normal. "TopSpin 2K25" a secas emparejó
   con la "Edición Deluxe" de Microsoft, que cuesta más: sinEdicion() quita
   la palabra de los dos lados, así que para mismoJuego() eran el mismo. El
   daño es doble —enseñas un precio oficial que no es el de tu juego, y como
   es más alto, la regla que impide vender por encima de la tienda se relaja
   justo donde debería apretar—. Si lo nuestro es la normal, la suya también
   tiene que serlo. Al revés no se mira: cuando sí vendemos una edición
   especial, Microsoft la nombra de mil maneras ("Ultimate" es "Edición
   digital definitiva") y exigir la palabra exacta dejaría fuera aciertos. */
const EDICION_CARA = /\b(deluxe|ultimate|premium|gold|complete|completa|definitive|definitiva|collector|coleccionista|goty|legendary|legendaria|anniversary|aniversario)\b/;

function edicionQueNoEs(nuestroTitulo, nuestraEdicion, suyo) {
  const ed = norm(nuestraEdicion || '');
  const somosNormales = !ed || ed === 'standard' || ed === 'estandar';
  const suyoNorm = norm(suyo);
  if (somosNormales) {
    if (EDICION_CARA.test(norm(nuestroTitulo))) return false;
    return EDICION_CARA.test(suyoNorm);
  }
  /* Y al revés. "NBA 2K25: Tournament Edition" emparejaba con la "NBA 2K25
     Edición Estándar" de Microsoft, que cuesta menos: sinEdicion() quita la
     palabra de los dos lados y para mismoJuego() eran iguales. Comparar una
     edición cara contra el precio de la normal la obliga a bajar de un
     precio que no es el suyo, y acaba escondida sin motivo. Cuando la suya
     dice "estándar" con todas las letras, no es la nuestra.

     Solo se mira esa palabra, no la ausencia de la nuestra: Microsoft
     nombra las ediciones especiales de mil maneras —"Ultimate" es "Edición
     digital definitiva"— y exigir la palabra exacta tiraría aciertos. */
  return /\b(estandar|standard)\b/.test(suyoNorm);
}

/* El buscador de Microsoft es caprichoso: "Battlefield" devuelve diez juegos
   pero "Battlefield 6" devuelve cero. Se prueba de lo más preciso a lo más
   general y se elige el que más se parezca. */
function consultas(titulo) {
  const base = sinEdicion(titulo);
  const palabras = base.split(/\s+/).filter(Boolean);
  const salida = [titulo, base, palabras.slice(0, 2).join(' '), palabras[0]];
  return salida.filter((v, i, a) => v && v.length >= 3 && a.indexOf(v) === i);
}

async function buscarEnMicrosoft(titulo, edicion) {
  if (!titulo) return null;
  let mejor = null, score = 0;
  for (const intento of consultas(titulo)) {
    try {
      const r = await json(MS_CATALOGO + 'productFamilies/autosuggest?market=MX&languages=es-MX&productFamilyNames=Games&query=' + encodeURIComponent(intento.slice(0, 60)));
      for (const grupo of r.Results || []) {
        for (const c of grupo.Products || []) {
          /* La ficha de PC ("... Enhanced (PC)") puntúa más alto que la de
             Xbox porque su título es más corto, y la de Xbox pierde por el
             sufijo largo "(Xbox One y Xbox Series X|S)". Esta función busca
             la ficha de Xbox: la de PC se salta y el sufijo de plataforma no
             se cuenta al comparar. 2026-12-05, auditoría de faltantes. */
          if (/\(PC\)/i.test(c.Title)) continue;
          const tituloXbox = String(c.Title)
            .replace(/\([^)]*(xbox|pc|windows)[^)]*\)/gi, ' ')
            .replace(/\s+para\s+xbox\b.*$/i, '')
            .replace(/\s+/g, ' ').trim();
          if (!mismoJuego(titulo, tituloXbox)) continue;
          if (edicionQueNoEs(titulo, edicion, tituloXbox)) continue;
          /* La edición ("Standard Edition") tampoco se cuenta al puntuar:
             si no, la ficha combinada One+Series pierde contra la de solo
             Series, que no tiene precio. */
          let s = parecido(titulo, sinEdicion(tituloXbox));
          /* Entre "Diablo IV Deluxe" y "Diablo IV Standard" hay que quedarse
             con la que estamos vendiendo, que es la que cuesta lo mismo. */
          const ed = String(edicion || '').toLowerCase();
          if (ed && ed !== 'standard' && norm(c.Title).includes(norm(ed))) s += 0.15;
          if (s > score) { score = s; mejor = c; }
        }
      }
      if (score >= 0.75) break;
    } catch (e) { /* se prueba la siguiente */ }
  }
  if (!mejor || score < 0.45) return null;
  return { id: mejor.ProductId, titulo: mejor.Title, parecido: Number(score.toFixed(2)) };
}

/* ───────── Puerta 2: validar la ingesta contra Microsoft Store ─────────
 *
 * validarIngesta(mapa, filas, preciosMS, opciones) -> { mapa, rechazados, pendientes }
 *
 *   mapa:      el Map que devuelve agrupar() (slug -> { titulo, edicion,
 *              plataforma, costoBase, ... }). El mapa de entrada no se
 *              modifica: se devuelve un mapa nuevo solo con lo admitido, y
 *              cada entrada admitida lleva ms_id, precio_lista (cuando se
 *              conoce) y la plataforma ya corregida.
 *   filas:     las filas de vg_xbox_games que el cron ya leyó
 *              ({ slug, ms_id, status }). Sin ellas todo se trata como nuevo.
 *   preciosMS: lo que devolvió preciosDeMicrosoft() para los ms_id guardados
 *              (precios + __gen + __fallidos). Sin él, cada slug costaría una
 *              búsqueda; pásalo siempre.
 *   opciones:  { limite = 120, concurrencia = 8 }.
 *
 * Qué decide, por slug del mapa:
 *   · Fila ACTIVA en la tienda: pasa tal cual. Su etiqueta la manda el SQL de
 *     corrección, no el barrido: el cron no reescribe `platform` al cambiar
 *     precios, así que un juego activo ya corregido no se toca. (La puerta 1
 *     ya lo sacó del mapa si su título delata otra plataforma, y entonces el
 *     cron lo esconde solo: al no estar en el mapa, cae en "ya no está en
 *     Kinguin".)
 *   · NUEVO o ESCONDIDO: hay que probar que existe ficha One/Series.
 *       - Tiene ms_id guardado y Microsoft lo devolvió en esta corrida
 *         (precio o generación): la ficha existe, sin buscar nada. Se admite,
 *         se corrige la plataforma con su generación y se le pegan ms_id y
 *         precio de lista para el alta.
 *       - Si no: se busca con buscarEnMicrosoft() (el mismo autosuggest que
 *         ya usa el cron para las fichas que faltan). Si hay ficha, se admite
 *         con ms_id, precio de lista y plataforma corregida (un solo lote de
 *         preciosDeMicrosoft para todos los hallados). Si no hay ficha, se
 *         RECHAZA: sin ficha One/Series en la Store, el producto no entra.
 *       - Si se acaba el cupo de búsquedas (limite) o Microsoft no contestó
 *         al leer precios (__fallidos > 0): PENDIENTE. No se admite sin probar
 *         y no se rechaza por un fallo ajeno: se reintenta en la próxima
 *         corrida. Un pendiente nunca revive ni se da de alta esta corrida.
 *
 * Fail-closed por producto, nunca por corrida: un rechazo, un pendiente o un
 * error en un juego solo afecta a ese juego. La función no lanza por un
 * producto (buscarEnMicrosoft ya devuelve null ante cualquier fallo suyo);
 * si algo catastrófico la hiciera lanzar, el cron responde 502 sin escribir
 * nada, como ya hace con bajarCatalogo().
 *
 * Costo: 0 llamadas nuevas para los slugs con ms_id ya verificado (se reusa
 * preciosMS, que el cron ya descargó). Solo cuestan las búsquedas de los
 * slugs nuevos o escondidos sin ficha verificada: 1 buscarEnMicrosoft por
 * slug (hasta 4 consultas de autosuggest, normalmente 1–2) + 1 lote de
 * preciosDeMicrosoft por cada 20 hallados. Con limite 120 son ~180 consultas
 * a concurrencia 8, unos segundos. El cron ya gasta 60 búsquedas en fichas de
 * filas activas; son poblaciones distintas, no se duplica trabajo.
 *
 * La lista de rechazados junta las dos puertas (título + sin ficha) con
 * { slug, titulo, motivo, ofertas }. El cron la enseña en su resumen; con
 * ?ensayo=1 se ve sin escribir nada. */
async function validarIngesta(mapa, filas, preciosMS, opciones) {
  const opts = opciones || {};
  const limite = Math.max(0, Number(opts.limite || 120));
  const concurrencia = Math.max(1, Number(opts.concurrencia || 8));
  /* LOTE VERIFICADO (?solo=, 2026-12-12): slugs verificados a mano
     (ms_id, Poster oficial y precio Xbox directo). Solo afecta a este
     modo; sin solo, la puerta 2 se comporta como siempre. */
  const soloLote = new Set(opts.solo || []);
  const precios = preciosMS || {};
  const gens = precios.__gen || {};
  /* Si la lectura de precios de Microsoft ya falló en bloques, la Store
     puede estar caída: lo no probado se APLAZA (pendientes, se reintenta
     mañana), no se rechaza. Sin este guarda, una caída de Microsoft
     rechazaría en bloque todos los juegos nuevos de la corrida. */
  const msCaido = (precios.__fallidos || 0) > 0;

  const porSlug = new Map();
  for (const f of filas || []) if (f && f.slug) porSlug.set(f.slug, f);

  const admitidos = new Map();
  const rechazados = (mapa.rechazados || []).slice();
  const pendientes = [];
  const porBuscar = [];

  for (const [slug, o] of mapa) {
    const f = porSlug.get(slug);
    if (f && f.status !== 'hidden') { admitidos.set(slug, o); continue; }
    if (soloLote.size && !soloLote.has(slug)) {
      /* Fuera del lote: el endpoint lo poda con ?solo=; no gastar
         búsquedas ni cupo limite en slugs que no se van a procesar. */
      admitidos.set(slug, o); continue;
    }
    if (soloLote.size && o.ms_id) {
      /* Ficha probada a mano: el ms_id del payload verificado manda,
         sin búsqueda por título (el autosuggest no empareja indies
         oscuros y rechazaba altas ya verificadas). El precio de lista
         del payload se respeta; si Microsoft lo devolvió hoy para ese
         ms_id, manda el de hoy. */
      if (precios[o.ms_id]) o.precio_lista = precios[o.ms_id];
      o.plataforma = plataformaPorGeneracion(gens[o.ms_id], o.plataforma);
      admitidos.set(slug, o); continue;
    }
    /* Nuevo o escondido: hay que probar que existe ficha One/Series. */
    const idMS = f && f.ms_id;
    if (idMS && (precios[idMS] || gens[idMS])) {
      o.ms_id = idMS;
      if (precios[idMS]) o.precio_lista = precios[idMS];
      o.plataforma = plataformaPorGeneracion(gens[idMS], o.plataforma);
      admitidos.set(slug, o);
    } else {
      porBuscar.push({ slug, o });
    }
  }

  /* Cupo de búsquedas por corrida: lo que no quepa se aplaza, no se admite
     sin probar. */
  const aBuscar = porBuscar.slice(0, limite);
  for (const item of porBuscar.slice(limite)) {
    pendientes.push({ slug: item.slug, titulo: item.o.titulo, motivo: 'sin validar: se acabó el cupo de búsquedas de esta corrida', ofertas: item.o.ofertas || 1 });
  }

  const hallados = new Map();
  await enTanda(aBuscar, concurrencia, async (item) => {
    /* buscarEnMicrosoft ya se traga sus propios errores y devuelve null:
       null aquí es "sin ficha", no un fallo de la corrida. */
    let m = null;
    try { m = await buscarEnMicrosoft(item.o.titulo, item.o.edicion); } catch (e) { m = null; }
    if (m && m.id) hallados.set(item.slug, m);
  });

  /* Un solo lote para los hallados: precio de lista y generación, con la
     misma consulta que ya usa el cron. Si este lote falla, la ficha ya está
     probada por el autosuggest: se admite con ms_id pero sin precio de lista
     ni corrección de plataforma. */
  const idsHallados = [...hallados.values()].map((m) => m.id);
  let mas = {};
  if (idsHallados.length) {
    try { mas = await preciosDeMicrosoft(idsHallados); } catch (e) { mas = {}; }
  }
  const masGens = (mas && mas.__gen) || {};

  for (const item of aBuscar) {
    const m = hallados.get(item.slug);
    if (!m) {
      if (msCaido) {
        pendientes.push({ slug: item.slug, titulo: item.o.titulo, motivo: 'Microsoft no contestó al buscar la ficha; se reintenta mañana', ofertas: item.o.ofertas || 1 });
      } else {
        rechazados.push({ slug: item.slug, titulo: item.o.titulo, motivo: 'sin ficha One/Series en Microsoft Store', ofertas: item.o.ofertas || 1 });
      }
      continue;
    }
    item.o.ms_id = m.id;
    if (mas[m.id]) item.o.precio_lista = mas[m.id];
    item.o.plataforma = plataformaPorGeneracion(masGens[m.id] || gens[m.id], item.o.plataforma);
    admitidos.set(item.slug, item.o);
  }

  admitidos.rechazados = rechazados;
  admitidos.pendientes = pendientes;
  return { mapa: admitidos, rechazados, pendientes };
}

/* Busca un juego suelto por nombre. Para el botón de "precio de ahora". */
async function buscarUno(frase) {
  const j = await json(LIB + 'phrase=' + encodeURIComponent(frase) + '&platforms=10,20&size=100');
  return (j._embedded && j._embedded.products) || [];
}

/* ───────── Supabase por REST, sin librerías ───────── */
function supa(ruta, opciones) {
  const url = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '') + '/rest/v1/' + ruta;
  const key = process.env.SUPABASE_SERVICE_KEY || '';
  const cab = Object.assign({
    apikey: key,
    Authorization: 'Bearer ' + key,
    'Content-Type': 'application/json',
  }, (opciones && opciones.headers) || {});
  return fetch(url, Object.assign({}, opciones, { headers: cab })).then(async (r) => {
    const t = await r.text();
    if (!r.ok) throw new Error('Supabase ' + r.status + ': ' + t.slice(0, 160));
    return t ? JSON.parse(t) : null;
  });
}

/* ¿Quien llama es el administrador? Se le pregunta a la propia base con el
   token de sesión de quien hace la llamada: si is_admin() dice que sí, es que
   sí. Aquí no se guarda ninguna contraseña ni se confía en el navegador. */
const limpia = (v) => String(v == null ? '' : v).trim().replace(/^["']|["']$/g, '');
const tieneRaros = (v) => /[^\x20-\x7E]/.test(String(v || ''));

async function esAdmin(req) {
  const auth = req.headers.authorization || '';
  const token = limpia(auth.replace(/^Bearer\s+/i, ''));
  if (!token) {
    return { ok: false, motivo: 'El navegador no mandó tu sesión. Sal del panel y vuelve a entrar.' };
  }

  /* La llave del portero. Antes solo se miraba SUPABASE_ANON_KEY, y si esa
     variable faltaba en Vercel, Supabase rechazaba la llamada y la función
     te tomaba por desconocido aunque tu sesión fuera buena. Sirve igual la
     service_role: quien decide el rol es el token de arriba, no ésta.

     Y se limpian: un valor pegado con espacios o con un salto de línea al
     final rompe la llamada entera, y el error que salía —"no se pudo hablar
     con Supabase"— no decía por dónde. */
  const anon = limpia(process.env.SUPABASE_ANON_KEY);
  const servicio = limpia(process.env.SUPABASE_SERVICE_KEY);
  const clave = anon || servicio;
  if (!clave) {
    return { ok: false, motivo: 'A Vercel le faltan SUPABASE_ANON_KEY y SUPABASE_SERVICE_KEY.' };
  }

  /* Una llave con un carácter raro —comillas curvas, un guion largo, un
     acento -- hace que la llamada ni salga. Se dice cuál es la mala para no
     tener que adivinar. */
  const malas = [];
  if (anon && tieneRaros(anon)) malas.push('SUPABASE_ANON_KEY');
  if (servicio && tieneRaros(servicio)) malas.push('SUPABASE_SERVICE_KEY');
  if (tieneRaros(token)) malas.push('tu sesión del navegador');
  if (malas.length) {
    return {
      ok: false,
      motivo: 'Hay caracteres raros en ' + malas.join(' y ') + '. Suele pasar al pegar el valor con comillas o espacios: bórrala en Vercel y pégala de nuevo, sin comillas.',
    };
  }

  const url = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '') + '/rest/v1/rpc/is_admin';
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { apikey: clave, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (!r.ok) {
      const detalle = (await r.text()).slice(0, 120);
      return { ok: false, motivo: 'Supabase rechazó la sesión (' + r.status + '). ' + detalle };
    }
    if ((await r.json()) === true) return { ok: true };
    return { ok: false, motivo: 'Tu usuario existe pero no tiene is_admin en vg_users.' };
  } catch (e) {
    return { ok: false, motivo: 'No se pudo hablar con Supabase: ' + String(e.message).slice(0, 220) };
  }
}


/* ───────── Kinguin ESA oficial (13 dic 2026) ─────────
 * El endpoint público de arriba (kinguin.net/services/library) bloquea las
 * IP de centro de datos de Vercel con HTTP 403: por eso «Revisar precios de
 * hoy» en el panel siempre fallaba aunque Miguel ya tiene tienda ESA.
 * Esta ruta usa la API oficial para tiendas externas (gateway.kinguin.net)
 * con la llave en la variable de entorno KINGUIN_ESA_API_KEY de Vercel.
 * Es el espejo en JS de vessel-precios/esa/esa_repaso.py (agrupar): mismos
 * filtros (cuenta/acceso, prepaid, India, <1 EUR, beta/demo, moneda de
 * juego y llaves misteriosas, DLC suelto), edición derivada del título y
 * mapeo título->slug exacto de la tienda cuando el título coincide único.
 * Devuelve el mismo Map que agrupar() para no tocar el resto del cron. */
const EXCLUIR_PERMANENTES = new Set([
  'wwe-2k24-deluxe-edition-deluxe',
  'the-golf-club-2019-featuring-pga-tour-standard',
  'wwe-2k18-standard',
  'final-fantasy-xiv-online-complete-collector-s-edition-complete-collector-s',
  'wwe-2k23-deluxe-edition-deluxe',
  'star-wars-episode-i-racer-standard',
  'spintires-mudrunner-standard',
  'tom-clancy-s-the-division-season-pass-standard',
]);
const REGION_INDIA_ESA = new Set([16, 145]);
const GENEROS_ESA = {
  Action: 'Acción', Adventure: 'Aventura', Strategy: 'Estrategia', RPG: 'RPG',
  MMO: 'MMO', Racing: 'Carreras', Sport: 'Deportes', FPS: 'Shooter',
  Simulation: 'Simulación', Indie: 'Indie', Casual: 'Casual', Puzzle: 'Puzzle',
  'Open World': 'Mundo abierto', Horror: 'Terror', Platformer: 'Plataformas',
  'Story rich': 'Historia', Fighting: 'Lucha', 'Hack and Slash': 'Hack and slash',
  'Co-op': 'Cooperativo', 'Third-Person Shooter': 'Shooter', Survival: 'Supervivencia',
  'Visual Novel': 'Novela visual', 'Point & click': 'Aventura', Anime: 'Anime',
  Fantasy: 'Fantasía',
};
const EDICIONES_ESA = [
  'Digital Deluxe', 'Super Deluxe', 'Cross-Gen Deluxe', 'Cross-Gen Digital',
  "Complete Collector's", "Collector's", "Spacer's Choice", "Director's Cut",
  'Game of the Year', 'GOTY', 'Deluxe', 'Ultimate', 'Gold', 'Complete',
  'Definitive', 'Enhanced', 'Special', 'Premium', 'Legendary', 'Elite',
  'Platinum', 'Anniversary', 'Extended', 'Essentials', 'Digital',
  'Cross-Gen', 'Console', 'Supporter', 'Standard',
];

function derivarEdicionESA(titulo) {
  const t = String(titulo || '').trim();
  if (/\b(Game of the Year|G\.?O\.?T\.?Y\.?)\s*(Edition)?\s*$/i.test(t)) return 'GOTY';
  for (const ed of EDICIONES_ESA) {
    const re = new RegExp('\\b' + ed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s+(Edition|Bundle)\\s*$', 'i');
    if (re.test(t)) return ed;
  }
  let m = t.match(/[-:]\s*([A-Za-z][A-Za-z' ]{1,30}?)\s+Edition\s*$/);
  if (m && m[1].trim().split(/\s+/).length <= 3) {
    return m[1].trim().replace(/\b\w/g, (c) => c.toUpperCase());
  }
  m = t.match(/\b([A-Z][a-z]+(?:\s[A-Z][a-z]+){0,2})\s+Edition\s*$/);
  if (m) return m[1].trim();
  if (/\bCross-Gen\b/i.test(t)) return 'Cross-Gen';
  return 'Standard';
}

function regionESA(p) {
  const lim = String(p.regionalLimitations || '').trim();
  const excluidos = p.countryLimitation || [];
  if (['REGION FREE', 'REST OF THE WORLD', 'GLOBAL'].indexOf(lim.toUpperCase()) >= 0 || !excluidos.length) return 'Global';
  if (excluidos.indexOf('MX') < 0 && ['AMERICAS', 'LATAM'].indexOf(lim.toUpperCase()) >= 0) return 'Latam';
  const mapa = {
    Argentina: 'Argentina', 'Turkey (Türkiye)': 'Turquía', Brazil: 'Brasil',
    'United States': 'Estados Unidos', 'United Kingdom': 'Reino Unido',
    Canada: 'Canadá', Australia: 'Australia', Germany: 'Alemania',
  };
  if (mapa[lim]) return mapa[lim];
  if (lim.toUpperCase().indexOf('EUROPE') >= 0) return 'Europa';
  return 'Otra región';
}

function plataformaESA(p) {
  const nombre = p.name || '';
  const one = /xbox\s*one/i.test(nombre);
  const series = /xbox\s*series/i.test(nombre);
  if (one && series) return 'Xbox One / Series';
  if (series) return 'Xbox Series';
  if (one) return 'Xbox One';
  return String(p.platform || '').indexOf('Series') >= 0 ? 'Xbox Series' : 'Xbox One';
}

function normalizarTituloESA(t) {
  return String(t || '').toLowerCase().normalize('NFD')
    .replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

async function bajarCatalogoESA(tipoCambio, filasTienda) {
  const llave = String(process.env.KINGUIN_ESA_API_KEY || '').trim();
  if (!llave) {
    const e = new Error('Falta la llave de la API de Kinguin en Vercel (variable KINGUIN_ESA_API_KEY). ' +
      'Sin ella no se pueden revisar los precios de hoy; no se cambió ningún precio.');
    e.codigo = 'falta_llave_esa';
    throw e;
  }
  const BASE = 'https://gateway.kinguin.net/esa/api/v2/products';
  async function esaGet(platform, page) {
    const url = BASE + '?limit=100&page=' + page + '&platform=' + encodeURIComponent(platform);
    const r = await fetch(url, { headers: { 'X-Api-Key': llave, accept: 'application/json' } });
    if (!r.ok) throw new Error('ESA HTTP ' + r.status + ' en ' + platform + ' página ' + page);
    return r.json();
  }

  const productos = [];
  const vistos = new Set();
  const fallos = [];
  for (const platform of ['Xbox One', 'Xbox Series X|S']) {
    const primera = await esaGet(platform, 1);
    const total = (primera.page && primera.page.totalElements) || 0;
    const paginas = (primera.page && primera.page.totalPages) || 1;
    const lote = ((primera._embedded || {}).products || []).slice();
    const resto = await enTanda(
      Array.from({ length: Math.max(0, paginas - 1) }, (_, i) => i + 2), 12,
      async (pg) => ((await esaGet(platform, pg))._embedded || {}).products || []);
    for (const l of resto) {
      if (l) lote.push.apply(lote, l);
      else fallos.push(platform + ': página sin respuesta');
    }
    if (lote.length < total) fallos.push(platform + ': bajaron ' + lote.length + ' de ' + total);
    for (const p of lote) {
      if (!p || vistos.has(p.productId)) continue;
      vistos.add(p.productId);
      productos.push(p);
    }
  }
  if (fallos.length) {
    const e = new Error('No se pudo bajar el catálogo de la API de Kinguin (' + fallos[0] +
      (fallos.length > 1 ? ' · +' + (fallos.length - 1) + ' fallos más' : '') + ')');
    e.codigo = 'kinguin_no_disponible';
    throw e;
  }

  // Título normalizado -> fila de la tienda (solo si es único), como el .py.
  const porTitulo = new Map();
  for (const f of filasTienda || []) {
    const k = normalizarTituloESA(f.title);
    if (!porTitulo.has(k)) porTitulo.set(k, []);
    porTitulo.get(k).push(f);
  }
  for (const [k, v] of porTitulo) {
    if (v.length === 1) porTitulo.set(k, v[0]); else porTitulo.delete(k);
  }

  const mapa = new Map();
  const rechazados = [];
  const rechazadosPorSlug = new Map();
  const filtros = { cuentaAccess: 0, prepaid: 0, india: 0, menor1eur: 0, betaDemo: 0, monedaMystery: 0, dlcSuelto: 0 };
  function anotarRechazo(p, motivo) {
    const titulo = tituloLimpio(p.name);
    if (titulo.length < 3) return;
    const slug = slugDe(titulo, derivarEdicionESA(titulo));
    const previo = rechazadosPorSlug.get(slug);
    if (previo) { previo.ofertas++; return; }
    const r = { slug, titulo, motivo, ofertas: 1 };
    rechazadosPorSlug.set(slug, r);
    rechazados.push(r);
  }

  for (const p of productos) {
    const nombre = p.name || '';
    const motivoRechazo = tituloRechazado(nombre);
    if (motivoRechazo) { anotarRechazo(p, motivoRechazo); continue; }
    if (/\b(Account|Access)\b/i.test(nombre)) { filtros.cuentaAccess++; continue; }
    const tags = (p.tags || []).map((t) => String(t).toLowerCase());
    if (tags.indexOf('prepaid') >= 0 || /game pass|subscription card|xbox live gold/i.test(nombre)) { filtros.prepaid++; continue; }
    if (REGION_INDIA_ESA.has(p.regionId)) { filtros.india++; continue; }
    if ((p.price || 0) < 1) { filtros.menor1eur++; continue; }
    if (/beta|early access|\bdemo\b/i.test(nombre)) { filtros.betaDemo++; continue; }
    if (/\b(FUT|FIFA|FC) Points\b|Apex Coins|\bV-?Bucks\b|\bCOD ?Points\b|mystery (key|box)|random (key|game)/i.test(nombre)) { filtros.monedaMystery++; continue; }
    const titulo = tituloLimpio(nombre);
    if (titulo.length < 3) continue;
    if (tags.indexOf('dlc') >= 0 && tags.indexOf('base') < 0 && !porTitulo.has(normalizarTituloESA(titulo))) { filtros.dlcSuelto++; continue; }

    const fila = porTitulo.get(normalizarTituloESA(titulo));
    const edicion = fila ? (fila.edicion || 'Standard') : derivarEdicionESA(titulo);
    const slug = fila ? fila.slug : slugDe(titulo, edicion);
    const costoBase = (p.price || 0) * tipoCambio;
    const generos = [];
    for (const g of p.genres || []) {
      const es = GENEROS_ESA[g];
      if (es && generos.indexOf(es) < 0) generos.push(es);
    }
    const portada = ((p.images || {}).cover || {}).url || '';
    const url = p.kinguinId
      ? 'https://www.kinguin.net/category/' + p.kinguinId
      : 'https://www.kinguin.net/listing?phrase=' + encodeURIComponent(nombre) + '&platforms=10,20&hideUnavailable=1&active=1';
    const previo = mapa.get(slug);
    if (!previo) {
      mapa.set(slug, {
        slug, titulo: fila ? fila.title : titulo, edicion, costoBase, ofertas: 1,
        generos, region: regionESA(p), url, plataforma: plataformaESA(p),
        // Portada solo para altas: en filas existentes no se propone tocar
        // la imagen (guardia de portadas verificadas).
        portada: fila ? '' : portada,
      });
    } else {
      previo.ofertas++;
      for (const g of generos) if (previo.generos.indexOf(g) < 0) previo.generos.push(g);
      if (costoBase < previo.costoBase) {
        previo.costoBase = costoBase;
        previo.region = regionESA(p);
        previo.url = url;
        if (portada && !fila) previo.portada = portada;
      }
    }
  }
  mapa.rechazados = rechazados;
  return { mapa, totalProductos: productos.length, filtros };
}

module.exports = {
  CFG, GANANCIA_FIJA_250, BARATOS_MIGUEL, ganancia, redondear, precioDeVenta, slugDe,
  tipoDeCambio, agrupar, bajarCatalogo, bajarCatalogoESA, EXCLUIR_PERMANENTES, buscarUno, enTanda,
  preciosDeMicrosoft, buscarEnMicrosoft, supa, esAdmin,
  tituloRechazado, generacionesDeMicrosoft, plataformaPorGeneracion, validarIngesta,
};
