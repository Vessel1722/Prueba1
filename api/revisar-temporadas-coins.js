/* GET /api/revisar-temporadas-coins
 *
 * Revisa una vez al día si alguna moneda de COINS se quedó sin
 * temporada vigente y, solo si confirma una temporada nueva con
 * confianza alta (nombre + fecha de inicio), la inserta en
 * vg_coins_temporadas. Si no puede confirmar, NO inventa nada: deja
 * una marca en vg_coins_revision para que Miguel lo revise a mano.
 *
 * Lo llama SOLO el cron de Vercel (diario 14:00 UTC = 06:00 Tijuana)
 * o Miguel a mano. Autenticación: Authorization: Bearer <CRON_SECRET>
 * o ?secret=<CRON_SECRET>. Sin secreto válido responde 401 y no
 * hace nada. Vercel envía el Bearer automáticamente en las llamadas
 * del cron cuando CRON_SECRET existe como variable de entorno.
 *
 * ESCRIBE en Supabase, así que usa SUPABASE_SERVICE_KEY (service_role,
 * no pasa por RLS) para leer e insertar. Nunca usa la clave anon aquí.
 *
 * Variables de entorno en Vercel (proyecto vessel-games):
 *   SUPABASE_URL, SUPABASE_SERVICE_KEY, CRON_SECRET
 *
 * HONESTIDAD DEL DISEÑO (2026-12-05, fuentes verificadas a mano):
 * la detección automática desde páginas web es frágil por naturaleza:
 * los sitios cambian de diseño, cargan contenido con JS o publican
 * la temporada nueva semanas antes de que empiece. Por eso cada
 * detector exige un patrón CLARO y una fecha de inicio, y ante la
 * mínima duda marca "revisar" en vez de insertar. Qué se puede
 * detectar de verdad, por juego:
 *
 *   free_fire — SÍ, fiable. freefireinfo.in publica cada mes un
 *     artículo "(Mes) (Año) Booyah Pass Season N: (Nombre)" y su
 *     portada lo lista. El mes y el año vienen en el título, así
 *     que inicio = día 1 de ese mes y fin = último día del mes.
 *     Solo se acepta el artículo del mes EN CURSO (los artículos
 *     se publican con meses de antelación; un artículo de enero
 *     visto en diciembre NO es la temporada de diciembre).
 *     La imagen se intenta sacar del og:image del artículo; si no
 *     se puede, se inserta con imagen NULL (la tienda muestra la
 *     baldosa con símbolo) y no se bloquea la inserción.
 *
 *   warzone — PARCIAL. callofduty.com/blog responde y lista los
 *     artículos con su slug en la URL. Se acepta solo un artículo
 *     de anuncio (slug con "season-N", con "warzone" o
 *     "modern-warfare", SIN "mobile", SIN "patch-notes" y SIN
 *     "reloaded", que es mitad de temporada, no temporada nueva)
 *     con N mayor que la temporada guardada, Y se exige además
 *     que el cuerpo del artículo diga explícitamente cuándo
 *     empieza ("Season N arrives/begins <Month> <day>"). Sin esa
 *     fecha explícita, marca "revisar". El fin queda NULL
 *     (desconocido hasta que se anuncie la siguiente).
 *
 *   fortnite — PARCIAL / RARO. fortnite-api.com/v2/news/br responde
 *     JSON (está en el connect-src del CSP). Se acepta solo un MOTD
 *     que anuncie un capítulo/temporada nuevo CON nombre extraíble
 *     ("Chapter N Season M" o "Season M: Nombre") Y una fecha de
 *     inicio explícita en su texto ("begins/starts ... <Month>
 *     <day>"). Los MOTD de Epic casi nunca traen fecha explícita
 *     (el actual dice solo "A New Era Begins Now"), así que en la
 *     práctica Fortnite casi siempre caerá en "revisar". Eso es
 *     deliberado: mejor una marca que una fecha inventada.
 *
 *   halo — NO. halowaypoint.com/news responde, pero la lista de
 *     noticias se sirve con JS: el HTML que llega por fetch no
 *     trae los artículos, así que no hay nada fiable que parsear.
 *     Cuando expire la operación vigente, siempre marca "revisar".
 *
 *   roblox — NO, por diseño. Roblox no tiene una temporada única:
 *     es una plataforma con eventos distintos por juego. Cuando
 *     expire diciembre, siempre marca "revisar" y Miguel elige el
 *     evento del mes a mano.
 *
 * La tienda lee vg_coins_temporadas y muestra sola la fila cuya
 * [inicio, fin] cubre hoy (fin NULL = sin fin). Mientras una fila
 * cubra hoy, este endpoint no toca ese juego.
 *
 * Seguridad anti-duplicados: antes de insertar una temporada se
 * comprueba que no exista ya una fila con el mismo juego, temporada
 * e inicio; antes de dejar una marca de "revisar" se comprueba que
 * no haya ya una marca sin revisar para ese juego (para no
 * llenar la tabla con una marca por día).
 */

const SUPA_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPA_SERVICE = process.env.SUPABASE_SERVICE_KEY || '';
const CRON_SECRET = process.env.CRON_SECRET || '';

/* Los 5 juegos de COINS, en el mismo orden que la tienda. */
const JUEGOS = ['free_fire', 'warzone', 'fortnite', 'halo', 'roblox'];

const MESES_EN = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};
const MESES_ES = {
  enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6,
  julio: 7, agosto: 8, septiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
};
const NOMBRES_MES_EN = Object.keys(MESES_EN);

/* ── Fechas (todo en hora de Tijuana, como la tienda) ─────────────── */

function hoyISO() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

function aFecha(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function aISO(fecha) {
  const y = fecha.getFullYear();
  const m = String(fecha.getMonth() + 1).padStart(2, '0');
  const d = String(fecha.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function sumarDias(iso, n) {
  const f = aFecha(iso);
  f.setDate(f.getDate() + n);
  return aISO(f);
}

function ultimoDiaMes(y, m) {
  return new Date(y, m, 0).getDate(); // m en 1..12; día 0 = último del mes m
}

function cubreHoy(fila, hoy) {
  if (!fila || fila.inicio > hoy) return false;
  return !fila.fin || fila.fin >= hoy;
}

function numeroTemporada(texto) {
  const m = String(texto || '').match(/(\d+)/);
  return m ? Number(m[1]) : 0;
}

/* ── HTTP con timeout ─────────────────────────────────────────────── */

async function fetchConTimeout(url, ms, opciones) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, {
      ...opciones,
      signal: ctrl.signal,
      headers: {
        /* Algunos sitios bloquean el UA por defecto de fetch. */
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
        ...(opciones && opciones.headers ? opciones.headers : {}),
      },
    });
    return r;
  } finally {
    clearTimeout(t);
  }
}

function quitarTags(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function ogImage(html) {
  const m = String(html || '').match(
    /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
  ) || String(html || '').match(
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i,
  );
  const url = m ? m[1].trim() : '';
  return /^https?:\/\//i.test(url) ? url : null;
}

/* ── Supabase REST (service_role: lee y escribe sin pasar por RLS) ── */

async function supaRest(ruta, opciones) {
  const r = await fetchConTimeout(SUPA_URL + '/rest/v1/' + ruta, 10000, {
    ...opciones,
    headers: {
      apikey: SUPA_SERVICE,
      Authorization: 'Bearer ' + SUPA_SERVICE,
      'Content-Type': 'application/json',
      ...(opciones && opciones.headers ? opciones.headers : {}),
    },
  });
  if (!r.ok) {
    const cuerpo = await r.text().catch(() => '');
    throw new Error('Supabase HTTP ' + r.status + (cuerpo ? ': ' + cuerpo.slice(0, 200) : ''));
  }
  return r.json();
}

async function leerTemporadas() {
  const filas = await supaRest(
    'vg_coins_temporadas?select=*&activo=eq.true&order=inicio.desc',
  );
  if (!Array.isArray(filas)) throw new Error('Supabase devolvió algo que no es una lista');
  return filas;
}

async function existeTemporada(juego, temporada, inicio) {
  const filas = await supaRest(
    'vg_coins_temporadas?select=id&juego=eq.' + encodeURIComponent(juego) +
    '&temporada=eq.' + encodeURIComponent(temporada) +
    '&inicio=eq.' + encodeURIComponent(inicio),
  );
  return Array.isArray(filas) && filas.length > 0;
}

async function insertarTemporada(d) {
  const filas = await supaRest('vg_coins_temporadas', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({
      juego: d.juego,
      temporada: d.temporada,
      etiqueta: d.etiqueta || d.temporada,
      imagen: d.imagen || null,
      inicio: d.inicio,
      fin: d.fin || null,
      activo: true,
    }),
  });
  if (!Array.isArray(filas) || !filas.length) throw new Error('la inserción no devolvió la fila');
  return filas[0];
}

async function hayMarcaAbierta(juego) {
  const filas = await supaRest(
    'vg_coins_revision?select=id&juego=eq.' + encodeURIComponent(juego) + '&revisado=eq.false',
  );
  return Array.isArray(filas) && filas.length > 0;
}

async function marcarRevision(juego, motivo) {
  if (await hayMarcaAbierta(juego)) return { ya_existe: true };
  const filas = await supaRest('vg_coins_revision', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ juego, motivo, revisado: false }),
  });
  return { ya_existe: false, id: Array.isArray(filas) && filas[0] ? filas[0].id : null };
}

/* ── Detectores: devuelven { ok: true, datos } o { ok: false, motivo } ── */

/* FREE FIRE — patrón confirmado 2026-12-05 en freefireinfo.in:
 * portada lista "(Mes) (Año) Booyah Pass Season N: (Nombre)".
 * Se exige que mes+año sean el mes EN CURSO: los artículos se
 * publican con meses de antelación y un artículo futuro no es la
 * temporada vigente. Inicio = día 1, fin = último día de ese mes. */
function parsearBooyahPass(textoPlano, hoy) {
  const [yHoy, mHoy] = hoy.split('-').map(Number);
  const re = new RegExp(
    '(' + NOMBRES_MES_EN.join('|') + ')\\s+(\\d{4})\\s+Booyah Pass Season\\s+(\\d+)\\s*:\\s*([^<]{1,80})',
    'gi',
  );
  let m;
  while ((m = re.exec(textoPlano)) !== null) {
    const mes = MESES_EN[m[1].toLowerCase()];
    const y = Number(m[2]);
    if (mes !== mHoy || y !== yHoy) continue; // artículo de otro mes: no es la temporada de hoy
    let nombre = (m[4] || '').split(/\s+by\s+/i)[0].trim();
    nombre = nombre.replace(/\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s*\d{0,4}.*$/i, '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9 .&'’\-!]{1,60}$/.test(nombre)) {
      return { ok: false, motivo: 'el artículo del Booyah Pass del mes trae un nombre que no se pudo leer limpio: "' + nombre.slice(0, 60) + '"' };
    }
    const inicio = `${y}-${String(mes).padStart(2, '0')}-01`;
    const fin = `${y}-${String(mes).padStart(2, '0')}-${String(ultimoDiaMes(y, mes)).padStart(2, '0')}`;
    return {
      ok: true,
      datos: {
        juego: 'free_fire',
        temporada: nombre,
        etiqueta: 'Temporada · ' + nombre,
        imagen: null,
        inicio,
        fin,
      },
      numero: Number(m[3]),
    };
  }
  return { ok: false, motivo: 'freefireinfo.in no lista el Booyah Pass del mes en curso' };
}

async function detectarFreeFire(hoy) {
  try {
    const r = await fetchConTimeout('https://freefireinfo.in/', 8000);
    if (!r.ok) return { ok: false, motivo: 'freefireinfo.in respondió HTTP ' + r.status };
    const html = await r.text();
    const res = parsearBooyahPass(quitarTags(html), hoy);
    if (!res.ok) return res;
    /* Imagen, mejor esfuerzo: el enlace del artículo envuelve el título
     * en la portada; de ahí se saca su og:image. Si algo falla, la
     * temporada se inserta igual con imagen NULL (la tienda muestra
     * la baldosa con símbolo). */
    try {
      const idx = html.indexOf('Booyah Pass Season ' + res.numero);
      if (idx > 0) {
        const ventana = html.slice(Math.max(0, idx - 2000), idx);
        const enlaces = [...ventana.matchAll(/href="([^"]+)"/gi)].map((x) => x[1]);
        const art = enlaces.reverse().find((u) => /booyah-pass/i.test(u));
        if (art) {
          const rp = await fetchConTimeout(art.startsWith('http') ? art : 'https://freefireinfo.in' + art, 8000);
          if (rp.ok) res.datos.imagen = ogImage(await rp.text());
        }
      }
    } catch (e) { /* imagen opcional: se queda en NULL */ }
    return res;
  } catch (e) {
    return { ok: false, motivo: 'no se pudo leer freefireinfo.in (' + (e && e.name === 'AbortError' ? 'timeout' : String(e.message || e)).slice(0, 120) + ')' };
  }
}

/* WARZONE — patrón confirmado 2026-12-05 en callofduty.com/blog:
 * la portada lista artículos con su URL /blog/AAAA/MM/slug. Un anuncio
 * de temporada nueva tiene slug con "season-N" + "warzone" o
 * "modern-warfare", sin "mobile", sin "patch-notes" y sin "reloaded".
 * Además el cuerpo del artículo debe decir cuándo empieza
 * ("Season N arrives/begins <Month> <day>"); sin esa fecha, revisar. */
function parsearWarzoneBlog(html, temporadaGuardada) {
  const guardada = numeroTemporada(temporadaGuardada);
  const enlaces = [...String(html || '').matchAll(/href="(https:\/\/www\.callofduty\.com\/blog\/(\d{4})\/(\d{2})\/([^"]+))"/gi)];
  let mejor = null;
  for (const e of enlaces) {
    const slug = (e[4] || '').toLowerCase();
    if (!/season-\d+/.test(slug)) continue;
    if (!/warzone|modern-warfare/.test(slug)) continue;
    if (/mobile|patch-notes|reloaded/.test(slug)) continue; // mitad de temporada o notas, no temporada nueva
    const n = Number((slug.match(/season-(\d+)/) || [])[1] || 0);
    if (n > guardada && (!mejor || n > mejor.numero)) {
      mejor = { numero: n, url: e[1], y: Number(e[2]), m: Number(e[3]) };
    }
  }
  if (!mejor) {
    return { ok: false, motivo: 'callofduty.com/blog no anuncia una temporada de Warzone mayor que la guardada (Temporada ' + guardada + ')' };
  }
  return { ok: true, candidato: mejor };
}

function parsearFechaInicioWarzone(textoPlano, numero, hoy) {
  const meses = NOMBRES_MES_EN.join('|');
  /* Primero: "Season N ... arrives/begins <Mes> <día>" en la misma frase. */
  const re1 = new RegExp(
    'Season\\s+' + numero + '[^.\\n]{0,160}?(?:arrives|begins|launches|starts|kicks off|drops)\\s+(?:on\\s+)?(' + meses + ')\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?',
    'i',
  );
  /* Si no, cualquier "arrives/begins <Mes> <día>" del artículo. */
  const re2 = new RegExp(
    '(?:arrives|begins|launches|starts|kicks off)\\s+(?:on\\s+)?(' + meses + ')\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?',
    'i',
  );
  const m = textoPlano.match(re1) || textoPlano.match(re2);
  if (!m) return null;
  const mes = MESES_EN[m[1].toLowerCase()];
  const dia = Number(m[2]);
  const y = m[3] ? Number(m[3]) : Number(hoy.slice(0, 4));
  if (dia < 1 || dia > 31) return null;
  return `${y}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
}

async function detectarWarzone(hoy, temporadaGuardada) {
  try {
    const r = await fetchConTimeout('https://www.callofduty.com/blog', 8000);
    if (!r.ok) return { ok: false, motivo: 'callofduty.com/blog respondió HTTP ' + r.status };
    const html = await r.text();
    const cand = parsearWarzoneBlog(html, temporadaGuardada);
    if (!cand.ok) return cand;
    const rp = await fetchConTimeout(cand.candidato.url, 8000);
    if (!rp.ok) return { ok: false, motivo: 'el artículo de la Temporada ' + cand.candidato.numero + ' respondió HTTP ' + rp.status + ' (sin fecha de inicio confirmada)' };
    const htmlPost = await rp.text();
    const texto = quitarTags(htmlPost);
    const inicio = parsearFechaInicioWarzone(texto, cand.candidato.numero, hoy);
    if (!inicio) {
      return { ok: false, motivo: 'la Temporada ' + cand.candidato.numero + ' está anunciada pero el artículo no dice una fecha de inicio clara' };
    }
    /* La fecha debe ser cercana a hoy: ni muy pasada ni muy futura,
     * o es otro anuncio (p. ej. un avance de la siguiente temporada). */
    if (inicio < sumarDias(hoy, -45) || inicio > sumarDias(hoy, 90)) {
      return { ok: false, motivo: 'la fecha de inicio leída (' + inicio + ') no encaja con hoy (' + hoy + '); posible lectura errónea' };
    }
    const juegoTxt = (texto.match(/Modern Warfare \d+/i) || texto.match(/Black Ops \d+/i) || ['Warzone'])[0];
    return {
      ok: true,
      datos: {
        juego: 'warzone',
        temporada: 'Temporada ' + cand.candidato.numero + ' · ' + juegoTxt,
        etiqueta: 'Temporada ' + cand.candidato.numero + ' · ' + juegoTxt,
        imagen: ogImage(htmlPost),
        inicio,
        fin: null, // el fin se conoce cuando se anuncia la siguiente
      },
    };
  } catch (e) {
    return { ok: false, motivo: 'no se pudo leer callofduty.com (' + (e && e.name === 'AbortError' ? 'timeout' : String(e.message || e)).slice(0, 120) + ')' };
  }
}

/* FORTNITE — fortnite-api.com/v2/news/br (JSON, en el connect-src del
 * CSP). Solo se acepta un MOTD que anuncie capítulo/temporada nuevo
 * CON nombre extraíble Y fecha de inicio explícita en su texto. Los
 * MOTD de Epic casi nunca traen fecha (el actual dice solo "A New Era
 * Begins Now"), así que lo normal es que esto caiga en "revisar". */
function parsearFortniteNews(json, hoy) {
  if (!json || !json.data || !Array.isArray(json.data.motds)) {
    return { ok: false, motivo: 'fortnite-api.com devolvió un JSON sin motds' };
  }
  const fechaFeed = String(json.data.date || '').slice(0, 10) || hoy;
  const meses = [...NOMBRES_MES_EN, ...Object.keys(MESES_ES)].join('|');
  const reFecha = new RegExp(
    '(?:begins|starts|arrives|launches|kicks off|comienza|empieza|inicia|llega|ya est[aá] disponible)\\s+(?:on\\s+|el\\s+)?(' + meses + ')\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?',
    'i',
  );
  for (const motd of json.data.motds) {
    const combinado = ((motd.title || '') + ' ' + (motd.body || '')).replace(/\s+/g, ' ').trim();
    const mNombre = combinado.match(/Chapter\s*\d+\s*Season\s*\d+/i)
      || combinado.match(/Cap[ií]tulo\s*\d+\s*Temporada\s*\d+/i)
      || combinado.match(/Season\s*\d+\s*[:–—-]\s*([A-Za-z0-9][A-Za-z0-9 .&'’\-!]{1,60})/i)
      || combinado.match(/(?:New Season|Nueva temporada|New Chapter|Nuevo cap[ií]tulo)\s*[:–—-]?\s*([A-Za-z0-9][A-Za-z0-9 .&'’\-!]{1,60})?/i);
    if (!mNombre) continue;
    const mFecha = combinado.match(reFecha);
    if (!mFecha) {
      return { ok: false, motivo: 'fortnite-api.com anuncia temporada nueva ("' + (motd.title || '').slice(0, 60) + '") pero sin fecha de inicio explícita' };
    }
    const mesClave = mFecha[1].toLowerCase();
    const mes = MESES_EN[mesClave] || MESES_ES[mesClave];
    const dia = Number(mFecha[2]);
    let y = mFecha[3] ? Number(mFecha[3]) : Number(fechaFeed.slice(0, 4));
    let inicio = `${y}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
    if (inicio < sumarDias(fechaFeed, -14)) inicio = `${y + 1}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
    if (inicio < sumarDias(hoy, -14) || inicio > sumarDias(hoy, 30)) {
      return { ok: false, motivo: 'la fecha de inicio leída de Fortnite (' + inicio + ') no encaja con hoy (' + hoy + ')' };
    }
    const nombre = (mNombre[1] || mNombre[0] || '').trim();
    return {
      ok: true,
      datos: {
        juego: 'fortnite',
        temporada: nombre,
        etiqueta: nombre,
        imagen: motd.image || null,
        inicio,
        fin: null,
      },
    };
  }
  return { ok: false, motivo: 'fortnite-api.com no anuncia una temporada nueva con nombre y fecha' };
}

async function detectarFortnite(hoy) {
  try {
    const r = await fetchConTimeout('https://fortnite-api.com/v2/news/br', 8000, {
      headers: { Accept: 'application/json' },
    });
    if (!r.ok) return { ok: false, motivo: 'fortnite-api.com respondió HTTP ' + r.status };
    return parsearFortniteNews(await r.json(), hoy);
  } catch (e) {
    return { ok: false, motivo: 'no se pudo leer fortnite-api.com (' + (e && e.name === 'AbortError' ? 'timeout' : String(e.message || e)).slice(0, 120) + ')' };
  }
}

/* HALO y ROBLOX no tienen detector fiable por HTTP (ver cabecera):
 * siempre caen en "revisar" cuando su temporada expira. */
const DETECTORES_SIN_FUENTE = {
  halo: 'halowaypoint.com sirve su lista de noticias con JavaScript y no expone las operaciones en una API pública; revisar a mano qué operación sigue',
  roblox: 'Roblox no tiene una temporada única (plataforma con eventos por juego); elegir el evento del mes a mano',
};

async function detectar(juego, hoy, temporadaGuardada) {
  if (juego === 'free_fire') return detectarFreeFire(hoy);
  if (juego === 'warzone') return detectarWarzone(hoy, temporadaGuardada);
  if (juego === 'fortnite') return detectarFortnite(hoy);
  return { ok: false, motivo: DETECTORES_SIN_FUENTE[juego] || 'sin fuente fiable' };
}

/* ── Autenticación del cron ───────────────────────────────────────── */

function secretoValido(req) {
  if (!CRON_SECRET) return false;
  const auth = String((req.headers && req.headers.authorization) || '');
  if (auth.startsWith('Bearer ')) {
    const dado = auth.slice('Bearer '.length).trim();
    if (dado.length === CRON_SECRET.length) {
      let diff = 0;
      for (let i = 0; i < dado.length; i++) diff |= dado.charCodeAt(i) ^ CRON_SECRET.charCodeAt(i);
      if (diff === 0) return true;
    }
  }
  const q = req.query && req.query.secret;
  return typeof q === 'string' && q.length > 0 && q === CRON_SECRET;
}

/* ── Handler ──────────────────────────────────────────────────────── */

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method !== 'GET') {
    return res.status(405).json({ ok: false, error: 'solo GET' });
  }
  if (!CRON_SECRET) {
    return res.status(500).json({ ok: false, error: 'CRON_SECRET no configurado en Vercel; el endpoint no acepta llamadas sin secreto' });
  }
  if (!secretoValido(req)) {
    return res.status(401).json({ ok: false, error: 'sin secreto válido (Authorization: Bearer <CRON_SECRET> o ?secret=<CRON_SECRET>)' });
  }
  if (!SUPA_URL || !SUPA_SERVICE) {
    return res.status(500).json({ ok: false, error: 'sin variables de Supabase (SUPABASE_URL / SUPABASE_SERVICE_KEY)' });
  }

  const hoy = hoyISO();
  let filas;
  try {
    filas = await leerTemporadas();
  } catch (e) {
    return res.status(500).json({ ok: false, error: 'no se pudo leer Supabase: ' + String(e.message || e).slice(0, 200), fecha: hoy, resultados: [] });
  }

  const resultados = [];
  for (const juego of JUEGOS) {
    const delJuego = filas.filter((f) => f.juego === juego);
    const vigente = delJuego.find((f) => cubreHoy(f, hoy));
    if (vigente) {
      resultados.push({
        juego,
        estado: 'vigente',
        temporada_actual: vigente.temporada,
        accion: 'nada: la temporada vigente cubre hoy (' + vigente.inicio + ' a ' + (vigente.fin || 'sin fin') + ')',
      });
      continue;
    }
    const guardada = delJuego.length ? delJuego[0].temporada : '';
    const det = await detectar(juego, hoy, guardada);
    if (!det.ok) {
      let marca = 'no se pudo dejar la marca';
      try {
        const m = await marcarRevision(juego, det.motivo);
        marca = m.ya_existe ? 'ya había una marca sin revisar: no se duplicó' : 'marca dejada en vg_coins_revision';
      } catch (e) {
        marca = 'ERROR al dejar la marca en vg_coins_revision: ' + String(e.message || e).slice(0, 120);
      }
      resultados.push({
        juego,
        estado: 'revisar',
        temporada_actual: guardada || null,
        accion: 'sin inserción; ' + marca,
        detalle: det.motivo,
      });
      continue;
    }
    /* No insertar dos veces la misma temporada (el cron puede
     * correrse dos veces o solaparse con una inserción manual). */
    try {
      if (await existeTemporada(juego, det.datos.temporada, det.datos.inicio)) {
        resultados.push({
          juego,
          estado: 'vigente',
          temporada_actual: det.datos.temporada,
          accion: 'ya existía esa temporada con ese inicio: no se duplicó',
        });
        continue;
      }
      const ins = await insertarTemporada(det.datos);
      resultados.push({
        juego,
        estado: 'insertada',
        temporada_actual: det.datos.temporada,
        accion: 'temporada nueva insertada en vg_coins_temporadas',
        insertada: {
          temporada: ins.temporada, etiqueta: ins.etiqueta,
          imagen: ins.imagen, inicio: ins.inicio, fin: ins.fin,
        },
      });
    } catch (e) {
      let marca = '';
      try {
        const m = await marcarRevision(juego, 'la detección confirmó "' + det.datos.temporada + '" (' + det.datos.inicio + ') pero falló la inserción: ' + String(e.message || e).slice(0, 120));
        marca = m.ya_existe ? ' (ya había una marca sin revisar)' : ' (marca dejada en vg_coins_revision)';
      } catch (_) { /* la marca también falló: queda en el reporte */ }
      resultados.push({
        juego,
        estado: 'revisar',
        temporada_actual: guardada || null,
        accion: 'ERROR al insertar la temporada confirmada' + marca,
        detalle: String(e.message || e).slice(0, 200),
      });
    }
  }

  return res.status(200).json({ ok: true, fecha: hoy, resultados });
}

module.exports = handler;

/* Exportados solo para pruebas en seco (node, sin desplegar):
 * los parseadores puros se pueden probar con texto de muestra. */
module.exports._internos = {
  hoyISO, aISO, sumarDias, ultimoDiaMes, cubreHoy, numeroTemporada,
  parsearBooyahPass, parsearWarzoneBlog, parsearFechaInicioWarzone,
  parsearFortniteNews, quitarTags, ogImage,
};
