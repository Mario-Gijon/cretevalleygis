# DEMO.02.UX.COMPARISON — Comparación de áreas

## Cambios de interfaz

- En el GIS independiente, la comparación es una consulta de las áreas actuales. No carga, crea ni actualiza borradores de `objective_comparisons`; se puede cerrar sin guardar. Reutiliza análisis disponibles únicamente cuando corresponden a la identidad y revisión actuales.
- La cabecera reúne título y selección activa; la configuración de áreas y criterios queda bajo «Editar selección» y la matriz ocupa el espacio principal.
- La acción principal analiza solo las áreas pendientes. La comparación exploratoria no presenta acciones de guardado, mensajes de cambios sin guardar ni avisos para persistir geometrías por causa de la matriz.
- El guardado de borradores y la recuperación de publicaciones inmutables siguen disponibles en el contexto explícito GIS–DSS. El borrador conserva su previsualización, fingerprint, ETag y control de concurrencia; «Publicaciones DSS» da acceso secundario a las publicaciones históricas.
- La matriz permite filtrar las categorías disponibles, mantiene áreas en columnas, criterios en filas y sus unidades/valores, y muestra separadores discretos al cambiar de categoría.
- Las coberturas completas dejan de repetirse en cada celda. La cobertura parcial, incidencias, estados no disponibles, obsolescencia y procedencia técnica continúan visibles o accesibles desde los detalles de celda.
- La explicación de inclusión de píxeles por centro se consulta una sola vez desde el icono de información. Ese método ya no se cuenta como incidencia; las demás advertencias siguen mostrándose y la procedencia técnica conserva el aviso original.
- Si se elimina un área en el GIS independiente mientras el comparador está abierto, deja de formar parte de la selección. Los snapshots históricos de la integración DSS permanecen intactos.

## Garantías preservadas

No se eliminan tablas, endpoints, migraciones, comparaciones guardadas ni snapshots. La previsualización y el guardado siguen usando los endpoints existentes solo en el contexto GIS–DSS explícito. Antes de guardar se obtiene una matriz del servidor y se envía su fingerprint esperado. Los conflictos de versión y escrituras inciertas siguen usando sus controles actuales; no se reintenta una escritura incierta a ciegas. La publicación continúa requiriendo una comparación guardada confirmada y su ETag. No se modifican criterios, unidades, algoritmos, valores ni contratos backend.

## Categorías

La comparación independiente del GIS combina sus 21 criterios locales con los cuatro criterios solares que se describen a continuación. El flujo GIS–DSS continúa usando únicamente el catálogo formal del backend y no admite estos identificadores locales.

## Validación de este cambio

- `npm run typecheck`
- `npm run test:objective-comparisons`
- `npm run build`
- `git diff --check`

En la comprobación del checkpoint anterior, el navegador local mostró una matriz de 2 áreas, el filtro «Pendientes» y su restauración a «Todas», el estado de incidencias y el acceso al historial. No se modificaron geometrías, análisis ni comparaciones.

En esta actualización, el navegador local (tema oscuro, 1360 × 943) mostró una matriz con valores existentes, el texto solicitado en la ayuda contextual y ninguna incidencia metodológica. En el árbol accesible no aparecen «Guardar comparación», «Historial» ni controles de persistencia en el GIS independiente. La selección quedó expandida para comprobar áreas y criterios; no se escribieron datos ni se abrió el flujo de publicación DSS.

Validación ejecutada en este cambio:

- `npm run typecheck` — correcto.
- `npm run test:objective-comparisons` — correcto.
- `npm run build` — correcto; Vite conserva su aviso existente sobre chunks JavaScript mayores de 500 kB.
- `git diff --check` — correcto.

Limitación: no se realizó una transferencia DSS en vivo ni se alteró una comparación guardada para probar publicación; se mantuvieron intactas las funciones de previsualización, guardado y publicación con ETag/fingerprint. El tema claro y los viewports reducidos no se volvieron a revisar.

## DEMO.02.UX.COMPARISON.2 — Selección simplificada

- La selección independiente muestra las áreas del proyecto en orden estable, con casillas compactas y estado de análisis. El orden histórico y sus controles siguen disponibles en el flujo GIS–DSS.
- Los criterios aparecen por categoría; «Todos» y «Ninguno» funcionan globalmente y dentro de cada categoría. Las categorías empiezan plegadas y los criterios independientes siguen su orden canónico.
- La configuración usa una sola zona de desplazamiento vertical; se distribuye en dos columnas en escritorio y en una columna en pantallas estrechas. Se eliminó la lista duplicada de criterios seleccionados.
- Las ayudas visibles usan descripciones sencillas; las definiciones y unidades científicas no se modificaron.

Validación del refinamiento:

- `npm run typecheck` — correcto.
- `npm run test:objective-comparisons` — correcto.
- `git diff --check` — correcto.
- Navegador en tema oscuro, 1360 × 943: selección y deselección de áreas con actualización de la matriz; selección individual, «Todos» y «Ninguno» de categoría y global; filtro «Pendientes» y vuelta a «Todas». Se restauró la selección inicial y no se escribieron datos.
- Al expandir las cuatro categorías se comprobó el desplazamiento único de la configuración. La vista final quedó en la matriz con «Editar selección» plegado.

Limitación: el comportamiento vertical en pantallas estrechas está definido por el breakpoint de 720 px, pero no se verificó en un viewport móvil real durante esta iteración.

## DEMO.02.COMPARISON.SOLAR — Criterios de irradiación

- La matriz independiente amplía de 21 a 25 criterios con ERA5 · Horizontal, ERA5 · Inclinación óptima, SARAH3 · Horizontal y SARAH3 · Inclinación óptima. Cada valor representa la media anual ponderada de irradiación para el producto exacto y el período 2014–2024, en kWh/m²/año.
- Las celdas consultan los resultados solares en memoria de la revisión geométrica actual o recuperan snapshots persistidos que coinciden en proyecto, geometría, revisión, producto, fuente, plano, período, unidad, disponibilidad y versión científica. Los resultados obsoletos, no disponibles, sin datos, parciales, incompatibles y pendientes se distinguen; un valor ausente nunca se convierte en cero.
- El catálogo solar expone la versión del algoritmo que sirve el backend, obtenida de la constante del motor vigente. Las celdas antiguas conservan su valor visible como referencia, llevan una marca de versión y no se consideran comparables hasta actualizarse; no se codifica una versión de algoritmo en el frontend.
- Los snapshots guardados se consultan al seleccionar criterios solares. Los análisis faltantes solo se ejecutan tras pulsar «Analizar pendientes», secuencialmente y mediante el controlador solar existente. «Actualizar y guardar» recalcula solo resultados antiguos o incompatibles; en áreas persistidas añade una nueva entrada al historial, sin reemplazar snapshots anteriores. Las áreas locales siguen admitiendo análisis temporales.
- La comparación independiente no guarda matrices ni publica al DSS. Las incidencias de cobertura parcial y ausencia de datos se conservan incluso cuando se indica que el método aún no permite comparar un valor.
- La categoría Energía solar aparece en la selección, en el filtro y en la matriz independiente. Los cuatro criterios solares locales no se incorporan al catálogo, al borrador ni a la publicación GIS–DSS.

Validación focalizada de esta actualización:

- `npm run typecheck`
- `npm run test:objective-comparisons`
- `npm run test:solar-analysis`
- `npm run test:solar-persistence`
- `npm run test:solar-objective-comparison`
- `git diff --check`
- En navegador, el proyecto sintético `04C.4B Validación solar 20261205` abrió el comparador con Área 4 y Área 5. Las cuatro filas solares se consultaron sin cambiar fuentes; Área 5 conserva además su aviso de cobertura parcial para SARAH3.
- La selección confirmó cuatro criterios solares y el total de 25. Se comprobó el estado pendiente en otras áreas del proyecto, sin iniciar cálculos ni escribir datos.

Limitación de validación anterior: el proyecto sintético disponible contiene dos áreas con productos solares, pero sus versiones científicas no coinciden. El ajuste DEMO.02.COMPARISON.SOLAR.FIX separa la vigencia del motor de los datos válidos y permite actualizar y guardar explícitamente los resultados antiguos.
