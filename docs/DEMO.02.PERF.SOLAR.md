# DEMO.02.PERF.SOLAR — Rendimiento cartográfico solar

Fecha: 11-12-2026

Rama: `feat/gis-dss-integration`

Checkpoint de partida: `c847ceff9b270414747f2a1c350710c764e09dd6`

## Diagnóstico

El mapa 2D pedía una imagen `ImageWMS` completa por movimiento del mapa y cambio de escala. En el recorrido observado, cada imagen medía 1263 × 1146 px y llevaba `DPI≈117` aunque el tamaño ya correspondía al viewport. El código usaba `hidpi: true`, así que en pantallas de mayor densidad podía pedir imágenes aún mayores. Las teselas cartográficas 3D ya eran de 256 px.

La medición se hizo contra el QGIS Server habitual. El benchmark del servicio solicitó dos veces cada uno de los cuatro productos, con la misma caja geográfica, `EPSG:3857`, PNG transparente y estilo publicado por defecto. Se probaron mundo, Europa, España, Jaén, Creta, América y el límite oriental de SARAH3. El CSV bruto quedó fuera de Git en `/tmp/solar-wms-benchmark.csv`.

Mediana de respuesta de `ImageWMS` antes del cambio (ms; dos solicitudes por celda):

| Extensión | ERA5 horizontal | ERA5 óptima | SARAH3 horizontal | SARAH3 óptima |
| --- | ---: | ---: | ---: | ---: |
| Mundo | 873 | 1311 | 347 | 366 |
| Europa | 1753 | 1891 | 992 | 1066 |
| España | 706 | 728 | 760 | 770 |
| Jaén | 710 | 691 | 666 | 677 |
| Creta | 551 | 501 | 501 | 478 |
| América | 1137 | 1153 | 475 | 447 |
| Borde oriental SARAH3 | 874 | 851 | 447 | 444 |

Los tiempos son respuesta HTTP del servidor, no el tiempo de decodificación ni de pintura del navegador. La respuesta depende mucho del tamaño de la región válida: por ejemplo, imágenes de Jaén eran de 10–19 KB, mientras que las vistas continentales podían transferir 212–504 KB.

## Comparación de teselas

Se compararon lotes equivalentes de 16 solicitudes de 256 px y 4 de 512 px en Jaén y Creta, con dos repeticiones. La caja se dividió en una cuadrícula regular para comparar el coste del servidor; la aplicación usa la cuadrícula XYZ estándar alineada globalmente.

| Producto y zona | Imagen completa, 1 solicitud: ms / bytes | Teselas 256, 16 solicitudes: ms / bytes; máxima petición | Teselas 512, 4 solicitudes: ms / bytes; máxima petición |
| --- | ---: | ---: | ---: |
| ERA5 horizontal · Jaén | 710 / 10 488 | 495 / 17 000; 144 ms | 420 / 11 333; 432 ms |
| ERA5 horizontal · Creta | 551 / 10 911 | 407 / 15 763; 123 ms | 357 / 11 559; 362 ms |
| ERA5 óptima · Jaén | 691 / 10 962 | 439 / 17 681; 125 ms | 371 / 11 772; 380 ms |
| ERA5 óptima · Creta | 501 / 11 283 | 398 / 16 333; 108 ms | 321 / 12 071; 345 ms |
| SARAH3 horizontal · Jaén | 666 / 16 869 | 423 / 22 788; 125 ms | 400 / 17 377; 410 ms |
| SARAH3 horizontal · Creta | 501 / 17 080 | 348 / 22 549; 103 ms | 295 / 18 140; 326 ms |
| SARAH3 óptima · Jaén | 677 / 18 863 | 539 / 24 909; 162 ms | 454 / 19 380; 467 ms |
| SARAH3 óptima · Creta | 478 / 18 460 | 380 / 24 042; 112 ms | 366 / 19 564; 366 ms |

Los lotes de 512 px terminaron antes en estos ocho casos y transfirieron menos, pero cada respuesta individual tardó 326–467 ms frente a 103–162 ms para 256 px. En la comprobación exploratoria adicional de mundo, Europa, España y América, el resultado total de 512 px fue mixto: en algunos productos/zonas fue más rápido y en otros más lento. Se eligieron 256 px porque muestran antes teselas parciales, coinciden con la cuadrícula 3D ya desplegada y reducen la latencia perceptible; el coste medido es más solicitudes y algo más de transferencia por lote.

## Cambio implementado

- 2D usa `TileWMS` sobre XYZ global `EPSG:3857`, 256 px, PNG transparente, el estilo publicado existente (`STYLES=""`) y remuestreo de vecino más cercano. Se desactiva `hidpi` solo para la capa solar; el resto de capas conserva sus opciones.
- El máximo de solicitud cartográfica se deriva del espaciado publicado: ERA5 `0,1°` → zoom 4; SARAH3 `0,05°` → zoom 5. Al ampliar más, el cliente reutiliza la tesela nativa más cercana. Es un límite de representación, no de análisis; los cálculos siguen usando los rásteres originales.
- El mapa 3D general conserva WMS de 256 px, usa el mismo máximo de zoom y vecino más cercano. Se retienen como máximo cuatro fuentes solares, una por producto/publicación; al reintentar se sustituye la fuente afectada. El visor 3D aislado conserva su textura propia.
- OpenLayers limita la carga concurrente del mapa a 8 teselas, la caché del renderizador a 64 teselas y la caché de cada fuente a 64. La fuente reutilizable se identifica con producto, fuente, plano, periodo, versión y publicación, extensión, estilo publicado, CRS, resolución, formato, transparencia, remuestreo, tamaño de tesela y zoom máximo. La clave de OpenLayers añade zoom y coordenadas XYZ.
- La caché es en memoria y acotada; no se ha añadido caché HTTP o almacenamiento persistente. El máximo teórico de cuatro fuentes × 64 teselas decodificadas de 256² en RGBA ronda 64 MiB, más estructuras de mapa y capas; la memoria real depende del navegador. El renderizador retiene referencias a teselas y no duplica necesariamente esas imágenes.

La inspección de `GetCapabilities` y `GetMap` encontró HTTP 200, pero sin `Cache-Control` ni `ETag`; el proxy Vite `/qgis` tampoco configura caché. Por ello no se introdujo caché de disco ni infraestructura adicional. QGIS Server está limitado a 1 CPU y 1 GiB. Las observaciones de `docker stats` fueron 223 MiB antes del recorrido y 302 MiB después, ambos con CPU prácticamente ociosa al tomar la muestra; no son máximos de carga.

## Evidencia del GIS ejecutándose

Los registros del QGIS Server durante la navegación del navegador recogieron 39 solicitudes solares: todas 256 × 256, versión WMS 1.1.1 y HTTP 200; no hubo URLs idénticas repetidas en la sesión. La transferencia total registrada fue aproximadamente 653 KB, repartida entre los cuatro productos, varias zonas y cambios de vista. Al volver al encuadre anterior no se observó ninguna repetición de URL; el registro no permite distinguir los aciertos de caché del navegador de una nueva tesela adyacente.

Se verificaron visualmente las cuatro combinaciones entre el mapa 2D y el mapa 3D general, con ambas fuentes y planos representados en los dos visores. Se probaron cambios rápidos de producto, zoom, desplazamiento y regreso a Creta/Jaén. La representación 2D y 3D mantiene los mismos límites de cobertura y huecos transparentes; no se observó desplazamiento ni costura relevante. Los GetMap del mapa base continúan siendo imágenes completas de 1263 × 1146 px con DPI; por eso un rectángulo viejo que aún aparezca durante la navegación puede proceder del fondo cartográfico, que permanece fuera de este cambio.

La comprobación de escritorio fue a 1431 × 943 y la reducida a 1024 × 768. En el viewport reducido la barra de herramientas superior queda parcialmente recortada; no se cambió porque este hito se limita al rendimiento solar. El visor 3D aislado no se pudo abrir: en el proyecto sintético revisado, las geometrías con análisis recuperados mantienen deshabilitado «Ver terreno en 3D» y solicitan analizar de nuevo. No se ejecutó otro análisis para evitar modificar resultados guardados. Las capturas son evidencia de la sesión de navegador; no se guardaron imágenes dentro del repositorio.

No se tuvo acceso a la consola del navegador desde la interfaz de automatización. Sí se revisaron las solicitudes reales del QGIS Server: no hubo respuestas fallidas durante esta comprobación.

## Validación

- `npm run test:solar-map`: pasa; incluye generación real de URL TileWMS XYZ, tamaño, CRS, versión, transparencia, identidad de publicación, límite de caché, reintento y máximo nativo.
- `npm run test:solar-analysis`: pasa.
- `npm run test:solar-persistence`: pasa.
- `npm run test:isolated-terrain-layers`: pasa.
- `npm run test:nasa-gibs`: pasa.
- `npm run typecheck`: pasa.
- `npm run build`: pasa; Vite conserva su aviso existente sobre chunks JavaScript mayores de 500 KB.
- `git diff --check`: pasa.

No se modificaron backend, publicaciones, estilos científicos, rásteres, resultados persistidos, criterios DSS, configuración ni archivos de datos. No hubo cambios en `DrawingToolbar.tsx`; se comprobó su hash antes y después.
