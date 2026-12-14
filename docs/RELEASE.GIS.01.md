# RELEASE.GIS.01 — Validación integral de Crete Valley GIS

**Fecha del corte inicial:** 13 de diciembre de 2026
**Actualización:** 14 de diciembre de 2026
**Rama:** `feat/gis-dss-integration`
**Checkpoint inicial local/remoto verificado:** `0911b3d1ef8e81315510a39f2cfcd881d3b3671d`
**Conclusión vigente:** **NO APTO para declarar completa la validación integral previa a la demostración.** Las 43 pruebas de integración omitidas en el corte inicial ya pasan y el recorrido sintético incluye ahora análisis persistidos y comparación solar; siguen pendientes numerosos flujos manuales y la comprobación visual de cobertura NASA.

> Las tablas y conclusiones de las secciones originales reflejan el estado observado el 13 de diciembre. El addendum fechado el 14 de diciembre registra y, cuando corresponde, sustituye ese estado; se conserva el informe inicial como evidencia histórica.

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

## Conteo de evidencia del corte inicial — 13 de diciembre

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

## Conclusión de preparación del corte inicial — 13 de diciembre

**NO APTO para declarar RELEASE.GIS.01 integralmente validado o libre de bloqueos.** El recorrido de demostración más importante —proyecto sintético, geometría guardada, cinco análisis persistidos y modelo 3D disponible— pasó, y todos los scripts frontend y las pruebas backend ejecutables pasaron. Sin embargo, la matriz amplia de casos no fue recorrida por completo, permanecen 43 pruebas de integración omitidas y no se resolvió la observación visual de cobertura NASA. La aplicación queda operativa para revisión manual del flujo sintético; esta evidencia no debe presentarse como certificación completa.

No se realizaron cambios de producto, no se inició DEMO.03 ni 04D y no se modificó el repositorio DSS.

## Addendum de validación — 14 de diciembre de 2026

### Entorno y alcance

Docker se inició manualmente por el usuario. Al cierre, GIS frontend (`5177`), backend (`7200`), PostGIS, QGIS Server (`8085`) y QWC2 (`5176`) estaban levantados; el backend quedó saludable tras reconstruir **solo** ese servicio (`--no-deps`). DSS frontend/backend, Decision Models Service y Model Forge seguían en ejecución. No se modificó DSS, no se probaron transferencias GIS–DSS, no se reiniciaron QGIS ni los servicios DSS, y no se regeneraron datasets. Los checks `typecheck`, `build` y `git diff --check` finalizaron correctamente. El build mantuvo el aviso conocido de chunks mayores de 500 kB.

Las pruebas de integración utilizaron únicamente la base desechable `cretevalleygis_release_011_20261214`, migrada de forma aislada y luego eliminada. El backend temporal usó fixtures de sesión/DSS y claves exclusivas de prueba; las fuentes de datos compartidas se montaron en solo lectura y las salidas temporales se limpiaron. La base habitual y sus volúmenes no se alteraron.

### Las 43 pruebas de integración

| Suite | Resultado final |
|---|---:|
| `test_spatial_schema.py` | 9/9 PASS |
| `test_projects_api_integration.py` | 20/20 PASS |
| `test_analysis_persistence_api_integration.py` | 2/2 PASS |
| `test_objective_comparison_api_integration.py` | 2/2 PASS |
| `test_solar_analysis_persistence_api_integration.py` | 5/5 PASS |
| Recuperación tras reinicio de análisis solar | 1/1 PASS |
| `test_solar_objective_criteria_postgres.py` | 4/4 PASS |
| **Total** | **43/43 PASS** |

También pasaron las regresiones unitarias relacionadas: `test_objective_criteria.py` (14/14) y `test_issue_preparation.py` (14/14). Durante el montaje se corrigieron dos defectos reproducibles del backend GIS:

- **P2 — estado de publicación engañoso:** las celdas `pending` no contribuían al indicador `partial`, por lo que un comparador con criterios aún sin datos podía anunciarse completo. Ahora el resumen considera pendientes e incidencias parciales.
- **P1 — incompatibilidad de publicación tradicional:** las publicaciones sin criterios solares exigían indebidamente el fingerprint solar e incorporaban su identidad en el documento tradicional. Se recuperó el contrato legacy de publicaciones solo tradicionales (sin fingerprint, identidad estable y esquema 1.1); las publicaciones solares siguen exigiendo fingerprint y conservan el esquema vigente. No se cambió el repositorio DSS ni se ejecutó una transferencia.

La lectura de snapshots solares tras reiniciar falló inicialmente por la configuración del directorio de productos en el fixture temporal; se apuntó a una ruta inexistente dentro del árbol aislado y la prueba pasó. No fue un fallo del servicio habitual. Los dos defectos de producto fallaron sus regresiones antes de corregirse y las suites indicadas pasaron con el código final.

### Casos manuales añadidos

| ID | Caso | Estado | Evidencia y resultado |
|---|---|---|---|
| M17 | Segunda geometría sintética | PASS | En el proyecto QA se dibujó y guardó Área 2, polígono separado de 1,57 ha. Área 1 se conservó. |
| M18 | Análisis nuevo y recuperación | PASS | Se completaron topografía y los cuatro productos solares; la ficha mostró análisis actualizado y guardado. Tras recargar, se recuperaron elevación media 777,4 m, pendiente media 12,6 %, desnivel 18,9 m y 1768 / 1967,8 / 1884,3 / 2176,2 kWh/m²/año. |
| M19 | Selección y comparación independiente | PASS | Se seleccionaron Área 1 y Área 2 desde sus checkboxes y se abrió la matriz de 25 criterios. El filtro Energía solar mostró los cuatro valores en ambas áreas; coincidieron con los valores redondeados de las fichas. No se guardó una matriz. |
| M20 | Visores 3D y transición | PASS parcial | Se observó el modelo aislado de Área 2 con elevación y el mapa 3D general; ambos renderizaron. Se volvió a 2D y se mantuvo el análisis de la ficha. Solo se verificó apertura/transición básica, no todas las herramientas ni capas. |

### Estado actualizado del inventario

| Caso | Estado | Evidencia o limitación |
|---|---|---|
| Dibujar y guardar un polígono separado | PASS | Área 2 (1,57 ha) nueva en el proyecto QA; Área 1 se conservó. |
| Crear punto y línea de varios segmentos | NOT TESTED | No se dibujaron en navegador en esta actualización. |
| Selección desde checkboxes y abrir comparación | PASS | Se marcaron dos áreas y se abrió la matriz de 25 criterios. |
| Selección por clic en mapa, solapes y selección individual | NOT TESTED | No se comprobó el picking cartográfico ni geometrías solapadas. |
| Editar una geometría; cancelar, confirmar y comprobar aislamiento | NOT TESTED | No se abrió la herramienta de edición. |
| Recarga de geometría y análisis persistidos | PASS | Área 2 y los cinco resultados reaparecieron tras recargar. |
| Geometrías inválidas, autointersección y degeneradas | NOT TESTED | No se probaron por UI ni API en esta actualización. |
| Medición lineal, multisegmento y de superficie; etiquetas y controles | NOT TESTED | No se inició una medición manual. |
| Inspector, consultas consecutivas y perfil topográfico de línea | NOT TESTED | No se realizaron consultas ni se abrió una gráfica de perfil. |
| Unión, intersección, diferencia, diferencia simétrica, buffer interior/exterior, envolvente, simplificación y división | NOT TESTED | Ninguna vista previa/confirmación de operaciones se ejecutó en navegador. |
| Análisis topográfico y solar de superficie pequeña | PASS | M18 confirma topografía y los cuatro resultados solares persistidos. |
| Análisis de tamaño medio/regional, MultiPolygon, huecos y superficie de Creta | NOT TESTED | No se ejecutaron esos casos en navegador en este corte. |
| Cobertura solar parcial y ausencia real de datos | NOT TESTED | No se reprodujeron casos conocidos en esta sesión. |
| Comparación de dos áreas, 25 criterios y filtro solar | PASS | M19; valores consultables en las cuatro filas de Energía solar. |
| Análisis pendientes, actualización de incompatibles y versiones topográficas 1.2–1.4 | NOT TESTED | La comparación mostraba análisis completados; no se forzó incompatibilidad ni actualización. |
| Apertura del 3D aislado y 3D general; transición 2D/3D | PASS parcial | Ambos modelos se observaron; el mapa 3D general volvió a 2D. No se recorrieron sus controles completos. |
| Cámara avanzada, composición de capas, preferencias, modelos con huecos/MultiPolygon y ciclos repetidos | NOT TESTED | No se validaron en esta sesión. |
| Seis mapas base, orden/opacidad/ocultar/retirar y NASA en fecha real con máscara | BLOCKED / NOT TESTED | El bloqueo NASA previo sobre tesela RGB/máscara oficial continúa sin resolver; el resto de esta matriz de capas tampoco se recorrió aquí. |
| Errores HTTP, sesión, conflicto, pérdida de respuesta, timeout y servicios caídos | NOT TESTED | No se inyectaron fallos en navegador. |
| Viewports 1024×768 y 390×844, ambos temas, teclado y lector | NOT TESTED | No se realizó la ronda responsive/accesible de esta actualización. |
| Medidas de carga, CPU/memoria y repeticiones | NOT TESTED | No se tomaron medidas de rendimiento. |
| Estado operativo GIS/DSS | PASS operativo | Backend GIS saludable; frontend, PostGIS, QGIS Server, QWC2 y contenedores DSS permanecieron levantados. No se probó la transferencia GIS–DSS. |

No se detectaron fallos P0. El backend está actualizado y los dos defectos confirmados quedaron corregidos. La advertencia de chunks grandes es una limitación no bloqueante para esta validación.

## Cierre práctico complementario — 14 de diciembre de 2026

Esta sección actualiza las filas del inventario anterior para las que se obtuvo evidencia práctica adicional en el navegador y en regresiones focalizadas. No amplía el alcance a DSS ni convierte los casos no ejecutados en aprobados.

### Defectos confirmados y correcciones

| Área | Causa confirmada | Corrección y evidencia |
|---|---|---|
| Reintento de publicación GIS tradicional | Un cliente actual podía revisar con fingerprint, generar el UUID nuevo y, al recuperar un archivo legacy inmutable, recibir 409 aunque el contenido siguiera coincidiendo. La rama de revisión existente tampoco comprobaba siempre que un fingerprint actual siguiera representando geometría y análisis vigentes. | La identidad mantiene el UUID legacy para peticiones sin fingerprint y distingue peticiones actuales con fingerprint. La recuperación de archivos legacy valida fingerprint y comparación archivada; publicaciones solares mantienen su validación específica. Las cuatro regresiones Postgres focalizadas pasaron en una base desechable. Se cubren primera publicación, reintento sin duplicado, identidad histórica, fingerprint obsoleto y conflicto de revisión. No se modificaron publicaciones históricas ni DSS. |
| División de Área 2 | Una ida y vuelta de la geometría por WGS84/EPSG:3857 producía residuos de área de aproximadamente `3,79 × 10⁻⁷ m²` en una partición válida, por encima de la tolerancia absoluta anterior (`1 × 10⁻¹² m²`), y la rechazaba. | La tolerancia absoluta se elevó a `1 × 10⁻⁶ m²` y se limita además a `1 × 10⁻⁶` del área de origen, con el tope existente. Cuatro regresiones de división pasaron: la geometría irregular real de Área 2, particiones básicas, pérdida/expansión/solape deliberados y piezas microscópicas. No se debilita la detección de particiones incompletas ni de piezas solapadas. |

### Recorridos funcionales realmente completados

| Flujo | Estado y evidencia |
|---|---|
| Operaciones geométricas | PASS. En el proyecto QA se obtuvieron y guardaron resultados de unión, intersección, diferencia, diferencia simétrica, buffer interior y exterior, envolvente convexa y simplificación. Una división de Área 2 produjo dos piezas (aprox. 1,06 ha y 5.014,64 m²); la superficie original permaneció intacta. Un corte fuera del polígono produjo cero tramos y cero piezas, sin añadir geometrías. |
| Herramientas, edición y análisis de línea | PASS. Se recorrieron punto, línea y área; selección desde la interfaz, edición de un vértice, guardado y recuperación; mediciones de distancia y superficie; inspección; perfil de elevación, lectura de su gráfica, invalidación del perfil al editar la línea y recálculo. La longitud de Línea 1 cambió de 333,5 a 364,52 m al editarse, y su perfil anterior dejó de presentarse como vigente. |
| Guardado y recuperación | PASS. Tras guardar las piezas de la división, el proyecto QA mostró 15 geometrías. Después de recargar, las 15 aparecieron guardadas. Área 2 recuperó elevación media `777,4 m`, pendiente media `12,6 %`, desnivel máximo `18,9 m` y los cuatro resultados solares (`1768`, `1967,8`, `1884,3`, `2176,2 kWh/m²/año`). |
| Comparador independiente | PASS. Área 1 y Área 2 mostraron la matriz de 25 criterios; los cuatro valores solares coincidieron con los de las fichas individuales. No se guardó una matriz ni se inició una publicación. |
| Visores 3D | PASS. El 3D general abrió y permitió la transición de vuelta a 2D. El visor aislado representó una geometría compuesta multipolígono y, al cierre, Área 2 con análisis guardados: malla y textura visibles, extensión con entorno, volumen, elevación relativa, leyenda y cobertura de cuadrícula 120/120. Se comprobaron controles de volumen/superficie, exageración y capas; preferencias se restauraron al reabrir. |
| Cancelación y conservación | PASS parcial. El intento de división sin tramos dentro de Área 2 no dejó piezas ni alteró la entrada; se cerró el flujo y la lista persistida mantuvo sus 15 elementos. No se ejecutó una campaña separada de cancelación para cada tipo de operación. |
| Viewport reducido | PASS con observación. A 1024 × 768 y tema claro, la aplicación siguió utilizable; la barra del mapa se distribuyó en dos filas y el control Inspeccionar quedó debajo, ocupando parte del área visible del mapa. Se restauró el tema oscuro y la ventana normal. No se corrigió este comportamiento porque no se pidió un ajuste visual en este cierre. |

### Inventario corregido y límites de la evidencia

Los recorridos anteriores sustituyen los estados `NOT TESTED` de las filas de dibujo/edición, medición, perfil de línea, operaciones geométricas, recuperación del proyecto, comparación de 25 criterios y apertura/uso básico de los dos visores. Siguen sin probarse de forma dedicada: selección por clic en polígonos superpuestos; autointersecciones y geometrías degeneradas; cancelación de análisis, peticiones lentas o fallidas, cambio de proyecto con cambios sucios y selección durante una solicitud; cada combinación de mapas base/capas y todas las opciones de cámara/estilo; viewports móviles y accesibilidad; rendimiento de navegador; transferencia GIS–DSS. La comprobación de NASA GIBS y su máscara oficial continúa pendiente: no se afirma cobertura visual válida para las teselas oscuras observadas.

La consulta comparativa y el 3D se comprobaron sobre el mismo proyecto QA y datos persistidos, pero no se creó ningún Issue ni se ejecutó transferencia o publicación a DSS. Los 15 elementos sintéticos se conservaron; no se borraron datos del proyecto.

### Preparación resultante

**Apto para una demostración de escritorio de los recorridos verificados, con reservas.** No se encontró un defecto bloqueante activo en publicación GIS, operaciones, guardado/recuperación, comparación o modelos 3D dentro de los casos ejecutados. La validez visual de NASA y las filas pendientes de la matriz anterior siguen siendo límites expresos; por ello, esta conclusión no es una certificación integral ni una aprobación para producción.

El navegador queda en el proyecto `RELEASE.GIS.01 QA 20261213`, ficha de Área 2, con su modelo 3D aislado abierto. Se conserva sin modificar y fuera de este commit el diff local de `CartographicLayerPanel.tsx` y `DrawingToolbar.tsx`; el navegador muestra el código local de desarrollo.

### Cambios locales protegidos

Se revisaron los diffs locales de `CartographicLayerPanel.tsx` y `DrawingToolbar.tsx`; ambos permanecieron intactos y fuera del staging/commit. El único cambio de producto de esta actualización está en el backend GIS; se publica junto con este informe. El frontend abierto es el de desarrollo en `http://localhost:5177/`.

### Conclusión vigente

**NO APTO para afirmar que RELEASE.GIS.01 está integralmente validado.** Ya no quedan pruebas de integración de las 43 omitidas: todas pasan en la base desechable. El flujo principal de guardar una segunda área, ejecutar y recuperar sus análisis, compararla con Área 1 y abrir 3D también pasó. La cobertura NASA visual sigue bloqueada, y dibujo/edición, operaciones, mediciones, fallos, responsive y rendimiento conservan casos manuales sin probar. El GIS queda disponible para revisión funcional en el proyecto QA; esta evidencia no equivale a certificar toda la matriz de release.
