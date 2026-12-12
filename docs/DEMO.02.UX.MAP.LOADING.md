# DEMO.02.UX.MAP.LOADING — Indicadores de carga cartográfica

Fecha: 12 de diciembre de 2026
Rama: `feat/gis-dss-integration`
Checkpoint inicial: `0820be73c8eab1ad4d98845bd18db4f2cadcbc8e`

## Diseño

`Frontend/src/lib/cartographic-loading.ts` mantiene un registro ligero de solicitudes por capa lógica. Cada petición tiene un token propio; varias teselas de la misma capa cuentan como una sola capa en la interfaz, y una respuesta antigua no puede terminar el token de una fuente nueva. Una WMS compuesta puede asociarse a varios identificadores lógicos, de modo que tanto el resumen global como las tarjetas representan los overlays que contiene.

`CartographicLoadPresentationController` separa las solicitudes reales de su presentación. Solo publica cargas que superan el retraso, conserva visible el mensaje el tiempo mínimo y mantiene un breve margen entre solicitudes consecutivas. No calcula porcentajes ni anuncia un estado de éxito.

El componente crea el controlador en el efecto de montaje y lo vuelve a crear tras su limpieza. Así el replay de efectos de React StrictMode en desarrollo no deja una instancia ya dispuesta.

## Fuentes y eventos

- **OpenLayers 2D**: `tileloadstart/end/error` para fuentes XYZ, OSM, NASA, imágenes de estilo vectorial, relieve y fuentes de teselas; `imageloadstart/end/error` para ImageWMS, QGIS, solar y overlays. Los listeners se vuelven a enlazar al cambiar la fuente y se retiran al destruir el mapa. Las fuentes agrupadas publican los identificadores geográficos visibles; el fallback individual conserva sus propios tokens.
- **MapLibre 3D general**: `sourcedataloading` y `sourcedata` identifican fuentes pendientes; `isSourceLoaded` y `idle` resuelven la carga de la fuente completa, sin tratar la primera tesela como fin del encuadre. `load` y `style.load` cubren la inicialización y el cambio de estilo. Las fuentes dinámicas NASA, solar y de alta resolución reciben IDs con revisión de estilo y generación, así las respuestas de un producto anterior no terminan la revisión actual.
- **Visor de terreno aislado**: reutiliza el indicador y los IDs lógicos de las texturas que ya expone el visor. Su indicador general aparece cuando el modelo utilizable ya está preparado; el indicador específico de carga inicial del modelo permanece como única señal durante esa fase. No se convierte la generación local de curvas en una carga de red.

El registro del mapa no realiza polling ni crea solicitudes de disponibilidad. Los estados existentes de error, cancelación, cobertura y desactivación conservan sus mensajes. El código de presentación excluye capas ocultas y estados terminales. Las cancelaciones normales de MapLibre (`AbortError`) no se presentan como error. Un watchdog de 20 s libera una solicitud sin terminal para que el indicador no quede indefinido; no declara que la fuente haya cargado ni transforma el timeout visual en un error de cobertura.

## Política visual y accesibilidad

Las constantes están centralizadas en `CARTOGRAPHIC_LOADING_TIMING`:

| Parámetro | Valor |
| --- | ---: |
| Aparición | 300 ms |
| Visibilidad mínima | 400 ms |
| Mensaje de carga prolongada | 5 s |
| Margen entre solicitudes | 180 ms |
| Watchdog de solicitud | 20 s |

El mensaje global es compacto, tiene `pointer-events: none`, no oscurece el mapa ni mueve controles. El spinner individual se sitúa en el encabezado de su tarjeta y no duplica el texto de carga del ajuste. El componente global usa `role="status"`, `aria-live="polite"` y `aria-atomic="true"`; `prefers-reduced-motion` detiene la animación.

El coste adicional es un conjunto de listeners y temporizadores ligados al ciclo de vida de cada fuente, más actualizaciones React solo al entrar o salir una capa lógica del conjunto pendiente. No hay temporizadores periódicos, consultas adicionales, eventos por fotograma ni dependencias nuevas.

## Regresiones

En `Frontend/`:

- `npm run test:cartographic-loading`
- `npm run test:map-wms-performance`
- `npm run test:solar-map`
- `npm run test:nasa-gibs`
- `npm run test:isolated-terrain-layers`
- `npm run test:high-resolution-imagery`
- `npm run typecheck`
- `npm run build`
- `git diff --check`

La prueba específica usa un scheduler determinista para cargas cortas, demora, duración mínima, continuidad, concurrencia lógica y umbral prolongado; fuentes simuladas cubren WMS agrupado, fallback individual, deduplicación, error, cancelación, reemplazo de producto, destrucción y watchdog.

## Revisión en navegador y límites

Se revisaron en directo el mapa base Crete Valley GIS y NASA VIIRS en 2D, la respuesta de fechas MODIS Terra con cobertura y fecha efectiva, y el mapa 3D general mientras aparecía la señal propia `Cargando relieve…`; esa carga no produjo un segundo indicador de modelo. Los cambios de estilo 3D y sus cargas rápidas no mostraron un aviso fugaz. La superficie sintética seleccionada tenía el resumen topográfico recuperado, pero `Ver terreno en 3D` estaba deshabilitado; por ello no se pudo abrir el visor aislado sin lanzar un análisis que alteraría datos.

La sesión CUA no permitió interceptar o ralentizar respuestas del navegador. Las transiciones reales terminaron antes del umbral de 300 ms, por lo que no se pudo observar en directo la aparición del indicador global durante una carga cartográfica lenta; esa presentación se valida con el scheduler determinista. La capacidad de viewport se configuró a 390×844, pero la página siguió exponiendo `window.innerWidth=1375` y `innerHeight=943`; no se considera esa ejecución una validación móvil. Tampoco se validaron en directo OSM/vector tiles, capas solares ERA5/SARAH3, overlays geográficos, MODIS Aqua ni una respuesta de red fallida/lenta. Los eventos lentos, de error, cancelación, fuente reemplazada y cleanup sí tienen cobertura de regresión determinista. No se guardaron capturas fuera del historial visual del navegador.

El build terminó correctamente; Vite conserva la advertencia existente de chunks mayores de 500 kB. No se modificaron calidad, estilos, fuentes, texturas, rásteres, cálculos, configuraciones de servicios, DSS, datos persistentes ni `DrawingToolbar.tsx`.
