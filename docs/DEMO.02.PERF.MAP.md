# DEMO.02.PERF.MAP — Diagnóstico y agrupación de capas WMS

Fecha de revisión: 12 de diciembre de 2026
Rama: `feat/gis-dss-integration`
Checkpoint inicial para DEMO.02.PERF.MAP.1: `5246332c0112d0d01c141d4b40da60a0178e3790`

## Hallazgo y cambio

El mapa 2D mantenía fuentes ImageWMS separadas para límites, localidades, ríos y lagos, aunque comparten el endpoint `/qgis/ogc/world`, la extensión, el CRS, el tamaño de imagen y la transparencia. En la prueba local, cuatro respuestas individuales tardaron de forma consistente más que una sola solicitud con las mismas capas. Se agregó una fuente compuesta que se activa únicamente cuando dos o más capas geográficas visibles:

- están contiguas en el orden de composición visible;
- tienen opacidad exactamente del 100 %;
- se serializan en orden inverso entre grupos para respetar el orden de composición visible.

OpenLayers asigna el z-index más alto a la primera capa elegida por el usuario. QGIS WMS dibuja `LAYERS` desde el primer elemento (fondo) hasta el último (frente), por lo que `geographicOverlayWmsLayers()` invierte los grupos, pero conserva el orden de variantes `110m,50m,10m` dentro de cada capa. La imagen compuesta se sitúa en la posición de la primera capa visible del grupo. En cualquier otro caso se conservan las fuentes individuales. Cambiar el mapa base no fuerza una recarga redundante de overlays, que son independientes del fondo. La resolución, HiDPI, interpolación, estilos y transparencia siguen iguales.

La respuesta de un grupo compuesto queda identificada por los overlays solicitados y la revisión del encuadre activa al iniciar la petición. Un movimiento invalida esa revisión. Una respuesta o fallo antiguo no cambia la disponibilidad ni desactiva un grupo actual; el fallback individual solo se activa ante un fallo vigente.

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

Los PNG de Jaén usados en el ensayo anterior quedaron fuera de Git en `/tmp/cretevalley-map-perf/`. Su comparación **AE = 0** correspondía a un encuadre donde las capas no se solapaban; por sí sola no podía detectar una inversión de orden. Esa comprobación no se usa como evidencia de corrección visual.

En DEMO.02.PERF.MAP.1 se contrastó QGIS Server real (EPSG:3857, PNG transparente, 1263×1146, DPI 117) con capas superpuestas y dos escalas. En el encuadre regional del lago Lemán, `[ríos,lagos]` y `[lagos,ríos]` produjeron salidas distintas: el orden corregido deja ríos por encima de lagos y coincide con el orden previsto; el orden anterior no. La diferencia entre los dos GETMap agrupados fue pequeña pero no nula (3,2×10⁻⁵ en la métrica normalizada de ImageMagick). En el encuadre urbano estrecho no había píxeles compartidos entre ambos grupos. Para límites/localidades en Chipre, el cambio de orden fue imperceptible en el encuadre urbano y mínimo en el regional (9,95×10⁻⁸ normalizado). Los PNG de overlay tienen canal alfa y fondo transparente (`alpha=0` en píxeles vacíos); se compusieron sobre el GetMap base del mismo BBOX y se inspeccionaron los bordes. No se observó pérdida material de etiquetas/geometría ni halo. Las diferencias agrupado/individual por colocación de etiquetas son pequeñas; los comparadores no miden equivalencia semántica.

La regresión focalizada ahora exige el orden WMS exacto para `[límites,localidades]`, `[ríos,lagos]` y su inversión, y verifica que las variantes internas no se inviertan. También prueba que una petición con grupo o encuadre anterior ya no es vigente.

## Infraestructura, caché y recursos

- El contenedor ejecuta un solo proceso `qgis_mapserv.fcgi`; los ocho procesos worker son Nginx, no servidores QGIS adicionales. `QGIS_SERVER_PARALLEL_RENDERING=true` y `QGIS_SERVER_MAX_THREADS=2` ya estaban activos. El límite original era 1 CPU y 1 GiB.
- Se midieron tres rondas de ocho GETMap concurrentes por límite. Cada ronda usó ocho BBOX próximos pero distintos, EPSG:3857, 1263×1146, DPI 117, los cuatro grupos geográficos y el mismo WMS. Las 24 respuestas por configuración fueron HTTP 200 y mantuvieron los tamaños de las imágenes por encuadre.

| Límite QGIS | Mediana de pared por 8 solicitudes | CPU cgroup usada en 3 rondas | Periodos con throttling | Pico de memoria observado |
| ---: | ---: | ---: | ---: | ---: |
| 1 CPU | 1,918 s | 5,77 s | 49/59; 0,565 s limitados | 265,6 MiB |
| 2 CPU | 1,692 s | 5,57 s | 0/51 | 265,5 MiB |
| 4 CPU | 1,655 s | 5,54 s | 0/51 | 265,4 MiB |

El límite de 2 CPU redujo el tiempo mediano aproximadamente un 11,8 % frente a 1 CPU y eliminó el throttling de esa carga. Subir de 2 a 4 CPU solo mejoró otro 2,2 %. El uso observado de CPU fue ~102 % con el límite de 1 y ~110–115 % con 2/4. La memoria permaneció cerca de 265 MiB, lejos del límite de 1 GiB. Por eso `compose.yaml` ahora limita `qgis-server` a 2 CPU. Se mantuvo 1 GiB y no se modificó `qgis-world-data`. Se recreó únicamente `qgis-server` con la imagen existente y `--no-deps`; no se reconstruyó la imagen ni se ejecutó el preparador de datos.

- Las respuestas GetCapabilities/GetMap revisadas no incluían `Cache-Control`, `Expires`, `ETag`, `Last-Modified`, `Age`, `Server-Timing` ni `X-Cache`. La configuración Nginx inspeccionada no tenía `fastcgi_cache` ni `proxy_cache`.
- Ocho repeticiones simultáneas de la URL GetMap idéntica devolvieron ocho PNG de 93.009 bytes y consumieron ~1,89 segundos de CPU en QGIS; no había indicador HTTP de HIT. Las consultas WMS completas incluyen BBOX y dimensiones, que cambian al desplazar o ampliar el mapa. No se añadió caché HTTP persistente porque no se demostró reutilización suficiente ni una infraestructura de invalidación segura.
- Los números del ensayo inicial de secuencias repetidas son tiempos del mismo proceso QGIS y no una prueba de caché fría del sistema de archivos ni de aciertos HTTP.
- El visor de terreno aislado ya tiene una caché LRU en memoria de cuatro texturas por extensión. No se cambió. No se añadieron datos ni espacio persistente.
- Se probó `ratio=1.5` y se descartó: solicitaba 2,25 veces más píxeles (1.895×1.720 frente a 1.263×1.146), aumentó la cobertura temporal de la imagen durante un zoom-out, pero no mejoró de forma reproducible el tiempo hasta la imagen final. Se conserva `ratio=1`.
- Combinar el mapa base QGIS con overlays fue descartado en la comparación preliminar: alteró una fracción pequeña de píxeles y no mejoró el tiempo frente a agrupar solo overlays.

## Revisión visual y alcance comprobado

El navegador se midió en un viewport de 971×881 CSS px, `devicePixelRatio=1,3`, centro `[-512069.7,4516049.5]` y un zoom de 1:1.507.320 a 1:753.660. Al terminar el gesto de zoom, la versión anterior tardó 911 ms en completar el render (1.087 ms desde el inicio del gesto), con dos ImageWMS simultáneas. Después del cambio de orden, a 1 CPU, el render tardó 957 ms desde el fin del gesto (1.145 ms total). Con QGIS a 2 CPU, la muestra equivalente fue 1.009 ms desde el fin (1.193 ms total). Los TTFB de las dos fuentes cambiaron entre muestras y el navegador dejó de exponer detalles de recursos en recorridos posteriores. Son muestras únicas por estado, con variación de red y caché del navegador; no prueban una mejora de navegación. **No se demuestra una mejora perceptible del navegador**.

En la muestra anterior, las fuentes base/overlay terminaron en 640/900 ms, con TTFB de 563/779 ms y transferencias de 13.467/15.924 bytes. Después del cambio, sus eventos ImageWMS registraron 662/892 ms a 2 CPU; el navegador no expuso TTFB/bytes en esa muestra. Al activar SARAH3 en 2D se vio un evento de carga de 750 ms, sin TTFB disponible. OpenStreetMap cargó y se inspeccionó, pero el recorrido usó tiles ya presentes en caché y no dio métricas comparables. Los cuatro overlays se probaron en composición y el selector entre OSM/QGIS funcionó.

La vista general 3D se abrió y mostró el terreno con SARAH3 y las etiquetas. La instrumentación de tiempo temporal solo medía eventos de OpenLayers 2D, así que no hay una cifra de render 3D comparable. El código temporal se retiró y GIS se recargó para verificar que el panel de trazas no permanecía. `GetCapabilities` y `GetMap` respondieron HTTP 200 después de recrear QGIS Server. Los demás servicios GIS y DSS permanecieron levantados.

No se alteraron rásteres, análisis, estilos, capas solares, NASA, DSS, dependencias, datasets ni `DrawingToolbar.tsx`. El único cambio de configuración fue el límite de CPU de `qgis-server` sustentado por las mediciones anteriores.

## Limitaciones

La prueba del servidor no mide la navegación normal con una o dos peticiones por encuadre, sino una ráfaga de ocho GETMap; el beneficio de CPU no se tradujo en una mejora demostrada en la muestra única del navegador. La instrumentación no pudo medir de forma completa memoria/FPS del navegador, decodificación por capa ni las solicitudes de tiles externos; tampoco permite afirmar que interrumpir una petición del navegador detenga QGIS Server. No se midió presión de disco. Las solicitudes ImageWMS completadas después de cambios rápidos se observaron como antiguas en las trazas, pero no se midió el CPU restante del lado servidor.

La medida 3D es visual, sin tiempo comparable. El visor 3D general y la textura aislada mantienen fuentes y ciclos de vida distintos y no se optimizaron. Las imágenes solares no se modificaron; la rejilla visible de SARAH3 corresponde al producto y no se alteró.

La mejora de 11,8 % corresponde a carga concurrente controlada en QGIS Server con ocho encuadres; no se afirma que toda la navegación ni cada fuente A–G sea perceptiblemente más rápida.

## Regresiones

Pasaron `npm run test:map-wms-performance`, `test:solar-map`, `test:nasa-gibs`, `test:isolated-terrain-layers`, `npm run typecheck`, `npm run build` y `git diff --check`. La regresión focalizada cubre el orden WMS inverso, variantes, orden de usuario, opacidad al 100 %, fallback por opacidad parcial, overlays intercalados y revisión de solicitudes obsoletas. El build terminó correctamente y conserva la advertencia de chunks mayores de 500 kB.
