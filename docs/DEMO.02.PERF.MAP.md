# DEMO.02.PERF.MAP — Diagnóstico y agrupación de capas WMS

Fecha de revisión: 12 de diciembre de 2026
Rama: `feat/gis-dss-integration`
Checkpoint inicial: `f5ca3877e0e88d5fe9e3a6e055b006b09252862b`

## Hallazgo y cambio

El mapa 2D mantenía fuentes ImageWMS separadas para límites, localidades, ríos y lagos, aunque comparten el endpoint `/qgis/ogc/world`, la extensión, el CRS, el tamaño de imagen y la transparencia. En la prueba local, cuatro respuestas individuales tardaron de forma consistente más que una sola solicitud con las mismas capas. Se agregó una fuente compuesta que se activa únicamente cuando dos o más capas geográficas visibles:

- están contiguas en el orden de composición visible;
- tienen opacidad exactamente del 100 %;
- se solicitan en el mismo orden de la composición original.

En cualquier otro caso se conservan las fuentes individuales existentes. Esto mantiene el orden y las opacidades personalizadas; la capa compuesta se usa como un único elemento en la posición de la primera capa del grupo. Si falla, se vuelve a las fuentes individuales. Cambiar el mapa base ya no fuerza una recarga redundante de estas fuentes, que son independientes del fondo. La resolución, HiDPI, interpolación y estilos siguen iguales.

El criterio y la lista ordenada de capas WMS están en `Frontend/src/lib/map-wms-optimization.ts`; la integración está en `Frontend/src/components/MapView.tsx`.

## Mediciones WMS

Las mediciones usaron el QGIS Server local, peticiones GETMap con `WIDTH=1263`, `HEIGHT=1146`, `DPI=117`, CRS EPSG:3857 y tres repeticiones por configuración. Se comparó la suma secuencial de cuatro solicitudes transparentes (una por capa) con una solicitud que incluyó las cuatro capas. Los tiempos son de respuesta local del endpoint e incluyen transferencia y lectura del PNG. No son tiempos de pintura del navegador.

| Encuadre | 4 GETMap separados: mediana | 1 GETMap compuesto: mediana | Reducción | Bytes separados → compuesto |
| --- | ---: | ---: | ---: | ---: |
| Mundo | 1,093 s | 0,552 s | 49,5 % | 440.875 → 355.650 |
| Europa | 1,327 s | 0,780 s | 41,3 % | 786.822 → 670.311 |
| España | 0,743 s | 0,256 s | 65,5 % | 114.469 → 91.913 |
| Jaén | 0,868 s | 0,228 s | 73,7 % | 27.572 → 10.397 |
| Creta | 0,667 s | 0,205 s | 69,3 % | 38.050 → 20.901 |

La composición habitual de límites y localidades también se probó por separado. Sus medianas agrupadas fueron 0,489 s en mundo, 0,597 s en Europa, 0,207 s en España, 0,202 s en Jaén y 0,190 s en Creta; frente a 0,647 s, 0,769 s, 0,362 s, 0,435 s y 0,343 s, respectivamente, con dos solicitudes individuales.

Con solicitudes secuenciales de QGIS (base, solar y overlays), la suma derivada para la configuración G —base, SARAH3 horizontal y cuatro overlays— pasó de 1,867 a 1,326 s en mundo; 3,028 a 2,480 s en Europa; 1,767 a 1,281 s en España; 1,954 a 1,313 s en Jaén; y 1,592 a 1,130 s en Creta. La configuración F —base, solar y límites/localidades— pasó de 1,421 a 1,263 s; 2,469 a 2,297 s; 1,386 a 1,231 s; 1,520 a 1,287 s; y 1,268 a 1,115 s, en esos mismos encuadres. Son sumas secuenciales reproducibles del servidor; no deben interpretarse como tiempos exactos de carga en paralelo del navegador.

Los PNG de Jaén usados para comprobar la composición quedaron fuera de Git en `/tmp/cretevalley-map-perf/`. ImageMagick informó diferencia absoluta de píxeles **AE = 0** entre la composición de las cuatro respuestas individuales y la respuesta compuesta, a idéntica extensión y dimensiones.

## Infraestructura, caché y recursos

- QGIS Server ejecuta un proceso `qgis_mapserv.fcgi`; Nginx mantiene ocho procesos worker. La imagen tiene límite de 1 CPU y 1 GiB. `QGIS_SERVER_PARALLEL_RENDERING=true` y `QGIS_SERVER_MAX_THREADS=2` ya están activos. No se aumentó concurrencia: los muestreos puntuales marcaron 0 % de CPU al terminar las peticiones y no demostraron saturación sostenida.
- Las muestras puntuales de QGIS fueron 233,9 MiB antes y 237 MiB después, sobre el mismo límite de 1 GiB. Son lecturas instantáneas y no un máximo de memoria.
- Las respuestas GetMap observadas no incluían `Cache-Control`, `Expires`, `ETag`, `Last-Modified`, `Age` ni `Server-Timing`. La configuración Nginx inspeccionada no tenía `fastcgi_cache` ni `proxy_cache`; no se introdujo caché HTTP persistente ni una capa de caché compartida.
- Las tres repeticiones son respuestas del mismo proceso QGIS; no representan una caché fría del sistema de archivos. Se reportan las muestras y medianas y no se atribuye la diferencia a una caché HTTP caliente.
- El visor de terreno aislado ya tiene una caché LRU en memoria de cuatro texturas por extensión. No se cambió. No se añadieron datos ni espacio persistente.
- Se probó `ratio=1.5` y se descartó: solicitaba 2,25 veces más píxeles (1.895×1.720 frente a 1.263×1.146), aumentó la cobertura temporal de la imagen durante un zoom-out, pero no mejoró de forma reproducible el tiempo hasta la imagen final. Se conserva `ratio=1`.
- Combinar el mapa base QGIS con overlays fue descartado en la comparación preliminar: alteró una fracción pequeña de píxeles y no mejoró el tiempo frente a agrupar solo overlays.

## Revisión visual y alcance comprobado

En el navegador local se comprobó la vista 2D en Jaén con el fondo QGIS y SARAH3; se activaron límites, localidades, ríos y lagos, se verificó la opacidad personalizada, el orden intercalado y el retorno al orden anterior, se cambió temporalmente entre OSM y QGIS, y se hicieron acercamientos/alejamientos consecutivos. La consola del tab no reportó errores. Las preferencias de capas y el mapa base usados para la prueba se restauraron.

En la comprobación final, GIS volvió a cargar tras restaurar la sesión y mostró la cartografía propia con sus etiquetas en el navegador; OSM también cargó al seleccionarlo. `GetCapabilities` y `GetMap` respondieron HTTP 200 tanto directamente en QGIS Server como a través del proxy del frontend. No se reinició ni reconstruyó ningún servicio. En Docker, GIS backend y PostGIS estaban `healthy`; frontend GIS, QGIS Server y QWC2 estaban activos; frontend y backend DSS estaban activos; Model Forge y Decision Models Service estaban `healthy`.

No se alteraron los rásteres, los análisis, los estilos, las capas solares, NASA, DSS, `DrawingToolbar.tsx` ni la configuración de los servicios.

## Limitaciones

La comparación local cubre C–G para los servicios WMS de QGIS en cinco encuadres. No se obtuvieron métricas comparables de las teselas de OpenStreetMap o de los mapas vectoriales externos (A y B), ni contadores confiables de CPU/FPS, memoria del navegador, solicitudes obsoletas/canceladas o tiempo completo hasta el último fotograma del mapa. La API de navegador disponible no expuso esos contadores. Los tiempos de interacción del control de zoom incluyen el ciclo de automatización y no se reportan como tiempo de render.

La vista 3D general abrió, pero el relieve permaneció en estado de carga durante esta comprobación; por ello no se afirma una mejora 3D. Su implementación de MapLibre y la textura 3D aislada mantienen fuentes y ciclos de vida distintos y no se cambiaron. Las imágenes solares no se modificaron; los bloques visibles de SARAH3 a escalas pequeñas corresponden a su rejilla y no se clasificaron como respuestas obsoletas sin evidencia de desplazamiento. Un ensayo de estabilidad de capturas se descartó como métrica de carga: las capturas pueden coincidir antes de que llegue la imagen WMS.

La mejora demostrada corresponde a las solicitudes de overlays WMS del mapa 2D. No se afirma que toda la navegación ni cada fuente A–G sea perceptiblemente más rápida en todos los entornos.

## Regresiones

Pasaron `npm run test:map-wms-performance`, `test:solar-map`, `test:nasa-gibs`, `test:isolated-terrain-layers`, `test:high-resolution-imagery`, `test:global-terrain-contours`, `test:terrain-coordinate-projection`, `npm run typecheck`, `npm run build` y `git diff --check`. El build conserva la advertencia existente de chunks de producción mayores de 500 kB. La regresión focalizada cubre el orden, la opacidad al 100 %, el fallback por opacidad parcial, los overlays intercalados y la serialización de capas WMS.
