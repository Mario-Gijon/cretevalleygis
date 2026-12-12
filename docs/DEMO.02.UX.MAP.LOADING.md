# DEMO.02.UX.MAP.LOADING — Indicadores de carga cartográfica

Fecha: 12 de diciembre de 2026
Rama: `feat/gis-dss-integration`
Checkpoint inicial de este refinamiento: `8d44ae1c68b321c0b9477ce499af83085ee24210`

## Refinamiento 1

- Las tarjetas usan un controlador independiente por capa activa visible: esperan 300 ms antes de mostrar el spinner y conservan la señal durante al menos 400 ms. La ventana de finalización agrupa ráfagas breves; los estados ocultos, retirados o de otro visor se limpian inmediatamente. El icono ocupa el espacio reservado del encabezado, por lo que su aparición no desplaza el título ni los controles.
- Las solicitudes rastreadas pasan a `uncertain` a los 20 s sin respuesta terminal. Se conserva la solicitud pendiente y se reemplaza el spinner animado por un reloj estático con mensaje de demora; no se afirma que la capa haya terminado ni se inventa un error. La primera respuesta posterior válida restablece el seguimiento. Los estados de carga heredados, sin token rastreable, también caducan como inciertos a los 20 s. No hay polling ni solicitudes de comprobación.
- Los inicios de la misma tesela o imagen se deduplican mientras la petición está activa. Una nueva carga después de un terminal o del watchdog crea una generación distinta; las respuestas terminales consumen la cola de intentos en orden, de modo que una respuesta antigua no finaliza una petición posterior. Error, cancelación, fin correcto, incertidumbre y cleanup tienen estados distintos. Al retirar listeners o destruir un visor se limpian tokens y temporizadores.
- `DrawingToolbar.tsx` mantiene su cambio local preexistente sin tocarse y queda fuera del commit.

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

La prueba específica usa un scheduler determinista para cargas rápidas, retraso de 300 ms, visibilidad mínima de 400 ms, continuidad, concurrencia lógica, demora e incertidumbre a 20 s. Fuentes simuladas cubren WMS agrupado, fallback individual, inicios duplicados por identidad, reintentos, respuestas tardías, error, cancelación, reemplazo de producto, limpieza de fuentes compartidas y watchdog.

## Revisión en navegador y límites

En la sesión GIS autenticada se abrió el proyecto sintético `Test 2` (vacío), se activó Energía solar SARAH3, se comprobó su representación real y se observó que la carga rápida no dejó un spinner fugaz. Después se restauraron su estado apagado y el tema oscuro originales. Se comprobó la transición 2D–3D–2D y la aparición de la vista general 3D; el cambio no produjo errores visibles. Temas claro y oscuro revisados. Para el viewport móvil se fijaron 507×1097 píxeles físicos debido a `devicePixelRatio=1.3`; la página reportó 390×844 CSS px y `documentElement.scrollWidth=390`, sin desbordamiento horizontal. La vista GIS quedó restaurada en 2D y con el tema y las capas previas.

Se preparó Playwright 1.64 desde el caché npm, sin añadir dependencias al repositorio, y se interceptaron solicitudes WMS para retrasarlas 1,2 s. El contexto Playwright nuevo no tenía la sesión del navegador del usuario: al abrir GIS recibió 401 y redirigió a la pantalla de login de DSS (`localhost:5173`). La API del navegador compartido permite inspeccionar e interactuar con la página, pero no interceptar rutas; el atajo de DevTools tampoco abrió herramientas. Por eso la demora controlada solo se observó a nivel de solicitudes en la sesión no autenticada, no visualmente dentro de la aplicación autenticada.

Queda pendiente observar visualmente, con una sesión autenticada y una ruta de red interceptable, los estados de energía solar lenta, capas simultáneas, más de 20 s, cancelación por paneo, ocultación durante carga, error y recuperación, y el icono de incertidumbre. También queda pendiente probar el visor 3D aislado; en esta sesión no se abrió para evitar iniciar un análisis o cambiar datos persistidos. Las transiciones, carreras, estados terminales, watchdog y limpieza sí están cubiertos por las regresiones deterministas. No se archivaron capturas en disco; la herramienta de navegador compartido mostró las capturas durante la revisión, y Playwright guardó únicamente una imagen temporal de la redirección de login en `/tmp/gis-loading-desktop.png`.

Las seis regresiones focalizadas, typecheck, build y `git diff --check` terminaron correctamente. Vite conserva la advertencia de chunks mayores de 500 kB. No se modificaron calidad, estilos, fuentes, texturas, rásteres, cálculos, configuraciones de servicios, DSS ni datos persistentes. `DrawingToolbar.tsx` conserva intacto su cambio local y no se publicará.
