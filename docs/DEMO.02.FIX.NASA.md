# DEMO.02.FIX.NASA — Fecha automática con observaciones

## Causa confirmada

GIBS separa el catálogo temporal de un producto de sus datos disponibles en cada zona. La última fecha del catálogo no garantiza que el área mostrada tenga observaciones. Para MODIS Terra en el área de Creta, la capa de color real publicada el **2 de diciembre de 2026** devolvió una tesela negra con HTTP 200, pero la máscara oficial `MODIS_Terra_Data_No_Data` marcó toda esa tesela como NoData. La fecha del **1 de diciembre de 2026** sí contenía datos. Por eso usar HTTP 200 o el color oscuro de la imagen para decidir cobertura daba un falso positivo.

## Comportamiento implementado

- El modo automático conserva la última fecha publicada como referencia, inspecciona el centro y hasta cuatro posiciones de la zona visible y retrocede como máximo siete fechas del catálogo si ninguna tiene datos.
- Si hay cobertura parcial, mantiene esa fecha y aplica la máscara píxel a píxel: NoData queda transparente y se conserva la imagen válida, incluidos píxeles legítimamente negros. El mapa base permanece visible debajo.
- La fecha efectiva, la última publicada y el motivo de un retroceso se muestran por separado. Una selección manual no cambia ni dispara el retroceso automático.
- La inspección se comparte entre el mapa 2D y el terreno 3D general. El visor aislado comprueba el centro y las esquinas de la superficie y aplica la misma máscara a las teselas de su textura.
- Las comprobaciones de cobertura se cachean cinco minutos; hasta tres máscaras se consultan en paralelo. El muestreo tras mover el mapa espera 450 ms, y las llamadas tienen timeout, están limitadas y se cancelan cuando cambia la selección o la zona. Un error de red no se muestra como falta de observaciones.
- El protocolo propio de teselas 3D normaliza coordenadas X envueltas para no fallar junto al límite horizontal del mapa.

## Compatibilidad y límites

GIBS publica las máscaras Data/NoData compatibles para MODIS Terra y MODIS Aqua; no se encontró una máscara equivalente para los productos VIIRS integrados. Para esos productos, la interfaz indica cobertura sin verificar y conserva la fecha actual: no se afirma que haya datos ni se aplica una regla por brillo. La búsqueda automática precisa de una máscara compatible y, por ello, no se realiza para VIIRS. Los mosaicos RGB siguen siendo exclusivamente visuales.

La zona se representa mediante cinco puntos como máximo, no mediante una clasificación exhaustiva de cada píxel de la vista. Esto mantiene acotadas las solicitudes; la máscara de visualización sí se aplica a cada tesela cargada. La búsqueda temporal se limita a siete fechas anteriores.

## Validación

- `npm run test:nasa-gibs`: aprobado; incluye píxel negro válido, NoData transparente, borde parcial, cobertura muestreada fuera del centro, error HTTP distinto de no cobertura, respuesta abortada y retroceso acotado.
- `npm run typecheck`: aprobado.
- `git diff --check`: aprobado.
- Navegador con NASA GIBS real: MODIS Terra en Creta mostró catálogo publicado `2026-12-02`, sin datos en la máscara oficial; el modo automático visualizó `2026-12-01`. La fecha manual `2026-12-02` permaneció seleccionada y señaló ausencia de observaciones, sin retroceder.
- Navegador: 2D → terreno 3D general y cambio Terra → Aqua, comprobados. Terra eligió automáticamente `2026-12-01` tras no encontrar observaciones el `2026-12-02`; Aqua eligió `2026-12-10` tras no encontrarlas el `2026-12-11` en la zona de prueba.
- Navegador: la fecha manual Terra `2026-12-02` permaneció seleccionada con el mensaje de falta de observaciones; el mapa base quedó visible debajo.
- Navegador: VIIRS Suomi NPP se mostró como no verificable y mantuvo la fecha sin inferir cobertura por HTTP 200.
- El borde de cobertura parcial y la conservación de píxeles negros legítimos se validaron mediante la regresión de máscara. No se reprodujo en vivo una tesela con una frontera parcial visible; las pruebas controladas no se presentan como evidencia NASA visual.
- El visor 3D aislado no pudo comprobarse visualmente sin generar un análisis. En la sesión temporal, tanto Área 4 como Área 5 del proyecto sintético `04C.4B` mostraron «Ver terreno en 3D» deshabilitado; el proyecto Test tampoco tenía análisis topográfico. No se alteró ningún proyecto ni se inició un análisis.
- La pantalla GIS y los datos de proyectos se cargaron en el navegador existente. `curl localhost:5177` desde el shell de ejecución no conectó y Docker rechazó el acceso a `/var/run/docker.sock`; la diferencia corresponde al aislamiento/permisos del shell, no a una caída observada en el navegador. No se reiniciaron servicios.

## DEMO.02.FIX.NASA.1 — Coordenadas de OpenLayers

OpenLayers **10.11.0** usa coordenadas XYZ `[z, x, y]` con origen arriba a la izquierda; `getTileCoord()` devuelve filas Y positivas. `TileSource.getTileCoordForTileUrlFunction()` envuelve X para generar la URL cuando la fuente XYZ cruza el límite horizontal. La implementación anterior convertía Y a `-y - 1`; ese valor era negativo, la URL de máscara se rechazaba y `loadNasaGibsTileBlob` devolvía la imagen original sin máscara. Así, una tesela negra con HTTP 200 podía tapar el mapa base.

Ahora la coordenada de máscara se obtiene cotejando el `tileCoord` de OpenLayers con la URL de imagen efectiva: verifica Z/Y y usa el X ya envuelto de esa URL. La máscara WMS envuelve también coordenadas X de entrada, y su BBOX sigue el mismo orden de operaciones que `TileGrid.getTileCoordExtent`, de modo que imagen y máscara comparten exactamente la extensión, incluidos sus valores flotantes.

La regresión instancia la fuente XYZ real de OpenLayers 10.11.0, solicita un tile con X negativo, comprueba el `getTileCoord()` real, la URL WMTS envuelta y la URL WMS; compara el BBOX de la máscara con la extensión de `TileGrid` y rechaza una pareja imagen/coordenada desalineada. También verifica la búsqueda limitada a siete fechas, cancelación de búsquedas pendientes y reintento tras un 503.

- `npm run test:nasa-gibs`: aprobado.
- `npm run typecheck`: aprobado.
- `npm run build`: aprobado; Vite conserva su aviso existente sobre chunks JavaScript mayores de 500 kB.
- `git diff --check`: aprobado.

## Fuentes NASA

- [NASA GIBS — visualizaciones disponibles](https://nasa-gibs.github.io/gibs-api-docs/available-visualizations/)
- [NASA GIBS — uso de WMS/WMTS y capas](https://nasa-gibs.github.io/gibs-api-docs/python-usage/)
