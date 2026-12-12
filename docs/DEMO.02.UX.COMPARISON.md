# DEMO.02.UX.COMPARISON — Comparación de áreas

## Cambios de interfaz

- Se presenta una única pantalla de comparación. El modo local y el persistente siguen siendo internos para conservar el cálculo orientativo, la recuperación de borradores y la persistencia verificada.
- La cabecera reúne título y selección activa; la configuración de áreas y criterios queda bajo «Editar selección» y la matriz ocupa el espacio principal.
- La acción principal analiza solo las áreas pendientes. «Guardar comparación» obtiene la revisión validada del servidor y guarda con su fingerprint; no se guardan geometrías ni análisis por esta acción.
- El historial, las publicaciones, la consulta del borrador y la publicación inmutable quedan en un acceso secundario. «Importar al DSS» solo aparece en el flujo de integración DSS.
- La matriz permite filtrar las categorías disponibles, mantiene áreas en columnas, criterios en filas y sus unidades/valores, y muestra separadores discretos al cambiar de categoría.
- Las coberturas completas dejan de repetirse en cada celda. La cobertura parcial, incidencias, estados no disponibles, obsolescencia y procedencia técnica continúan visibles o accesibles desde los detalles de celda.
- La explicación metodológica se consulta desde el icono de información de la cabecera.

## Garantías preservadas

La previsualización y el guardado continúan usando los endpoints existentes. Antes de guardar se obtiene una matriz del servidor y se envía su fingerprint esperado. Los cambios de fingerprint, conflictos de versión, escrituras inciertas y comparaciones guardadas se reconcilian por los flujos existentes; nunca se reintenta una escritura incierta a ciegas. No se modifican criterios, unidades, algoritmos, valores, snapshots ni contratos backend. Guardar la comparación sigue requiriendo una acción explícita del usuario.

## Categorías y limitaciones

El catálogo del comparador GIS (`Backend/app/objective_criteria.py`) publica actualmente Geometría, Elevación, Pendientes y Orientación de laderas. La categoría Energía solar está disponible en la preparación de Issues para DSS, pero no forma parte del catálogo de comparación GIS de esta rama. Por tanto, el filtro muestra las categorías que devuelve el catálogo y no incorpora criterios solares a esta pantalla.

## Validación de este cambio

- `npm run typecheck`
- `npm run test:objective-comparisons`
- `npm run build`
- `git diff --check`

En el navegador local, a 1360 × 943 y con tema oscuro, se comprobó una matriz de 2 áreas, el filtro «Pendientes» y su restauración a «Todas», la ayuda metodológica, el estado de incidencias y el acceso al historial. El proyecto de la sesión tenía geometrías seleccionadas aún no guardadas, por lo que Guardar comparación permaneció deshabilitado; no se modificaron geometrías, análisis ni comparaciones. El historial de ese proyecto no contenía publicaciones.

No se pudo ajustar el viewport del navegador a 390 × 844 ni verificar visualmente el tema claro con esta sesión; las reglas responsive usan los tokens de tema existentes. La comprobación de guardado y del flujo DSS no se ejecutó en este proyecto para evitar escribir datos.
