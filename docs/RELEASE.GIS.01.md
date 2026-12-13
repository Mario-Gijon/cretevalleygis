# RELEASE.GIS.01 — Validación integral de Crete Valley GIS

**Fecha:** 13 de diciembre de 2026
**Rama:** `feat/gis-dss-integration`
**Checkpoint inicial local/remoto verificado:** `0911b3d1ef8e81315510a39f2cfcd881d3b3671d`
**Conclusión:** **NO APTO para declarar completa la validación integral previa a la demostración.** El recorrido sintético principal funciona, pero quedan sin probar numerosos flujos esenciales y la comprobación visual NASA no permite confirmar la cobertura de la imagen.

## Alcance y protección de datos

La validación se hizo contra los servicios habituales y un proyecto sintético creado expresamente: `RELEASE.GIS.01 QA 20261213`. Se guardó una superficie de prueba en Jaén y se ejecutaron análisis nuevos. No se modificaron proyectos ni resultados históricos, DSS, secretos, configuración, código científico o datos cartográficos. No se aplicaron migraciones, no se regeneraron datasets y no se ejecutó el flujo de transferencia GIS–DSS.

No se introdujeron correcciones de código. Este documento es el único cambio de esta tarea que se publicará.

## Entorno y servicios

Docker Engine `29.10.1` quedó activo tras el arranque manual del usuario. En la comprobación final estaban en ejecución:

| Servicio | Estado observado |
|---|---|
| GIS frontend, `localhost:5177` | Contenedor activo; HTTP 200 |
| GIS backend, `localhost:7200` | Salud correcta: API responde y almacenamiento topográfico disponible |
| PostGIS | Contenedor saludable; revisión Alembic `0007_terrain_coverage_unverified`, consultada en modo lectura |
| QGIS Server, `localhost:8085` | Contenedor activo; WMS responde en las rutas de proyectos existentes |
| QWC2, `localhost:5176` | Contenedor activo |
| DSS frontend/backend, `localhost:5173` / `localhost:5000` | Contenedores activos; backend responde HTTP 200 |
| Decision Models Service, `localhost:7000` | Salud correcta |
| Model Forge, `localhost:7100` | Salud correcta |

La consulta de capacidades WMS de `world` y `solar`, también a través del proxy del GIS, devolvió HTTP 200. El WMS solar publica los cuatro productos existentes: ERA5 horizontal, ERA5 inclinación óptima, SARAH3 horizontal y SARAH3 inclinación óptima. No se ejecutó `qgis-world-data`; los recursos existentes estaban disponibles.

El arranque de Docker también inició contenedores de `real-jaen-analytics`, ajenos a Crete Valley. No se tocaron. Uno de sus contenedores de sports-data aparecía en reinicio; el dashboard y acquisition estaban activos. No es una incidencia atribuida al GIS.

## Conteo de evidencia

Los conteos siguientes son deliberadamente separados: no suman pruebas automatizadas y comprobaciones de navegador como si midieran la misma cobertura.

| Tipo de comprobación | PASS | FAIL | BLOCKED | NOT TESTED |
|---|---:|---:|---:|---:|
| Casos manuales concretos de navegador/HTTP enumerados abajo | 15 | 0 | 1 | — |
| Scripts únicos de regresión frontend | 27 | 0 | 0 | 0 |
| Pruebas backend ejecutadas en el contenedor aislado | 360 | 0 | 0 | 43 pruebas de integración omitidas por requerir fixture de DB/API desechable |
| Typecheck y build frontend | 2 | 0 | 0 | 0 |

El recuento no significa que se hayan recorrido manualmente todos los casos del inventario del supervisor. Las coberturas pendientes se detallan más abajo.

## Casos manuales ejecutados

| ID | Caso | Estado | Evidencia y resultado |
|---|---|---|---|
| M01 | Estado de Docker y stacks habituales | PASS | GIS y DSS en ejecución; PostGIS y servicios de modelos saludables. |
| M02 | Carga del GIS | PASS | `http://localhost:5177/` respondió HTTP 200 y abrió la aplicación autenticada. |
| M03 | Salud del backend GIS | PASS | `/health` respondió correctamente; almacenamiento topográfico disponible. |
| M04 | PostGIS y revisión instalada | PASS | Contenedor saludable; consulta de revisión de solo lectura. |
| M05 | Servicios DSS requeridos por sesión compartida | PASS | Backend HTTP 200, Decision Models Service y Model Forge saludables. No se probó transferencia de datos. |
| M06 | WMS geográfico | PASS | `GetCapabilities` de `world` respondió HTTP 200 y enumeró capas geográficas/terreno. |
| M07 | Productos solares WMS | PASS | `GetCapabilities` respondió HTTP 200 y enumeró los cuatro productos PVGIS. |
| M08 | Proyecto sintético y geometría | PASS | Se creó `RELEASE.GIS.01 QA 20261213`, se dibujó y guardó Área 1 en Jaén. Área triangular de 7,7 ha. |
| M09 | Análisis nuevo de superficie | PASS | Topografía y los cuatro productos solares terminaron; la ficha mostró análisis actualizado y guardado. Se observaron elevación media 737 m, pendiente media 30 %, desnivel máximo 66,2 m y valores solares 1768, 1967,8, 1884,3 y 2176,2 kWh/m²/año. |
| M10 | Recuperación persistente | PASS | Tras recargar la página, Área 1 y los cinco resultados seguían disponibles con los mismos valores. |
| M11 | Modelo 3D aislado | PASS | Se abrió el modelo basado en Copernicus DEM de 30 m; cuadrícula 324/324, rango 678,1–814,1 m y representación relativa. |
| M12 | Tema claro y oscuro | PASS | Se cambió entre ambos temas y se restauró el tema oscuro. |
| M13 | Transición del mapa general 2D/3D | PASS | 2D→3D→2D funcionó y conservó el encuadre. La accesibilidad del navegador confirmó MapLibre 3D; no se obtuvo captura fiable del canvas WebGL. |
| M14 | NASA MODIS Terra, fecha automática | PASS | La interfaz distinguió última publicación (2 dic 2026) y fecha efectiva anterior (1 dic 2026), indicando falta de observaciones recientes. |
| M15 | NASA VIIRS sin máscara verificable | PASS | La interfaz mostró explícitamente “Cobertura no verificable”; no se interpretó como imagen válida ni como ausencia confirmada. |
| M16 | Cobertura/mascara NASA sobre la región | BLOCKED | Las imágenes MODIS observadas en Jaén se veían oscuras/oliva y no permitieron distinguir con certeza contenido legítimo de falta de observaciones o transparencia de NoData. No se confirmó un defecto ni se alteraron píxeles. |

Se restauró el producto NASA predeterminado VIIRS, se dejó la capa NASA apagada y se retiró su tarjeta temporal. El navegador quedó abierto en el resumen de Área 1 del proyecto sintético, con sus análisis visibles.

## Regresiones automatizadas

### Frontend

Pasaron los 27 scripts únicos de regresión disponibles; `test:persistence` es alias de `test:projects-api` y no se contabiliza dos veces:

`terrain-model`, `isolated-terrain-layers`, `global-terrain-contours`, `terrain-coordinate-projection`, `high-resolution-imagery`, `nasa-gibs`, `shared-session`, `projects-api`, `persistent-analyses`, `objective-criteria`, `objective-comparisons`, `solar-objective-comparison`, `issue-preparation`, `issue-draft-generation`, `display-preferences`, `solar-map`, `map-wms-performance`, `cartographic-loading`, `solar-analysis`, `solar-persistence`, `surface-analysis-coordinator`, `geometry-operations`, `geometry-buffer`, `geometry-simplification`, `geometry-split`, `geometry-split-result` y `geometry-split-request`.

`npm run typecheck` pasó. `npm run build` pasó. El build avisó que algunos chunks superan 500 kB: bundle principal aproximado 1,526 kB, Terrain3DView 1,103 kB e IsolatedTerrainView 665 kB. No se hizo optimización porque queda fuera de esta validación.

### Backend

La suite unitaria ejecutada en un contenedor efímero, sin red y con el repositorio y datasets montados en solo lectura, terminó con **360 tests OK y 43 omitidos**. Los omitidos necesitan fixtures de integración DB/API; se mantuvieron omitidos para no escribir en las bases habituales. No se aplicaron migraciones ni se alteraron datos.

## Inventario funcional y pendientes

| Área | Estado | Cobertura comprobada y pendiente |
|---|---|---|
| Proyectos y persistencia | PASS parcial / NOT TESTED | Creación del proyecto sintético, guardado de un polígono y recuperación de análisis tras recarga. No se probaron conflictos ETag, cambios de proyecto con ediciones pendientes, paginación, eliminación, pérdida de respuesta ni recuperación de escritura. |
| Dibujo y geometrías | PASS parcial / NOT TESTED | Se dibujó una superficie triangular. Puntos, líneas, huecos, multipolígonos, geometrías degeneradas/autointersectadas, límites regionales y entradas inválidas no se probaron manualmente. |
| Navegación y mapas base | PASS parcial / NOT TESTED | Búsqueda de Jaén, encuadre local, capa PNOA y retorno 2D desde 3D. No se recorrieron individualmente todos los mapas base, Creta, antimeridiano, latitudes extremas ni coordenadas incorrectas. |
| Capas y composición | PASS parcial / NOT TESTED | Se inspeccionaron capas disponibles y NASA; WMS geográfico/solar respondió. No se validaron manualmente todas las combinaciones, orden, opacidades, fallbacks, reordenamiento, preferencias inválidas, indicadores lentos/fallidos o cargas simultáneas. |
| NASA GIBS | BLOCKED parcial | Se comprobó el control automático MODIS Terra, retroceso de fecha y estado VIIRS no verificable. MODIS Aqua y VIIRS NOAA-20/21 no se recorrieron en vivo. La transparencia/cobertura efectiva sigue sin conclusión visual para la zona. |
| Análisis topográfico | PASS parcial / NOT TESTED | Un análisis nuevo pequeño en Jaén, persistencia y modelo. No se cubrieron superficies medianas/regionales, huecos, multipolígonos, terreno plano, NoData real ni benchmark de recursos en esta sesión. |
| Análisis solar | PASS parcial / NOT TESTED | Los cuatro productos generaron y recuperaron valores para la misma superficie sintética. No se probaron en vivo casos de cobertura parcial/sin datos, bordes de celda, varias celdas o actualización selectiva de históricos. |
| Coordinador de análisis | PASS parcial / NOT TESTED | Ejecución inicial conjunta de cinco tareas y recuperación. Detener/reiniciar, fallos selectivos, cambio de proyecto durante cálculo, conexión interrumpida y carreras no se probaron manualmente. |
| Comparador independiente | NOT TESTED manual | Las regresiones de comparación topográfica/solar pasaron. No se revisó una matriz viva de dos áreas durante esta validación. |
| Operaciones geométricas | NOT TESTED manual | Pasaron regresiones enfocadas existentes; no se realizó vista previa/confirmación en navegador. |
| Mediciones, selección, inspector y perfiles | NOT TESTED manual | Regresiones frontend relacionadas pasaron; los recorridos interactivos no se repitieron. |
| Visor 3D general | PASS parcial / NOT TESTED | Transición de vista y regreso; no se inspeccionaron visualmente capas, cámara, herramientas ni cargas en el canvas 3D. |
| Visor 3D aislado | PASS parcial / NOT TESTED | Modelo persistido del área sintética, elevación y preferencias básicas. Huecos, multipolígonos, texturas NASA/solar, cierre/reapertura repetida y liberación de WebGL no se cubrieron. |
| Seguridad y fallos | NOT TESTED manual | Hay regresiones automatizadas; no se inyectaron 401/403, 404, 409/412, 422, 503, timeout, caída de proveedores o PostGIS. |
| Responsive y accesibilidad | NOT TESTED | No se probaron 1024×768 ni 390×844, ni teclado/lector más allá de inspección AX del estado básico. |
| Rendimiento y recursos | NOT TESTED | No se midieron carga, memoria o CPU de navegador/servicios ni análisis regional. El benchmark automatizado existente de contornos no sustituye esas medidas. |
| GIS–DSS | PASS operativo / NOT TESTED transferencia | La sesión compartida y servicios estaban disponibles. No se probaron transferencia, creación de Issues ni publicación, conforme al alcance. |

## Defectos, riesgos y limitaciones

- **P0 confirmados:** ninguno.
- **P1 confirmados:** ninguno en los flujos concretos ejecutados.
- **P2/observación:** chunks del frontend superiores al umbral de 500 kB; puede aumentar el coste de carga inicial en equipos o redes lentos. No se midió impacto de usuario en esta sesión.
- **Bloqueo de validación:** no se pudo determinar visualmente si la escena MODIS oscura de Jaén representaba observaciones legítimas o NoData correctamente enmascarado. Se requiere comprobación con teselas/mascara GIBS verificables antes de afirmar el comportamiento.
- **Cobertura insuficiente:** varias áreas esenciales del inventario release no se ejercitaron manualmente; 43 pruebas de integración backend requieren fixtures DB/API aislados y quedaron omitidas. Por ello, no se certifica el conjunto completo.
- **Rendimiento:** no hay mediciones nuevas de RAM/CPU ni tiempos end-to-end para el análisis sintético/regional.

## Cambios locales preexistentes y versión presentada

Se conservaron sin cambios y fuera del commit:

- `Frontend/src/components/CartographicLayerPanel.tsx`: al pulsar una tarjeta visual activa, la retira de “Capas activas”; el switch del panel sigue siendo el control de desactivación.
- `Frontend/src/components/DrawingToolbar.tsx`: añade instrucciones visibles para la herramienta Explorar.

Ambos cambios son locales, no están publicados en el checkpoint remoto y no se incorporan a este commit. El navegador de desarrollo ejecuta la copia local, por lo que la revisión actual sí puede mostrarlos; una versión desplegada desde el SHA remoto no los incluye.

## Conclusión de preparación

**NO APTO para declarar RELEASE.GIS.01 integralmente validado o libre de bloqueos.** El recorrido de demostración más importante —proyecto sintético, geometría guardada, cinco análisis persistidos y modelo 3D disponible— pasó, y todos los scripts frontend y las pruebas backend ejecutables pasaron. Sin embargo, la matriz amplia de casos no fue recorrida por completo, permanecen 43 pruebas de integración omitidas y no se resolvió la observación visual de cobertura NASA. La aplicación queda operativa para revisión manual del flujo sintético; esta evidencia no debe presentarse como certificación completa.

No se realizaron cambios de producto, no se inició DEMO.03 ni 04D y no se modificó el repositorio DSS.
