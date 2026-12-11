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
- Navegador: 2D → terreno 3D general, y cambio Terra → Aqua, comprobados con imagen visible. El producto Aqua seleccionó automáticamente su última fecha disponible con observaciones en la zona.
- Navegador: un producto VIIRS se muestra como no verificado cuando no hay máscara compatible; no se interpreta HTTP 200 como cobertura.
- El borde de cobertura parcial se validó mediante regresión de máscara, pero no se obtuvo una muestra parcial adicional de GIBS en navegador: la petición exploratoria terminó con `ERR_NETWORK_CHANGED`. No se presenta ese caso como validación visual live.
- El visor 3D aislado comparte la resolución y composición de máscara; no fue posible abrirlo durante esta sesión porque el proyecto de prueba activo no tenía geometrías y el cambio al proyecto sintético habría requerido resolver un diálogo de cambios pendientes. No se modificó ni descartó el estado del proyecto.

## Fuentes NASA

- [NASA GIBS — visualizaciones disponibles](https://nasa-gibs.github.io/gibs-api-docs/available-visualizations/)
- [NASA GIBS — uso de WMS/WMTS y capas](https://nasa-gibs.github.io/gibs-api-docs/python-usage/)
