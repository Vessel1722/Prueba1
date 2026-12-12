/* POST /api/repaso-catalogo
 *
 * Repaso de precios Xbox One/Series con el catálogo de Kinguin que trae el
 * cliente, en vez de bajarlo desde Vercel. Es el mismo repaso que
 * api/cron-precios.js, con la misma lógica, los mismos topes y la misma
 * forma de escribir — solo cambia de dónde sale el catálogo.
 *
 * POR QUÉ EXISTE: Kinguin bloquea el fetch desde Vercel/Node con HTTP 403
 * (IP de centro de datos + huella de fetch). Su API sí responde desde un
 * navegador real (el Chrome de Miguel y el navegador de la nube). Así que
 * la descarga corre en un navegador y el resultado se le manda a este
 * endpoint, que hace el resto en Vercel (Microsoft Store sí responde
 * desde Vercel, y Supabase también).
 *
 * CÓMO SE LLAMA (ver vessel-precios/kinguin-consola-post.js):
 *   POST /api/repaso-catalogo?ensayo=1   -> no escribe nada, devuelve el resumen
 *   POST /api/repaso-catalogo            -> aplica los cambios, como el cron
 *   Header: Authorization: Bearer <token de admin de Supabase>
 *           o Bearer <CRON_SECRET> (trabajo automático, sin sesión)
 *   Body JSON: { fecha, tipoCambio, totalProductos, fallos, juegos, rechazados }
 *     fecha:          "2026-12-05" (fecha del catálogo, la del navegador)
 *     tipoCambio:     EUR->MXN que dio Kinguin; si falta, respaldo 20.310158
 *     totalProductos: nº de productos crudos únicos descargados (~19.882)
 *     fallos:         [] si la descarga fue limpia; si trae algo, se aborta
 *     juegos:         catálogo YA AGRUPADO por slug (ver abajo), ~4.655 entradas
 *     rechazados:     los de la puerta 1 (título) que sacó agrupar()
 *
 * DECISIÓN DE TAMAÑO (medido 2026-12-04 con el catálogo real):
 *   Vercel limita el body de una función a 4,5 MB (413 si se pasa; el
 *   opt-in a 20 MiB exige plan Pro + memoria 4 GB, que este proyecto no
 *   tiene). El catálogo crudo son 23,4 MB de JSON (2,6 MB en gzip, pero
 *   Vercel no descomprime el body por nosotros y no se puede confiar en
 *   que el límite cuente los bytes comprimidos). Por banda tampoco sirve:
 *   la banda 0-200 € trae sola ~13.000 productos / ~16 MB.
 *   En cambio, el catálogo AGRUPADO por slug (lo que devuelve agrupar():
 *   slug, titulo, edicion, costoBase, ofertas, generos, region, url,
 *   plataforma, portada) son 4.655 juegos y 2,34 MB de JSON — cabe en un
 *   solo POST, sin tabla de staging, sin subir a Blob/Storage y sin
 *   estado entre llamadas. El agrupado lo hace el script de consola en el
 *   navegador, con las mismas funciones de api/_precios.js copiadas
 *   tal cual (slugDe, tituloLimpio, tituloRechazado, generosDe, regionDe,
 *   urlDeKinguin, agrupar); si esas funciones cambian, hay que cambiarlas
 *   en los dos sitios, como ya pasa con vessel-precios/nucleo.mjs.
 *   El servidor NO vuelve a agrupar: reconstruye el Map desde `juegos`
 *   y sigue con el resto del cron tal cual (precios Microsoft, fichas,
 *   validación de ingesta, cálculo de cambios, topes, escritura).
 *
 * DIFERENCIA CON EL CRON EN VIVO (documentada, a propósito):
 *   api/cron-precios.js en vivo (parche 2026-12-04) NO llama a
 *   validarIngesta(): sus altas entran sin comprobar ficha One/Series.
 *   Este endpoint SÍ la llama (límite 120, como el ensayo del 4 dic),
 *   así que sus altas son las 101 validadas del ensayo, no las ~2.869
 *   sin validar. Es más estricto y más seguro; si algún día el cron en
 *   vivo recupera validarIngesta, los dos volverán a coincidir.
 *   Con ?validar=0 se salta la puerta 2 (por si el minuto de Vercel
 *   aprieta: son hasta 120 búsquedas a Microsoft).
 *
 * SEGURIDAD: solo admin (P.esAdmin, igual que cron-precios.js) o Bearer
 * CRON_SECRET. Sin token válido, 403 y no se lee ni el body.
 * FAIL-CLOSED: si el catálogo viene incompleto (pocos productos/juegos)
 * o con fallos de descarga, se responde 502 SIN escribir nada.
 *
 * NO desplegar sin revisar: este archivo vive solo en
 * ~/workspace/admin-fix-upload/api/ hasta que se apruebe su subida.
 */
const P = require('./_precios');

const TOPE_ESCRITURAS = 300;   // cambios de precio por corrida, para no pasarse del minuto
const TOPE_ALTAS = 200;        // altas por corrida; el resto entra al día siguiente
/* La corrida diaria comparte el minuto que da Vercel con los precios, así
   que ahí se reparan de poco en poco. Pidiendo solo portadas no compite con
   nada y caben todas de una: hoy hay 538 por arreglar. */
const TOPE_PORTADAS = 250;
const TOPE_PORTADAS_SOLAS = 800;
/* La migración al Poster no compite con los precios: en una corrida caben
   los 1.633 que cambian (medido en la simulación del 2026-12-11). */
const TOPE_POSTERS = 2000;

    /* GUARDA ANTI-REVERSIÓN DE PORTADAS — auditoría de imágenes 2026-12-10:
   71 portadas verificadas con el Poster oficial de xbox.com (UPDATE de
   `image` en Supabase vg_xbox_games). Varias comparten su portada
   correcta con un juego hermano, así que la regla de "carátulas
   cruzadas" de abajo las revertiría a la portada Kinguin en el repaso
   siguiente. Estos slugs NUNCA entran a cambios.portada: el repaso no
   toca su `image`. Solo protege la portada; precios, status, altas y
   RLS no se tocan. NO usar ?excluir= para esto: eso congelaría también sus precios. */
const PORTADAS_PROTEGIDAS = new Set([
'age-of-empires-ii-definitive-edition-definitive',
'arcade-game-series-dig-dug-standard',
'asterix-obelix-xxl-3-the-crystal-menhir-standard',
'baldur-s-gate-and-baldur-s-gate-ii-enhanced-editions-enhanced',
'borderlands-game-of-the-year-edition-goty',
'crash-team-racing-nitro-fueled-nitros-oxide-edition-nitros-oxide',
'crash-team-racing-nitro-fueled-standard',
'dead-island-retro-revenge-standard',
'dead-island-retro-revenge-xbox-standard',
'diablo-3-eternal-collection-standard',
'diablo-iii-eternal-collection-eternal-collection',
'dragon-ball-xenoverse-2-row-standard',
'dragon-ball-xenoverse-2-standard',
'dragon-ball-xenoverse-season-pass-standard',
'dying-light-the-following-enhanced-edition-enhanced',
'dying-light-the-following-enhanced-edition-uncut-enhanced',
'ethan-meteor-hunter-standard',
'fallout-4-goty-edition-goty',
'fallout-76-standard',
'for-honor-gold-edition-gold',
'for-honor-year-8-gold-edition-gold',
'gear-club-unlimited-2-ultimate-edition-ultimate',
'ghostwire-tokyo-deluxe-deluxe',
'ghostwire-tokyo-deluxe-edition-deluxe',
'hasbro-family-fun-pack-conquest-edition-standard',
'hasbro-family-fun-pack-super-edition-super',
'hell-let-loose-pl-standard',
'how-to-survive-2-standard',
'just-dance-2024-edition-2024',
'lego-batman-3-beyond-gotham-standard',
'marvel-vs-capcom-infinite-standard-edition-standard',
'metal-hellsinger-standard',
'microsoft-flight-simulator-40th-anniversary-standard',
'minecraft-deluxe-collection-2-deluxe',
'minecraft-legends-deluxe-edition-standard',
'minecraft-standard',
'motogp-18-standard',
'motogp-21-standard',
'moving-out-deluxe-edition-deluxe',
'mxgp-pro-standard',
'nba-live-19-the-one-edition-the-one',
'necromunda-underhive-wars-standard',
'need-for-speed-deluxe-edition-deluxe',
'need-for-speed-standard',
'planet-zoo-console-edition-console',
'plants-vs-zombies-garden-warfare-2-standard',
'prison-architect-standard',
'resident-evil-7-biohazard-gold-edition-gold',
'risk-of-rain-standard',
'romancing-saga-3-standard',
'screamer-uk-standard',
'sea-of-stars-standard',
'spintires-mudrunner-standard',
'star-wars-battlefront-ultimate-edition-ultimate',
'star-wars-squadrons-standard',
'super-retro-charge-bundle-standard',
'surviving-mars-digital-deluxe-edition-deluxe',
'sword-art-online-fatal-bullet-standard',
'tales-of-arise-cross-gen-bundle-standard',
'the-crew-2-special-edition-special',
'the-king-of-fighters-xv-standard',
'tiny-tina-s-assault-on-dragon-keep-a-wonderlands-one-shot-adventure-assault-on-dragon-keep',
'tiny-tina-s-wonderlands-next-level-edition-next-level',
'tom-clancy-s-the-division-definitive-edition-definitive',
'tom-clancy-s-the-division-definitive-edition-uk-definitive',
'tony-hawk-s-pro-skater-1-2-cross-gen-deluxe-bundle-cross-gen-deluxe',
'twin-mirror-standard',
'valkyria-chronicles-4-xbox-standard',
'warface-breakout-standard',
'warhammer-40-000-space-marine-2-gold-edition-gold',
'werewolf-the-apocalypse-earthblood-champion-of-gaia-edition-champion-of-gaia'
]);

    /* POSTERS_REVISION_121 — PASO 2 (2026-12-11): 121 slugs que NUNCA
       entran a la migración en masa al Poster (ni a la protección de
       reparación de abajo): 84 con ms_id erróneo (apunta a otro producto)
       + 37 mismo juego, otra edición/colección/año (decide Miguel).
       Fuente: mapa-msid-poster.json (estados ms_id_erroneo y
       revision_edicion); lista legible en lista-121-revision.md.
       Sin estos, el Poster sería el de otro juego o de otra edición. */
const POSTERS_REVISION_121 = new Set([
'assassin-s-creed-3-remastered-standard',
'assassin-s-creed-antiquity-pack-standard',
'assassin-s-creed-iii-remastered-standard',
'assassin-s-creed-legendary-collection-standard',
'assassin-s-creed-mirage-standard',
'assassin-s-creed-mythology-pack-standard',
'assassin-s-creed-rogue-remastered-standard',
'assassin-s-creed-the-ezio-collection-standard',
'assassin-s-creed-triple-pack-standard',
'asterix-obelix-xxl-2-standard',
'asterix-obelix-xxl-romastered-standard',
'baldur-s-gate-enhanced-edition-bundle-enhanced',
'black-desert-explorer-edition-standard',
'black-desert-standard',
'black-desert-traveler-edition-standard',
'borderlands-3-super-deluxe-edition-super-deluxe',
'borderlands-standard',
'call-of-duty-advanced-warfare-digital-pro-edition-digital-pro',
'call-of-duty-advanced-warfare-gold-edition-gold',
'call-of-duty-black-ops-6-cross-gen-bundle-cross-gen',
'call-of-duty-black-ops-7-cross-gen-bundle-standard',
'call-of-duty-black-ops-cold-war-standard',
'call-of-duty-ghosts-gold-edition-gold',
'call-of-duty-infinite-warfare-digital-legacy-edition-standard',
'call-of-duty-infinite-warfare-launch-edition-standard',
'call-of-duty-modern-warfare-digital-standard-edition-digital-standard',
'call-of-duty-vanguard-cross-gen-edition-standard',
'cities-skylines-surviving-mars-standard',
'crash-team-racing-nitro-fueled-spyro-game-bundle-standard',
'darkest-dungeon-ancestral-edition-2018-ancestral',
'dead-alliance-standard',
'doom-1993-standard',
'doom-2-standard',
'dragon-ball-xenoverse-1-and-2-bundle-standard',
'dragon-ball-xenoverse-season-pass-standard',
'dying-light-the-following-enhanced-edition-uncut-enhanced',
'ea-sports-college-football-25-deluxe-edition-deluxe',
'ea-sports-college-football-25-standard',
'ea-sports-madden-nfl-25-deluxe-edition-deluxe',
'ea-sports-madden-nfl-25-standard',
'evil-dead-the-game-deluxe-edition-deluxe',
'far-cry-5-gold-edition-gold',
'far-cry-6-deluxe-edition-deluxe',
'far-cry-6-standard',
'far-cry-new-dawn-deluxe-edition-deluxe',
'for-honor-year-8-gold-edition-gold',
'for-honor-year-8-ultimate-edition-ultimate',
'forza-horizon-4-standard-edition-standard',
'forza-horizon-5-standard-edition-standard',
'g-i-joe-operation-blackout-standard',
'hell-let-loose-pl-standard',
'hitman-game-of-the-year-edition-goty',
'hogwarts-legacy-harry-potter-quidditch-champions-deluxe-editions-bundle-standard',
'hotel-a-resort-simulator-lake',
'isonzo-deluxe-edition-deluxe',
'lego-batman-3-beyond-gotham-standard',
'lego-dc-super-villains-standard',
'lego-marvel-collection-standard',
'lego-star-wars-the-force-awakens-standard',
'lords-of-the-fallen-digital-complete-edition-complete',
'mafia-trilogy-standard',
'mass-effect-andromeda-standard-recruit-edition-standard',
'microsoft-flight-simulator-40th-anniversary-standard',
'minecraft-deluxe-collection-2-deluxe',
'minecraft-dungeons-ultimate-edition-ultimate',
'mlb-the-show-22-digital-deluxe-edition-deluxe',
'my-universe-interior-designer-standard',
'nba-live-19-the-one-edition-the-one',
'one-piece-pirate-warriors-4-deluxe-edition-deluxe',
'one-piece-pirate-warriors-4-legendary-edition-legendary',
'outbreak-diamond-collection-diamond-collection',
'outbreak-silver-collection-standard',
'paw-patrol-world-standard',
'planet-zoo-console-edition-console',
'prison-architect-standard',
'ride-standard',
'risk-of-rain-1-2-bundle-xbox-standard',
'rush-a-disney-pixar-adventure-standard',
'screamer-uk-standard',
'sea-of-stars-standard',
'sea-of-thieves-2024-deluxe-edition-deluxe',
'sea-of-thieves-2024-premium-edition-premium',
'sea-of-thieves-2025-deluxe-edition-2025-deluxe',
'sea-of-thieves-2025-premium-edition-2025-premium',
'sea-of-thieves-deluxe-edition-deluxe',
'shadow-warrior-3-standard',
'sniper-elite-iii-standard',
'south-park-the-fractured-but-whole-season-pass-standard',
'south-park-the-stick-of-truth-the-fractured-but-whole-bundle-standard',
'star-trek-prodigy-supernova-standard',
'star-trek-resurgence-standard',
'star-wars-battlefront-ultimate-edition-ultimate',
'star-wars-squadrons-standard',
'street-fighter-6-deluxe-edition-deluxe',
'surviving-mars-digital-deluxe-edition-deluxe',
'tales-of-arise-cross-gen-bundle-standard',
'teenage-mutant-ninja-turtles-splintered-fate-standard',
'test-drive-unlimited-solar-crown-silver-sharps-edition-silver-sharps',
'the-elder-scrolls-online-collection-blackwood-collector-s-edition-standard',
'the-elder-scrolls-online-collection-blackwood-standard',
'the-elder-scrolls-online-collection-high-isle-collector-s-edition-collector-s',
'the-elder-scrolls-online-collection-high-isle-standard',
'the-elder-scrolls-online-collection-necrom-collection-necrom',
'the-elder-scrolls-online-deluxe-collection-necrom-deluxe-collection-necrom',
'the-elder-scrolls-online-greymoor-digital-collector-s-edition-standard',
'the-good-life-2021-standard',
'the-jackbox-party-trilogy-standard',
'the-king-of-fighters-xv-standard',
'the-lego-movie-videogame-standard',
'tom-clancy-s-the-division-definitive-edition-uk-definitive',
'tom-clancy-s-the-division-gold-edition-gold',
'tom-clancy-s-the-division-season-pass-standard',
'train-sim-world-3-deluxe-edition-deluxe',
'ufc-3-standard',
'valkyria-chronicles-4-xbox-standard',
'virtua-fighter-5-r-e-v-o-world-stage-30th-anniversary-edition-30th-anniversary',
'virtua-fighter-5-r-e-v-o-world-stage-standard',
'volgarr-the-viking-standard',
'warface-breakout-standard',
'watch-dogs-xbox-standard',
'world-war-z-aftermath-standard',
]);

    /* POSTERS_MSID_COMPARTIDO — PASO 2 (2026-12-11, muestra visual):
       249 slugs cuyo ms_id lo comparten 2+ filas del catálogo. Un solo
       producto de Xbox no puede ser a la vez dos ediciones: el Poster
       nombra UNA edición y las hermanas saldrían con la edición equivocada
       en el texto (5/29 fallaban en la muestra: Generation Zero, Warhammer
       Chaosbane Slayer, Battlefield 2042 Elite, Rainbow Six Extraction).
       Quedan fuera de la aplicación en masa, para revisión posterior como
       los 121. Fuente: msid-compartido-otra-edicion.json (grupo ms_id > 1;
       el flag de la muestra visual coincide con este conjunto en 97/97). */
const POSTERS_MSID_COMPARTIDO = new Set([
'assassin-s-creed-3-remastered-standard',
'assassin-s-creed-antiquity-pack-standard',
'assassin-s-creed-iii-remastered-standard',
'assassin-s-creed-legendary-collection-standard',
'assassin-s-creed-mirage-standard',
'assassin-s-creed-rogue-remastered-standard',
'assassin-s-creed-shadows-standard',
'assassin-s-creed-triple-pack-standard',
'asterix-obelix-xxl-2-standard',
'asterix-obelix-xxl-collection-standard',
'asterix-obelix-xxl-romastered-standard',
'baldur-s-gate-and-baldur-s-gate-ii-enhanced-editions-enhanced',
'baldur-s-gate-enhanced-edition-bundle-enhanced',
'bassmaster-fishing-2022-deluxe-edition-deluxe',
'bassmaster-fishing-2022-super-deluxe-edition-super-deluxe',
'batman-arkham-knight-premium-edition-premium',
'batman-arkham-knight-season-pass-standard',
'battlefield-2042-cross-gen-bundle-standard',
'battlefield-2042-elite-edition-elite',
'black-desert-explorer-edition-standard',
'black-desert-standard',
'black-desert-traveler-edition-standard',
'borderlands-3-standard',
'borderlands-3-ultimate-edition-ultimate',
'borderlands-standard',
'call-of-duty-advanced-warfare-digital-pro-edition-digital-pro',
'call-of-duty-advanced-warfare-gold-edition-gold',
'call-of-duty-black-ops-4-deluxe-edition-deluxe',
'call-of-duty-black-ops-4-digital-deluxe-deluxe',
'call-of-duty-black-ops-4-standard',
'call-of-duty-black-ops-6-cross-gen-bundle-cross-gen',
'call-of-duty-black-ops-7-cross-gen-bundle-standard',
'call-of-duty-black-ops-cold-war-standard',
'call-of-duty-ghosts-gold-edition-gold',
'call-of-duty-infinite-warfare-digital-legacy-edition-standard',
'call-of-duty-infinite-warfare-launch-edition-standard',
'call-of-duty-modern-warfare-digital-standard-edition-digital-standard',
'call-of-duty-vanguard-cross-gen-edition-standard',
'call-of-duty-wwii-gold-edition-gold',
'catan-console-edition-console',
'catan-console-edition-deluxe-console',
'cities-skylines-remastered-standard',
'cities-skylines-standard',
'cities-skylines-surviving-mars-standard',
'code-vein-digital-deluxe-edition-deluxe',
'code-vein-standard',
'crash-team-racing-nitro-fueled-spyro-game-bundle-standard',
'crash-team-racing-nitro-fueled-standard',
'dark-souls-remastered-jp-standard',
'dark-souls-remastered-standard',
'darq-ultimate-edition-european-union-ultimate',
'darq-ultimate-edition-ultimate',
'dead-alliance-standard',
'dead-island-2-gold-edition-gold',
'dead-island-2-ultimate-edition-ultimate',
'dead-space-remake-standard',
'deadlight-director-s-cut-standard',
'deadlight-director-s-cut-xbox-standard',
'devil-may-cry-4-special-edition-demon-hunter-bundle-special',
'devil-may-cry-4-special-edition-special',
'diablo-3-eternal-collection-standard',
'diablo-iii-eternal-collection-eternal-collection',
'doom-1993-standard',
'doom-2-standard',
'doom-standard',
'dragon-age-inquisition-deluxe-edition-deluxe',
'dragon-age-inquisition-game-of-the-year-edition-goty',
'dragon-ball-xenoverse-1-and-2-bundle-standard',
'dragon-ball-xenoverse-2-row-standard',
'dragon-ball-xenoverse-2-standard',
'dragon-ball-xenoverse-bundle-standard',
'dragon-ball-xenoverse-season-pass-standard',
'dragon-ball-xenoverse-super-bundle-standard',
'dying-light-definitive-edition-definitive',
'dying-light-essentials-edition-essentials',
'dying-light-standard',
'ea-sports-college-football-25-deluxe-edition-deluxe',
'ea-sports-college-football-25-standard',
'ea-sports-madden-nfl-25-deluxe-edition-deluxe',
'ea-sports-madden-nfl-25-standard',
'ea-sports-madden-nfl-26-deluxe-edition-standard',
'ea-sports-madden-nfl-26-standard',
'elite-dangerous-standard',
'elite-dangerous-standard-edition-standard',
'evil-dead-the-game-deluxe-edition-deluxe',
'evil-genius-2-world-domination-deluxe-edition-deluxe',
'far-cry-4-gold-edition-gold',
'far-cry-5-far-cry-new-dawn-deluxe-edition-bundle-deluxe-bundle',
'far-cry-5-gold-edition-gold',
'far-cry-5-standard',
'far-cry-6-deluxe-edition-deluxe',
'far-cry-6-standard',
'far-cry-new-dawn-deluxe-edition-deluxe',
'for-honor-complete-edition-complete',
'for-honor-gold-edition-gold',
'for-honor-standard',
'for-honor-year-8-gold-edition-gold',
'forza-horizon-4-standard-edition-standard',
'forza-horizon-5-standard-edition-standard',
'forza-horizon-6-bonus-dlc-standard',
'gears-5-game-of-the-year-edition-goty',
'gears-5-standard',
'generation-zero-base-warfare-starter-bundle-base-warfare-starter',
'generation-zero-resistance-bundle-standard',
'generation-zero-ultimate-bundle-standard',
'ghostbusters-spirits-unleashed-ecto-edition-ecto',
'ghostbusters-spirits-unleashed-standard',
'ghostwire-tokyo-deluxe-deluxe',
'ghostwire-tokyo-deluxe-edition-deluxe',
'ghostwire-tokyo-jp-standard',
'ghostwire-tokyo-standard',
'hasbro-family-fun-pack-conquest-edition-standard',
'hasbro-family-fun-pack-super-edition-super',
'hitman-game-of-the-year-edition-goty',
'hitman-world-of-assassination-deluxe-edition-deluxe',
'isonzo-collector-s-edition-collector-s',
'isonzo-first-wave-edition-first-wave',
'jurassic-world-evolution-deluxe-bundle-deluxe',
'jurassic-world-evolution-deluxe-edition-deluxe',
'just-cause-4-complete-edition-complete',
'just-cause-4-digital-deluxe-edition-deluxe',
'just-dance-2024-edition-2024',
'just-dance-2024-standard',
'lego-dc-super-villains-standard',
'lego-marvel-collection-standard',
'lego-marvel-super-heroes-standard',
'lost-judgment-deluxe-edition-deluxe',
'lost-judgment-digital-deluxe-edition-deluxe',
'mafia-ii-definitive-edition-definitive',
'mafia-trilogy-standard',
'marvel-s-midnight-suns-enhanced-edition-enhanced',
'marvel-s-midnight-suns-legendary-edition-legendary',
'marvel-vs-capcom-infinite-deluxe-edition-deluxe',
'marvel-vs-capcom-infinite-standard-edition-standard',
'mass-effect-andromeda-standard-recruit-edition-standard',
'mass-effect-legendary-edition-legendary',
'monster-energy-supercross-4-special-edition-special',
'monster-energy-supercross-4-standard',
'monster-energy-supercross-the-official-videogame-3-special-edition-special',
'monster-energy-supercross-the-official-videogame-3-standard',
'mortal-kombat-1-definitive-edition-definitive',
'mortal-kombat-1-standard',
'my-universe-collection-standard',
'my-universe-interior-designer-standard',
'nba-2k26-superstar-edition-pl-superstar',
'nba-2k26-superstar-edition-superstar',
'need-for-speed-deluxe-bundle-standard',
'need-for-speed-standard',
'outbreak-diamond-collection-diamond-collection',
'outbreak-epidemic-definitive-collection-epidemic-definitive-collection',
'outbreak-silver-collection-standard',
'paw-patrol-bundle-standard',
'paw-patrol-world-standard',
'planet-coaster-console-edition-console',
'planet-coaster-premium-edition-premium',
'prince-of-persia-the-lost-crown-deluxe-edition-deluxe',
'prince-of-persia-the-lost-crown-standard',
'red-dead-redemption-2-en-language-only-standard',
'red-dead-redemption-2-standard',
'red-dead-redemption-2-ultimate-edition-ultimate',
'red-dead-redemption-red-dead-redemption-2-bundle-standard',
'remnant-ii-standard',
'remnant-ii-ultimate-edition-ultimate',
'resident-evil-0-biohazard-0-hd-remaster-standard',
'resident-evil-0-standard',
'ride-4-standard',
'ride-standard',
'riders-republic-360-edition-360',
'riders-republic-skate-edition-skate',
'riders-republic-standard',
'risk-of-rain-1-2-bundle-xbox-standard',
'risk-of-rain-2-standard',
'sea-of-thieves-2024-deluxe-edition-deluxe',
'sea-of-thieves-2024-premium-edition-premium',
'sea-of-thieves-2025-deluxe-edition-2025-deluxe',
'sea-of-thieves-2025-premium-edition-2025-premium',
'sea-of-thieves-2026-deluxe-edition-2026-deluxe',
'sea-of-thieves-2026-premium-edition-2026-premium',
'sea-of-thieves-2026-premium-edition-european-union-2026-premium',
'sea-of-thieves-deluxe-edition-deluxe',
'shadow-warrior-2-standard',
'shadow-warrior-3-standard',
'sniper-elite-4-deluxe-edition-deluxe',
'sniper-elite-4-digital-deluxe-edition-deluxe',
'sniper-elite-5-standard',
'sniper-elite-iii-standard',
'sonic-frontiers-digital-deluxe-deluxe',
'sonic-frontiers-digital-deluxe-edition-deluxe',
'soul-hackers-2-digital-deluxe-edition-digital-deluxe',
'soul-hackers-2-digital-deluxe-edition-european-union-digital-deluxe',
'soulcalibur-vi-deluxe-edition-deluxe',
'soulcalibur-vi-standard',
'south-park-the-fractured-but-whole-season-pass-standard',
'south-park-the-stick-of-truth-the-fractured-but-whole-bundle-standard',
'star-trek-prodigy-supernova-standard',
'star-trek-resurgence-standard',
'star-wars-battlefront-ii-celebration-edition-celebration',
'star-wars-battlefront-ultimate-edition-ultimate',
'star-wars-jedi-survivor-standard',
'star-wars-outlaws-deluxe-edition-deluxe',
'star-wars-outlaws-ultimate-edition-ultimate',
'star-wars-squadrons-standard',
'sword-art-online-fatal-bullet-complete-edition-complete',
'sword-art-online-fatal-bullet-standard',
'test-drive-unlimited-solar-crown-silver-sharps-edition-silver-sharps',
'test-drive-unlimited-solar-crown-silver-streets-edition-european-union-silver-streets',
'the-elder-scrolls-online-collection-blackwood-collector-s-edition-standard',
'the-elder-scrolls-online-collection-blackwood-standard',
'the-elder-scrolls-online-collection-high-isle-collector-s-edition-collector-s',
'the-elder-scrolls-online-collection-high-isle-standard',
'the-elder-scrolls-online-collection-necrom-collection-necrom',
'the-elder-scrolls-online-deluxe-collection-necrom-deluxe-collection-necrom',
'the-elder-scrolls-online-greymoor-digital-collector-s-edition-standard',
'the-game-of-life-2-deluxe-life-bundle-deluxe-life',
'the-game-of-life-2-standard',
'the-lego-movie-2-videogame-standard',
'the-lego-movie-videogame-standard',
'ticket-to-ride-deluxe-edition-deluxe',
'ticket-to-ride-standard',
'tom-clancy-s-rainbow-six-extraction-deluxe-edition-deluxe',
'tom-clancy-s-rainbow-six-extraction-united-bundle-standard',
'tom-clancy-s-the-division-2-gold-edition-gold',
'tom-clancy-s-the-division-2-warlords-of-new-york-edition-warlords-of-new-york',
'tom-clancy-s-the-division-2-warlords-of-new-york-ultimate-edition-ultimate',
'tom-clancy-s-the-division-gold-edition-gold',
'tony-hawk-s-pro-skater-3-4-deluxe-edition-upgrade-dlc-deluxe-upgrade',
'tony-hawk-s-pro-skater-3-4-digital-deluxe-edition-digital-deluxe',
'train-sim-world-3-deluxe-edition-deluxe',
'train-sim-world-6-deluxe-edition-deluxe',
'train-sim-world-6-usa-edition-european-union-usa',
'train-sim-world-6-usa-edition-usa',
'ufc-3-standard',
'ufc-4-standard',
'virtua-fighter-5-r-e-v-o-world-stage-30th-anniversary-edition-30th-anniversary',
'virtua-fighter-5-r-e-v-o-world-stage-standard',
'warhammer-chaosbane-magnus-edition-magnus',
'warhammer-chaosbane-slayer-edition-slayer',
'watch-dogs-2-standard',
'watch-dogs-complete-edition-complete',
'watch-dogs-complete-edition-en-language-only-complete',
'watch-dogs-xbox-standard',
'who-wants-to-be-a-millionaire-complete-edition-complete',
'who-wants-to-be-a-millionaire-standard',
'wolfenstein-the-old-blood-row-standard',
'wolfenstein-the-old-blood-standard',
'wrc-10-fia-world-rally-championship-deluxe-edition-deluxe',
'wrc-10-fia-world-rally-championship-standard',
'wrc-9-fia-world-rally-championship-deluxe-edition-deluxe',
'wrc-9-fia-world-rally-championship-standard',
]);

    /* ── Posters oficiales de Xbox (PASO 2) ──
       La ficha de Microsoft (displaycatalog, la misma que ya usa
       preciosDeMicrosoft) trae Images[] con ImagePurpose Poster. Regla de
       la decisión Poster-vs-BoxArt: Poster siempre, nunca BoxArt; con el
       sufijo ?w=480&h=480&format=jpg el CDN devuelve 320x480 (2:3 intacto,
       medido). Sin Poster NO se escribe nada: ni Poster vacío ni BoxArt
       (las 2 filas sin poster_url quedan con su BoxArt actual, correcto). */
    function posterEsperado(url) {
      const base = String(url || '').split('?')[0];
      return base ? base + '?w=480&h=480&format=jpg' : '';
    }
    async function postersDeMicrosoft(ids) {
      const porId = {};
      let fallidos = 0;
      const limpios = [...new Set((ids || []).filter(Boolean))];
      const bloques = [];
      for (let i = 0; i < limpios.length; i += 20) bloques.push(limpios.slice(i, i + 20));
      await P.enTanda(bloques, 8, async (bloque) => {
        let r = null;
        for (let intento = 0; intento < 3 && !r; intento++) {
          try {
            const resp = await fetch('https://displaycatalog.mp.microsoft.com/v7.0/products?bigIds=' + bloque.join(',') + '&market=MX&languages=es-MX&MS-CV=DGU1mcuYo0WMMp%2BF.1');
            if (!resp.ok) throw new Error('HTTP ' + resp.status);
            r = await resp.json();
          } catch (e) {
            if (intento === 2) { fallidos++; return; }
            await new Promise((ok) => setTimeout(ok, 400 * (intento + 1)));
          }
        }
        if (!r) { fallidos++; return; }
        for (const prod of r.Products || []) {
          const imgs = Array.isArray(prod.Images) ? prod.Images : [];
          const poster = imgs.find((im) => im && im.ImagePurpose === 'Poster' && im.Uri);
          if (!poster) continue;
          const uri = String(poster.Uri);
          porId[prod.ProductId] = posterEsperado(uri.startsWith('//') ? 'https:' + uri : uri);
        }
      });
      return { porId, fallidos };
    }

/* 390 juegos de la tienda no tienen ficha de Microsoft guardada, y sin ella
   no hay contra qué comparar: se publican sin la red que impide venderlos más
   caros que la tienda oficial. Se buscan de poco en poco, que buscar un
   título son hasta cuatro consultas y el minuto de Vercel es para todos. */
const TOPE_FICHAS = 60;
/* El precio oficial solo se guardaba cuando el juego cambiaba de precio.
   Los que no cambiaban se quedaban con el hueco vacío para siempre, y ése
   es justo el número que decide si el juego se puede publicar: 29 se
   estaban vendiendo por encima de la tienda de Xbox por esto. Ahora se
   guarda aunque no cambie nada más. */
const TOPE_LISTA = 500;
const CONCURRENCIA_PAGINAS = 10;
const CONCURRENCIA = 12;
/* Vercel corta el body a 4,5 MB (413 FUNCTION_PAYLOAD_TOO_LARGE). El
   catálogo agrupado mide ~2,3 MB; si llega más grande, se rechaza aquí
   con un error claro en vez de dejar que Vercel lo corte a medias. */
const MAX_BODY_BYTES = 4500000;

/* Lee el body JSON. Vercel ya lo trae parseado en req.body cuando el
   Content-Type es application/json; si viene como stream, se lee a mano. */
async function leerBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const trozos = [];
  let total = 0;
  for await (const t of req) {
    total += t.length;
    if (total > MAX_BODY_BYTES) {
      const e = new Error('Body demasiado grande (' + total + ' bytes, tope ' + MAX_BODY_BYTES + '): manda el catálogo agrupado por slug, no el crudo.');
      e.codigo = 'body_demasiado_grande';
      throw e;
    }
    trozos.push(t);
  }
  if (!trozos.length) throw new Error('Body vacío: falta el catálogo agrupado { fecha, tipoCambio, totalProductos, fallos, juegos, rechazados }.');
  return JSON.parse(Buffer.concat(trozos).toString('utf8'));
}

/* Reconstruye el mapa de Kinguin desde el catálogo agrupado que manda el
   navegador. Valida la forma y aplica la salvaguarda de catálogo
   incompleto con los mismos umbrales del cron (15.000 productos crudos,
   3.500 juegos agrupados). Si la descarga trajo fallos, se aborta: un
   catálogo a medias escondería juegos que sí se venden. */
function mapaDesdeBody(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.juegos)) {
    throw new Error('Body inválido: se esperaba { fecha, tipoCambio, totalProductos, fallos, juegos, rechazados }.');
  }
  const totalProductos = Number(body.totalProductos || 0);
  const fallos = Array.isArray(body.fallos) ? body.fallos : [];
  if (fallos.length) {
    throw new Error('Catálogo de Kinguin incompleto: la descarga trajo ' + fallos.length + ' fallo(s) (' + String(fallos[0]).slice(0, 120) + '); se aborta sin escribir nada.');
  }
  if (totalProductos < 15000 || body.juegos.length < 3500) {
    throw new Error('Catálogo de Kinguin incompleto (' + totalProductos + ' productos, ' + body.juegos.length + ' juegos); se aborta sin escribir nada.');
  }
  const tipoCambio = (typeof body.tipoCambio === 'number' && body.tipoCambio > 0)
    ? body.tipoCambio : P.CFG.tipoCambioRespaldo;
  const mapa = new Map();
  for (const j of body.juegos) {
    if (!j || !j.slug || !j.titulo || typeof j.costoBase !== 'number') continue;
    mapa.set(j.slug, {
      slug: j.slug, titulo: j.titulo, edicion: j.edicion || 'Standard',
      costoBase: j.costoBase, ofertas: j.ofertas || 1,
      generos: Array.isArray(j.generos) ? j.generos : [],
      region: j.region || 'Otra región', url: j.url || '',
      plataforma: j.plataforma || 'Xbox One / Series', portada: j.portada || '',
      ms_id: j.ms_id || null, precio_lista: j.precio_lista || null,
    });
  }
  if (mapa.size < 3500) {
    throw new Error('Catálogo de Kinguin incompleto: solo ' + mapa.size + ' juegos válidos tras reconstruir el mapa; se aborta sin escribir nada.');
  }
  mapa.rechazados = Array.isArray(body.rechazados) ? body.rechazados : [];
  return { mapa, tipoCambio, totalProductos, fallos, fecha: body.fecha || '' };
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const ensayo = String(req.query.ensayo || '') === '1';
  /* Con ?soloPortadas=1 se repara la imagen y no se toca ni un precio.
     Sirve para arreglar el catálogo hoy sin esperar al repaso de mañana y
     sin mover nada de lo que el cliente ya vio anunciado. */
  const soloPortadas = String(req.query.soloPortadas || '') === '1';
  /* Con ?soloPosters=1 se migra/verifica solo la imagen (Poster de Xbox):
     no pide body de Kinguin, no toca precios ni status. */
  const soloPosters = String(req.query.soloPosters || '') === '1';

  /* Vercel manda el CRON_SECRET en la cabecera. A mano, lo puede mandar el
     administrador con su sesión. Cualquier otro se queda fuera. */
  const secreto = process.env.CRON_SECRET || '';
  const auth = req.headers.authorization || '';
  const esCron = secreto && auth === 'Bearer ' + secreto;
  if (!esCron) {
    const quien = await P.esAdmin(req);
    if (!quien.ok) {
      return res.status(403).json({ error: 'Solo el administrador o el cron. ' + quien.motivo });
    }
  }
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
    return res.status(500).json({ error: 'Faltan las variables de entorno de Supabase en Vercel.' });
  }

  if (String(req.query.redes||'')==='1') { const {repasarRedes}=require('./_redes-repaso'); return res.status(200).json(await repasarRedes(P, ensayo)); }
const t0 = Date.now();
  try {
    /* ── Catálogo: viene en el body, NO se baja de Kinguin ──
       Kinguin bloquea el fetch desde Vercel con 403; el navegador ya lo
       descargó y agrupó. mapaDesdeBody() valida la forma, aplica la
       salvaguarda de catálogo incompleto (mismos umbrales del cron) y
       reconstruye el Map. Si algo falla, lanza y el catch de abajo
       responde 502 SIN haber escrito nada en Supabase. */
        /* ── Modo ?soloPosters=1 (PASO 2: migración en masa + PASO 3: verificación diaria) ──
       NO necesita el body de Kinguin (no hay precios que repasar: solo lee
       las filas de la tienda y la ficha de Microsoft por ms_id) y SOLO
       escribe `image`, nunca precios ni status. Con ?ensayo=1 no escribe
    nada y el resumen ES la verificación diaria: tras la migración,
       `postersQueCambiarian` debe ser 0; si sube, algo revirtió una portada.
       Saltos, en este orden (el primero que aplica):
         1. PORTADAS_PROTEGIDAS (71): portada verificada a mano; nunca se toca.
         2. POSTERS_REVISION_121 (121): ms_id erróneo u otra edición.
         3. POSTERS_MSID_COMPARTIDO (249): ms_id compartido con otra fila.
         4. Sin ms_id: no hay ficha de Microsoft de la que sacar el Poster.
         5. Sin Poster en displaycatalog MX: sin Poster NO se escribe nada. */
    if (soloPosters) {
      const filasPoster = [];
      let desdePoster = 0;
      while (true) {
        const lotePoster = await P.supa('vg_xbox_games?select=slug,title,ms_id,status,image&slug=not.is.null&order=slug.asc&limit=1000&offset=' + desdePoster);
        filasPoster.push.apply(filasPoster, lotePoster);
        if (lotePoster.length < 1000) break;
        desdePoster += 1000;
      }
      const elegibles = filasPoster.filter((f) => f.ms_id && !PORTADAS_PROTEGIDAS.has(f.slug) && !POSTERS_REVISION_121.has(f.slug) && !POSTERS_MSID_COMPARTIDO.has(f.slug));
      /* Defensa en profundidad: el Set estático es el catálogo del 2026-12-11.
         Una fila NUEVA que comparta ms_id con otra no está en el Set; el
         conteo en vivo la caza igual (el Poster nombraría otra edición). */
      const vecesMsIdPoster = new Map();
      for (const f of filasPoster) if (f.ms_id) vecesMsIdPoster.set(f.ms_id, (vecesMsIdPoster.get(f.ms_id) || 0) + 1);
      const posters = await postersDeMicrosoft(elegibles.map((f) => f.ms_id));
      const cambiosPoster = [];
      const resumenPoster = {
        modo: 'soloPosters', ensayo,
        revisados: filasPoster.length,
        postersQueCambiarian: 0, postersYaCoinciden: 0,
        saltadosProtegidos: 0, saltadosRevision121: 0, saltadosMsidCompartido: 0,
        sinMsId: 0, sinPoster: 0, bloquesDeXboxSinRespuesta: posters.fallidos,
        ejemplosPosters: [],
      };
      for (const f of filasPoster) {
        if (PORTADAS_PROTEGIDAS.has(f.slug)) { resumenPoster.saltadosProtegidos++; continue; }
        if (POSTERS_REVISION_121.has(f.slug)) { resumenPoster.saltadosRevision121++; continue; }
        if (POSTERS_MSID_COMPARTIDO.has(f.slug) || (f.ms_id && (vecesMsIdPoster.get(f.ms_id) || 0) > 1)) { resumenPoster.saltadosMsidCompartido++; continue; }
        if (!f.ms_id) { resumenPoster.sinMsId++; continue; }
        const esperado = posters.porId[f.ms_id] || '';
        if (!esperado) { resumenPoster.sinPoster++; continue; }
        if (String(f.image || '') === esperado) { resumenPoster.postersYaCoinciden++; continue; }
        cambiosPoster.push({ slug: f.slug, title: f.title, antes: f.image, ahora: esperado });
      }
      resumenPoster.postersQueCambiarian = cambiosPoster.length;
      resumenPoster.ejemplosPosters = cambiosPoster.slice(0, 6).map(function (c) { return c.title; });
      if (!ensayo) {
        const aEscribirPoster = cambiosPoster.slice(0, TOPE_POSTERS);
        await P.enTanda(aEscribirPoster, 8, async (c) => {
          await P.supa('vg_xbox_games?slug=eq.' + encodeURIComponent(c.slug), {
            method: 'PATCH',
            body: JSON.stringify({ image: c.ahora, updated_at: new Date().toISOString() }),
          });
        });
        resumenPoster.postersArreglados = aEscribirPoster.length;
        resumenPoster.postersPendientes = Math.max(0, cambiosPoster.length - aEscribirPoster.length);
      }
      resumenPoster.segundos = Math.round((Date.now() - t0) / 1000);
      return res.json(resumenPoster);
    }
    const body = await leerBody(req);
    const catalogo = mapaDesdeBody(body);
    const tipoCambio = catalogo.tipoCambio;
    /* ── Game Pass (2026-12-10) ──
       El body puede traer `gamepass: [{kinguin_id, nombre, costoBase}]`
       con el costo en MXN ya convertido (igual que los juegos). Solo se
       aceptan los dos códigos que vende Miguel; lo demás se ignora. */
    const GP_IDS = { 111117: 'trial', 157341: 'personal' };
    const gpItems = [];
    for (const g of (Array.isArray(body.gamepass) ? body.gamepass : [])) {
      const id = Number(g && g.kinguin_id);
      if (!GP_IDS[id]) continue;
      const costoBase = Number(g.costoBase);
      if (!(costoBase > 0)) continue;
      if (!gpItems.some((x) => x.kinguin_id === id)) {
        gpItems.push({ kinguin_id: id, tipo: GP_IDS[id], nombre: String(g.nombre || ''), costoBase });
      }
    }
    let kinguin = catalogo.mapa;

    // El catálogo de la tienda, de mil en mil que es lo que Supabase deja.
    const filas = [];
    let desde = 0;
    while (true) {
      const lote = await P.supa('vg_xbox_games?select=slug,title,price,precio_lista,ms_id,status,image&slug=not.is.null&order=slug.asc&limit=1000&offset=' + desde);
      filas.push.apply(filas, lote);
      if (lote.length < 1000) break;
      desde += 1000;
    }

    /* El precio de la tienda de Xbox se relee cada vez. Guardarlo y no volver
       a mirarlo era el fallo que dejaba publicar un juego más caro que en la
       propia tienda: las rebajas de Microsoft duran días. */
    const preciosMS = await P.preciosDeMicrosoft(filas.map((f) => f.ms_id));

    /* ── Fichas de Microsoft que faltan ──

       Sin ms_id no hay precio oficial, y sin precio oficial precioDeVenta()
       no puede comprobar que el juego quede por debajo de la tienda de Xbox:
       se publica a lo que salga. Así se colaron 29 juegos más caros que la
       tienda, uno a $4,065 contra los $999 que cobra Microsoft.

       Se buscan de TOPE_FICHAS en TOPE_FICHAS por corrida, empezando por los
       más caros, que son los que más dinero cuestan si el precio está mal.
       En una semana quedan todos. Solo se guarda el número de la ficha: la
       portada NO se toca, que emparejar por nombre fue lo que cruzó 328
       carátulas entre juegos de la misma saga. */
    const sinFicha = filas.filter((f) => !f.ms_id && f.status !== 'hidden')
      .sort((a, b) => Number(b.price || 0) - Number(a.price || 0))
      .slice(0, TOPE_FICHAS);
    const fichasNuevas = new Map();
    await P.enTanda(sinFicha, 8, async (f) => {
      const m = await P.buscarEnMicrosoft(f.title, f.edicion);
      if (m) fichasNuevas.set(f.slug, m.id);
    });
    if (fichasNuevas.size) {
      const masPrecios = await P.preciosDeMicrosoft([...fichasNuevas.values()]);
      for (const k of Object.keys(masPrecios)) if (k !== '__fallidos') preciosMS[k] = masPrecios[k];
    }
    const fichaDe = (f) => f.ms_id || fichasNuevas.get(f.slug) || '';

    /* ── Validación de ingesta, puerta 2 (ficha Microsoft) ──
       La puerta 1 (título) ya corrió en el navegador, dentro de agrupar().
       Aquí corre la puerta 2: un juego nuevo o escondido sin ficha
       One/Series no entra. Los rechazados salen del mapa — el cron los
       trata como "ya no están en Kinguin" y los esconde si estaban
       activos; los pendientes no se admiten ni se rechazan y se reintentan
       en la próxima corrida.
       NOTA: el cron en vivo no llama a validarIngesta (ver cabecera); este
       endpoint sí, para que sus altas sean las 101 validadas del ensayo.
       Con ?validar=0 se salta (por si el minuto de Vercel aprieta).
       CORRECCIÓN 2026-12-04: el _precios.js en vivo NO exporta validarIngesta
       (el local sí), así que si la función no existe se salta la puerta 2
       y el endpoint se comporta como el cron en vivo. */
    const validar = String(req.query.validar || '') !== '0' && typeof P.validarIngesta === 'function';
    /* ?solo= se parsea aquí (antes de validar) para que validarIngesta
       sepa qué slugs vienen verificados a mano; abajo se reusa tal cual. */
    const soloLote = new Set(String(req.query.solo || '').split(',').map((s) => s.trim()).filter(Boolean));
    let rechazadosIngesta = new Set((kinguin.rechazados || []).map((r) => r.slug));
    if (validar) {
      const validacion = await P.validarIngesta(kinguin, filas, preciosMS, { limite: 120, solo: soloLote });
      rechazadosIngesta = new Set(validacion.rechazados.map((r) => r.slug));
      kinguin = validacion.mapa;
    }

    /* ── Carátulas cruzadas ──

       Se vendía "Call of Duty: Advanced Warfare Gold Edition" con la
       portada de "Call of Duty: WWII". No era una ficha suelta: 328 de
       2.744 juegos (el 12%) enseñaban la carátula de otro juego, en 110
       montones donde una sola imagen valía para siete títulos distintos.
       Vendiendo por foto, eso es dinero: el cliente compra lo que ve.

       De dónde venían. Esta función pone la portada de Kinguin, que es
       de cada producto, y solo al dar de alta. La herramienta de la PC
       (vessel-precios) las reescribe con las de la tienda de Microsoft, y
       ésas las empareja por nombre: toda la saga acababa con la misma.
       Los números lo dicen solos: de los 186 montones que compartían
       imagen, 184 eran direcciones de Microsoft y ninguna de las 325
       portadas de Kinguin estaba repartida entre juegos distintos.

       Qué se repara. Solo lo demostrablemente ambiguo: una portada que
       usan DOS O MÁS juegos de la tienda. A ésas se les devuelve la de
       Kinguin de ese juego exacto. Una portada que solo usa un juego no
       se toca, aunque no coincida: no hay motivo para pensar que esté
       mal y no vale la pena arriesgar una buena.

       Dos juegos que de verdad son el mismo (la versión japonesa y la de
       aquí) comparten portada con razón. No hay que distinguirlos a mano:
       Kinguin les da la misma imagen a los dos, así que se quedan igual. */
    const slugsPorImagen = new Map();
    for (const f of filas) {
      const img = String(f.image || '');
      if (!img) continue;
      if (!slugsPorImagen.has(img)) slugsPorImagen.set(img, new Set());
      slugsPorImagen.get(img).add(f.slug);
    }
    const portadaCompartida = (img) => {
      const s = slugsPorImagen.get(String(img || ''));
      return !!s && s.size > 1;
    };



const cambios = { sube: [], baja: [], oculta: [], revive: [], alta: [], portada: [], igual: 0, sinCambio: 0, store: [], excluidos: [] };

    /* Exclusiones 2026-12-04 (revisión Play Anywhere): ?excluir=slug1,slug2
       deja esas filas EXACTAMENTE como están: sin cambio de precio, sin
       esconder, sin revivir y sin tocar su precio de Xbox. Se usa para las
       subidas sin red de Xbox (juegos delistados) y para filas con la ficha
       de Microsoft mal emparejada, hasta que se revisen a mano. */
    const excluidos = new Set(String(req.query.excluir || '').split(',').map((s) => s.trim()).filter(Boolean));
    /* BARATOS DE MIGUEL (2026-12-12): su costo es < €1 y el agrupado de la
       PC y de ESA los descarta, así que casi nunca vienen en el payload.
       Sin esta guarda, el repaso los escondería al día siguiente por
       «ya no está en Kinguin». Ausentes del payload = protegidos (precio
       congelado); presentes = se les sigue el precio con la regla barata
       de precioDeVenta(). Protege ambas rutas sin tocar la PC. */
    for (const slugBarato of P.BARATOS_MIGUEL) {
      if (!kinguin.has(slugBarato)) excluidos.add(slugBarato);
    }
    /* ?solo=slug1,slug2: procesa SOLO esos slugs (altas/revividas/precio);
       todo lo demás queda excluido. Para meter un lote verificado sin
       tocar precios de otros juegos. */
    const solo = soloLote;
    if (solo.size) {
      for (const f of filas) if (!solo.has(f.slug)) excluidos.add(f.slug);
      for (const slug of [...kinguin.keys()]) if (!solo.has(slug)) kinguin.delete(slug);
    }

    /* Candidatos a reparar portada (se resuelven tras el bucle, con el
       Poster de su ms_id ya consultado: ver abajo, antes de Altas). */
    const candidatosPortada = [];
    for (const f of filas) {
      if (excluidos.has(f.slug)) {
        kinguin.delete(f.slug); // que no reentre como alta
        cambios.excluidos.push({ slug: f.slug, title: f.title, precio: f.price });
        cambios.igual++;
        continue;
      }
      const o = kinguin.get(f.slug);
      const guardado = Number(f.precio_lista || 0);
      /* LOTE VERIFICADO (?solo=, 2026-12-12): la ficha y el precio Xbox
         verificados a mano vienen en el payload y mandan sobre los
         guardados en la fila. Sin esto, una revivida cuya fila trae
         ms_id/precio_lista viejo bajo el umbral calculaba venta null
         («no queda debajo del precio Xbox con ganancia») y nunca
         revivía, aunque el payload trajera la ficha correcta. Fuera
         de ?solo= no cambia nada. Si Microsoft devolvió hoy precio
         para el ms_id verificado, manda el de hoy. */
      const enLote = solo.size && o && (o.ms_id || o.precio_lista);
      const idMS = enLote && o.ms_id ? o.ms_id : fichaDe(f);
      const listaMXN = (idMS && preciosMS[idMS])
        ? preciosMS[idMS]
        : (enLote && Number(o.precio_lista || 0) ? Number(o.precio_lista) : guardado);
      if (listaMXN && listaMXN !== guardado) {
        cambios.store.push({ slug: f.slug, title: f.title, antes: guardado, ahora: listaMXN, ficha: fichasNuevas.get(f.slug) || null });
      } else if (fichasNuevas.has(f.slug)) {
        /* Se encontró la ficha aunque hoy no dé precio: se guarda igual para
           no volver a buscarla mañana. */
        cambios.store.push({ slug: f.slug, title: f.title, antes: guardado, ahora: 0, ficha: fichasNuevas.get(f.slug) });
      }

      if (!o) {
        /* Aquí el catálogo SÍ se descargó entero (si no, ya se habría
           lanzado el error de arriba): que no aparezca es que de verdad
           ya no está en Kinguin. */
        if (f.status !== 'hidden') cambios.oculta.push({ slug: f.slug, title: f.title, motivo: rechazadosIngesta.has(f.slug) ? 'rechazado por validación de ingesta' : 'ya no está en Kinguin' });
        else cambios.igual++;
        continue;
      }

      /* BUG 2026-12-04 (altas fantasma): este slug YA está en la tienda, así
         que sale del mapa de juegos nuevos AHORA, antes de cualquier
         `continue` de abajo. Antes el `delete` estaba al final del bucle y
         el `continue` de "precioDeVenta null" lo saltaba: el slug quedaba en
         el mapa y en el bucle de altas se recalculaba con listaMXN=0 y
         entraba como alta nueva de un juego que ya existe. */
      kinguin.delete(f.slug);

      /* La portada se revisa aunque el juego acabe escondido: si mañana
         vuelve, vuelve con la suya. */
      if (o.portada && o.portada !== f.image && portadaCompartida(f.image) && !PORTADAS_PROTEGIDAS.has(f.slug)) {
        candidatosPortada.push({ slug: f.slug, title: f.title, antes: f.image, ahora: o.portada, ms_id: fichaDe(f) });
      }

      const costo = Math.round(o.costoBase * (1 + P.CFG.cuota));
      /* 2026-12-05: se pasa f.slug para la ganancia fija de $250. */
      const r = P.precioDeVenta(costo, o.ofertas, listaMXN, f.slug);

      if (r.venta == null) {
        if (f.status !== 'hidden') cambios.oculta.push({ slug: f.slug, title: f.title, motivo: r.motivo });
        else cambios.igual++;
        continue;
      }

      const antes = Number(f.price || 0);
      const store = listaMXN || null;
      if (f.status === 'hidden') {
        cambios.revive.push({ slug: f.slug, title: f.title, ahora: r.venta, costo, region: o.region, url: o.url, store: store || o.precio_lista || null, portada: o.portada || '', ms_id: o.ms_id || null });
      } else if (r.venta !== antes) {
        (r.venta > antes ? cambios.sube : cambios.baja)
          .push({ slug: f.slug, title: f.title, antes, ahora: r.venta, costo, region: o.region, url: o.url, store });
      } else if (listaMXN && listaMXN !== guardado) {
        /* El precio nuestro no cambia pero el de Xbox sí: hay que guardarlo
           igual, que es el tachado que ve el cliente y el que decide mañana
           si el juego sigue conviniendo. */
        cambios.baja.push({ slug: f.slug, title: f.title, antes, ahora: r.venta, costo, region: o.region, url: o.url, store });
      } else {
        cambios.igual++;
      }
      kinguin.delete(f.slug);   // lo que sobre al final son juegos nuevos
    }

    /* ── Resolver los candidatos a reparar portada (PASO 2) ──
       Sin esto, la migración se revertiría sola a la mañana siguiente:
       un Poster que comparten 2 ediciones hermanas (mismo ms_id) es una
       imagen "compartida" para portadaCompartida() y el repaso la devolvería
       a Kinguin. Si la imagen actual YA es el Poster oficial de su ms_id,
       no es una carátula cruzada y se deja como está. Sin ms_id fiable, o
       con ms_id erróneo (lista 121: su Poster sería el de otro juego), se
       repara como antes. */
    let portadasProtegidasPorPoster = 0;
    if (candidatosPortada.length) {
      const idsCandidatos = [...new Set(candidatosPortada.map((c) => c.ms_id).filter(Boolean))];
      const postersCandidatos = idsCandidatos.length ? await postersDeMicrosoft(idsCandidatos) : { porId: {}, fallidos: 0 };
      for (const c of candidatosPortada) {
        if (c.ms_id && !POSTERS_REVISION_121.has(c.slug) && postersCandidatos.porId[c.ms_id] && postersCandidatos.porId[c.ms_id] === String(c.antes || '')) {
          portadasProtegidasPorPoster++;
          continue;
        }
        cambios.portada.push({ slug: c.slug, title: c.title, antes: c.antes, ahora: c.ahora });
      }
    }

    /* ── Altas ──
       Lo que quedó en el mapa de Kinguin no está en la tienda. Antes esto
       solo lo hacía el script de la PC, así que un juego nuevo no entraba
       hasta que se corría a mano y se reimportaba el CSV. Con el catálogo
       moviéndose todos los días, eso es un catálogo que envejece solo.

       Sin precio de la Store no se puede comprobar que no salga más caro que
       Microsoft, así que esos esperan a la siguiente corrida del script de
       la PC, que sí sabe preguntárselo. */
    for (const [slug, o] of kinguin) {
      const costo = Math.round(o.costoBase * (1 + P.CFG.cuota));
      /* 2026-12-05: el alta usa el precio de lista que dejó validarIngesta
         (antes 0 fijo: el juego entraba sin tope de Microsoft el día del
         alta) y pasa el slug para la ganancia fija de $250. */
      const r = P.precioDeVenta(costo, o.ofertas, o.precio_lista || 0, slug);
      if (r.venta == null) continue;
      cambios.alta.push({
        slug, title: o.titulo, edicion: o.edicion, plataforma: o.plataforma,
        ahora: r.venta, costo, region: o.region, url: o.url,
        generos: (o.generos || []).join(' · '), portada: o.portada,
        ms_id: o.ms_id || null, precio_lista: o.precio_lista || null,
      });
    }

    /* ── Una versión por juego (regla 2026-12-04) ──
       En la tienda hay UNA fila por cada juego: el título ya trae la
       edición. Si el cron reviviera o diera de alta un duplicado, el cliente
       vería el mismo juego dos veces a precios distintos. Por eso:
       · revive: de cada título, solo el más barato, y solo si el título no
         tiene ya una fila activa;
       · alta: solo si el título no está ya en la tienda (ni activo ni por
         revivir);
       · duplicados activos: si dos filas activas comparten título, la más
         cara pasa a esconderse (su venta queda en cambios.oculta). */
    const tituloDe = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
    const titulosActivos = new Set();
    for (const f of filas) if (f.status === 'active') titulosActivos.add(tituloDe(f.title));
    const revivePorTitulo = new Map();
    for (const c of cambios.revive) {
      if (titulosActivos.has(tituloDe(c.title))) continue;
      const k = tituloDe(c.title);
      if (!revivePorTitulo.has(k) || c.ahora < revivePorTitulo.get(k).ahora) revivePorTitulo.set(k, c);
    }
    cambios.revive = [...revivePorTitulo.values()];
    const titulosCubiertos = new Set(titulosActivos);
    for (const c of cambios.revive) titulosCubiertos.add(tituloDe(c.title));
    cambios.alta = cambios.alta.filter((a) => !titulosCubiertos.has(tituloDe(a.title)));
    const baratoPorTitulo = new Map();
    for (const f of filas) {
      if (f.status !== 'active') continue;
      const k = tituloDe(f.title);
      if (!baratoPorTitulo.has(k) || Number(f.price || 0) < Number(baratoPorTitulo.get(k).price || 0)) baratoPorTitulo.set(k, f);
    }
    for (const f of filas) {
      if (f.status !== 'active') continue;
      const k = tituloDe(f.title);
      if (baratoPorTitulo.get(k) !== f) cambios.oculta.push({ slug: f.slug, title: f.title, motivo: 'duplicado de ' + baratoPorTitulo.get(k).slug + ' (una versión por juego)' });
    }

    /* ── Altas: entrar ya con el Poster oficial (PASO 2) ──
       Un alta nueva con ms_id verificado por validarIngesta entra con el
       Poster de Xbox desde el primer día, no con la portada Kinguin. Sin
       ms_id, en la lista 121, en ms_id compartido, o si su ms_id ya lo
       usan 2+ filas de la tienda (el Poster nombraría otra edición), se
       queda la portada Kinguin y el modo ?soloPosters=1 la revisará mañana. */
    let altasConPoster = 0;
    {
      const conFicha = cambios.alta.filter((a) => a.ms_id && !POSTERS_REVISION_121.has(a.slug) && !POSTERS_MSID_COMPARTIDO.has(a.slug));
      const vecesMsId = new Map();
      for (const f of filas) if (f.ms_id) vecesMsId.set(f.ms_id, (vecesMsId.get(f.ms_id) || 0) + 1);
      const aPedir = conFicha.filter((a) => (vecesMsId.get(a.ms_id) || 0) < 2);
      if (aPedir.length) {
        const postersAlta = await postersDeMicrosoft([...new Set(aPedir.map((a) => a.ms_id))]);
        for (const a of aPedir) {
          const p = postersAlta.porId[a.ms_id];
          if (p) { a.portada = p; altasConPoster++; }
        }
      }
    }

    /* ── Game Pass: precio del día ──
       Regla 2026-12-10 (Miguel): el precio sigue al costo de Kinguin con
       la ganancia que él fijó (la guardada en la tabla: ~$112 Trial,
       ~$48 Personal), redondeado a $5. Tope: 90% de lo que cobra Xbox
       hoy ($339 -> $310), como los demás códigos. Si ni al tope deja $15,
       la tarjeta se esconde sola (estado 'oculto') y revive cuando el
       costo vuelva a dejar ganancia. Sin `gamepass` en el body no se
       toca nada: los precios quedan como estaban. */
    const cambiosGP = [];
    let gpXbox = 0;
    if (gpItems.length) {
      try {
        const filasGP = await P.supa('vg_gamepass_precios?select=kinguin_id,tipo,precio_venta,costo_mxn,margen,estado,xbox_precio');
        const porId = new Map((filasGP || []).map((f) => [Number(f.kinguin_id), f]));
        const msGP = await P.preciosDeMicrosoft(['CFQ7TTC0KHS0']);
        gpXbox = Number(msGP.CFQ7TTC0KHS0 || 0) || Number((porId.get(111117) || {}).xbox_precio || 339);
        const topeGP = P.redondear(gpXbox * P.CFG.debajoDeStore);
        for (const it of gpItems) {
          const fila = porId.get(it.kinguin_id);
          if (!fila) continue;
          const costo = Math.round(it.costoBase * (1 + P.CFG.cuota));
          const margen = Number(fila.margen || 0);
          let venta = P.redondear(costo + margen);
          let estado = 'activo';
          let motivo = null;
          if (venta > topeGP) {
            if (topeGP - costo >= 15) { venta = topeGP; motivo = 'tope 90% de Xbox ($' + gpXbox + ')'; }
            else { venta = Number(fila.precio_venta || 0); estado = 'oculto'; motivo = 'sin ganancia ni al tope de Xbox'; }
          }
          cambiosGP.push({ kinguin_id: it.kinguin_id, tipo: it.tipo, antes: Number(fila.precio_venta || 0), ahora: venta, costo, estado, estadoAntes: String(fila.estado || 'activo'), motivo, xbox: gpXbox });
        }
      } catch (e) {
        cambiosGP.push({ error: 'no se pudo calcular Game Pass: ' + String(e.message).slice(0, 120) });
      }
    }

    const resumen = {
      ensayo,
      revisados: filas.length,
      suben: cambios.sube.length,
      bajan: cambios.baja.length,
      seEsconden: cambios.oculta.length,
      vuelven: cambios.revive.length,
      sinCambio: cambios.igual,
      preciosDeXboxQueCambiaron: cambios.store.length,
      /* Totales del catálogo que sí se pueden calcular aquí (la DDL no
         está en el repo, pero estas dos columnas vienen en las filas
         leídas): cuántos juegos tienen precio de la tienda guardado y
         cuántos tienen ficha de Microsoft. No confundir con el número
         de arriba, que solo cuenta los que cambiaron HOY. */
      conPrecioDeXbox: filas.filter((f) => Number(f.precio_lista || 0) > 0).length,
      conFichaDeXbox: filas.filter((f) => f.ms_id).length,
      altasNuevas: cambios.alta.length,
      gamepass: cambiosGP,
      gamepassXbox: gpXbox || null,
      excluidos: cambios.excluidos,
      portadasCruzadas: cambios.portada.length,
      portadasProtegidasPorPoster,
      altasConPoster,
      ejemplosPortadas: cambios.portada.slice(0, 6).map(function (c) { return c.title; }),
      primerasAltas: cambios.alta.slice(0, 6).map(function (a) { return a.title + ' a ' + a.ahora; }),
      tipoCambio: Number(tipoCambio.toFixed(4)),
      /* Si Kinguin no dio el tipo de cambio, tipoDeCambio() devuelve el de
         respaldo en silencio: que se vea en el informe, para no cotizar
         con un número viejo sin que nadie lo note. */
      tipoCambioEsRespaldo: tipoCambio === P.CFG.tipoCambioRespaldo,
      /* Si Microsoft dejó bloques sin contestar, hay juegos que pasaron el
         repaso sin comparar contra la tienda oficial. Sale en el informe
         para que no se lea como "todo revisado" cuando no lo fue. */
      bloquesDeXboxSinRespuesta: preciosMS.__fallidos || 0,
      masSuben: cambios.sube.slice().sort((a, b) => (b.ahora - b.antes) - (a.ahora - a.antes)).slice(0, 8),
      seEscondieron: cambios.oculta.slice(0, 8),
      /* Origen del catálogo: no se bajó de Kinguin en Vercel, vino en el
         body desde un navegador. */
      fuente: 'catalogo-cliente',
      catalogoFecha: catalogo.fecha,
      catalogoProductos: catalogo.totalProductos,
      catalogoJuegos: catalogo.mapa.size,
      catalogoFallos: catalogo.fallos.length,
      validacionIngesta: validar,
    };

    if (ensayo) {
      resumen.segundos = Math.round((Date.now() - t0) / 1000);
      return res.json(resumen);
    }

    // ── Escribir ──

    /* Las portadas van primero y aparte del tope de precios: son el fallo
       que se ve en la tarjeta, y no compiten por el mismo cupo. */
    const topePortadas = soloPortadas ? TOPE_PORTADAS_SOLAS : TOPE_PORTADAS;
    const aRepintar = cambios.portada.slice(0, topePortadas);
    await P.enTanda(aRepintar, 8, async (c) => {
      await P.supa('vg_xbox_games?slug=eq.' + encodeURIComponent(c.slug), {
        method: 'PATCH',
        body: JSON.stringify({ image: c.ahora, updated_at: new Date().toISOString() }),
      });
    });
    resumen.portadasArregladas = aRepintar.length;
    resumen.portadasPendientes = Math.max(0, cambios.portada.length - aRepintar.length);

    /* Con ?soloPortadas=1 se acaba aquí: ni precios, ni altas, ni bajas. */
    if (soloPortadas) {
      resumen.soloPortadas = true;
      resumen.segundos = Math.round((Date.now() - t0) / 1000);
      return res.json(resumen);
    }

    /* ── Game Pass: escribir el precio del día ──
       Solo lo que cambió (precio o estado). En ensayo no se llega aquí.
       Si la tarjeta se esconde, el margen NO se toca: se guarda el último
       margen bueno para que mañana, si el costo baja, el precio se
       recalcule con la ganancia que Miguel fijó. */
    const gpEscribir = cambiosGP.filter((c) => !c.error && (c.ahora !== c.antes || c.estado !== c.estadoAntes));
    await P.enTanda(gpEscribir, 2, async (c) => {
      const cuerpoGP = { precio_venta: c.ahora, costo_mxn: c.costo, estado: c.estado, xbox_precio: c.xbox, updated_at: new Date().toISOString() };
      if (c.estado === 'activo') cuerpoGP.margen = c.ahora - c.costo;
      await P.supa('vg_gamepass_precios?kinguin_id=eq.' + c.kinguin_id, {
        method: 'PATCH',
        body: JSON.stringify(cuerpoGP),
      });
    });
    resumen.gamepassEscritos = gpEscribir.length;

    const aTocar = cambios.sube.concat(cambios.baja, cambios.revive).slice(0, TOPE_ESCRITURAS);
    await P.enTanda(aTocar, 8, async (c) => {
      const cuerpo = { price: c.ahora, status: 'active', updated_at: new Date().toISOString() };
      if (c.store) cuerpo.precio_lista = c.store;
      /* En lote verificado (?solo=) la portada y la ficha vienen verificadas
         a mano (Poster oficial de esa edición): se guardan. Fuera de lote
         no se toca la imagen aquí; manda la guarda de portadas. */
      if (solo.size && c.portada) cuerpo.image = c.portada;
      if (solo.size && c.ms_id) cuerpo.ms_id = c.ms_id;
      await P.supa('vg_xbox_games?slug=eq.' + encodeURIComponent(c.slug), {
        method: 'PATCH',
        body: JSON.stringify(cuerpo),
      });
      await P.supa('vg_xbox_costos', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates' },
        body: JSON.stringify({
          slug: c.slug, costo: c.costo, region: c.region,
          url_proveedor: c.url, actualizado: new Date().toISOString(),
        }),
      });
    });

    /* Las altas entran al final del catálogo, con orden alto, para no
       desordenar lo que ya estaba colocado. */
    const aDarDeAlta = cambios.alta.slice(0, TOPE_ALTAS);
    if (aDarDeAlta.length) {
      const lotes = [];
      for (let i = 0; i < aDarDeAlta.length; i += 100) lotes.push(aDarDeAlta.slice(i, i + 100));
      for (const lote of lotes) {
        await P.supa('vg_xbox_games', {
          method: 'POST',
          body: JSON.stringify(lote.map(function (a, i) {
            return {
              slug: a.slug, title: a.title, edicion: a.edicion, platform: a.plataforma,
              generos: a.generos || null, price: a.ahora,
              precio_lista: a.precio_lista || null, ms_id: a.ms_id || null,
              image: a.portada || '', status: 'active', orden: 9000 + i,
            };
          })),
        });
        await P.supa('vg_xbox_costos', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates' },
          body: JSON.stringify(lote.map(function (a) {
            return { slug: a.slug, costo: a.costo, region: a.region, url_proveedor: a.url, actualizado: new Date().toISOString() };
          })),
        });
      }
    }

    /* ── Cortacircuitos de escondidos ──
       Un día normal esconde un puñado de juegos (sin llave o sin ganancia).
       Si la lista pasa de 150, algo anda mal con la descarga o con los
       precios de hoy: no se esconde nada y queda registrado en el resumen
       para revisarlo a mano. El tope de 300 existe para acotar el daño, no
       para esconder 300 juegos de un jalón cada mañana. */
    const aEsconder = cambios.oculta.length > 150 ? [] : cambios.oculta.slice(0, TOPE_ESCRITURAS);
    resumen.escondidosBloqueados = cambios.oculta.length > 150 ? cambios.oculta.length : 0;
    await P.enTanda(aEsconder, 8, async (o) => {
      await P.supa('vg_xbox_games?slug=eq.' + encodeURIComponent(o.slug), {
        method: 'PATCH',
        body: JSON.stringify({ status: 'hidden', updated_at: new Date().toISOString() }),
      });
    });

    /* ── Guardar el precio oficial de Xbox ──

       Antes esto solo se escribía de rebote, cuando el juego cambiaba de
       precio o se revivía. Un juego estable no lo guardaba nunca, y uno que
       acababa escondido tampoco: la casilla se quedaba vacía, el panel no
       tenía qué enseñar y la comprobación contra la tienda oficial se hacía
       contra un cero, o sea que no se hacía. Ahora se guarda siempre, aparte
       de todo lo demás, y de paso el número de ficha recién encontrado. */
    const yaEscritos = new Set(aTocar.map((c) => c.slug));
    const listaPendiente = cambios.store.filter((c) => !yaEscritos.has(c.slug));
    /* Vercel corta la función al minuto. Esta etapa es la última y la que
       menos prisa tiene -lo que no quepa hoy entra mañana-, así que se
       ajusta a lo que quede de minuto en vez de arriesgarse a que el corte
       pille a medias el guardado y no se sepa qué quedó escrito. */
    const quedanMs = 52000 - (Date.now() - t0);
    const cabenAhora = Math.max(0, Math.min(TOPE_LISTA, Math.floor(quedanMs / 15)));
    const aGuardarLista = listaPendiente.slice(0, cabenAhora);
    await P.enTanda(aGuardarLista, 10, async (c) => {
      const cuerpo = {};
      if (c.ahora) cuerpo.precio_lista = c.ahora;
      if (c.ficha) cuerpo.ms_id = c.ficha;
      if (!Object.keys(cuerpo).length) return;
      await P.supa('vg_xbox_games?slug=eq.' + encodeURIComponent(c.slug), {
        method: 'PATCH',
        body: JSON.stringify(cuerpo),
      });
    });

    resumen.escritos = aTocar.length;
    resumen.dadosDeAlta = aDarDeAlta.length;
    resumen.escondidos = aEsconder.length;
    resumen.fichasDeXboxEncontradas = fichasNuevas.size;
    resumen.preciosDeXboxGuardados = aGuardarLista.length;
    resumen.preciosDeXboxPorGuardar = listaPendiente.length - aGuardarLista.length;
    resumen.pendientes = Math.max(0,
      (cambios.sube.length + cambios.baja.length + cambios.revive.length - aTocar.length) +
      (cambios.oculta.length - aEsconder.length));
    resumen.segundos = Math.round((Date.now() - t0) / 1000);
    res.json(resumen);
  } catch (e) {
    res.status(502).json({ error: String(e.message).slice(0, 200), segundos: Math.round((Date.now() - t0) / 1000) });
  }
};
