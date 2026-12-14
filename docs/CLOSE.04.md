# CLOSE.04 — Cierre GIS–DSS

## Cambios y comprobaciones GIS

- En las fichas históricas abiertas desde GIS, los estados técnicos conocidos de análisis topográfico y solar y los avisos conocidos de cobertura/NoData se presentan en español. Las advertencias reales se conservan; una única celda solar se describe como límite de representatividad y no como falta de cobertura.
- La matriz de revisión omite el contador de cobertura parcial cuando el recuento es cero.
- El cambio está limitado a presentación y documentación; no modifica cálculos, identificadores, publicaciones ni reglas de evaluación.
- Rama y checkpoint inicial: `feat/gis-dss-integration`, `44618ba89ca090da9a4d3945dbafb0dc79020482`.
- `npm run typecheck`, `npm run build` y `git diff --check`: aprobados. El build mantiene el aviso conocido de chunks mayores de 500 kB.

## Escenario sintético FIX04A

- Los diez servicios FIX04A permanecieron activos; se verificaron salud, MongoDB, PostGIS, OpenAPI y WMS. No se reinició ni limpió el entorno.
- Las pruebas HTTP de integración existentes aprobaron 3/3 recorridos, con TOPSIS, referencias topográficas/solares, elegibilidad y ARAS con snapshots inmutables. Regresiones focalizadas: terreno/orientación 2/2, estadísticas zonales 13/13, criterios objetivos 14/14 y preparación GIS–DSS completada.
- Se autenticó un usuario sintético, se creó el proyecto `CLOSE04 QA — alternativas`, se dibujaron y guardaron tres superficies y se editó/guardó el nombre de una. GIS recuperó el proyecto y las tres geometrías.
- Open GIS abrió el asistente con `dss_draft_id`; el selector mostró las revisiones guardadas y permitió seleccionar las tres áreas. La vista de criterios confirmó superficie y perímetro evaluables para las tres. Elevación, pendientes, orientación y PVGIS quedaron pendientes porque estas áreas no tienen análisis guardados.
- La selección de criterios y la generación final de publicación no se completaron desde el navegador. No se creó un Issue desde esta sesión ni se realizaron evaluaciones/resolución o consulta histórica visual.

## Límites visuales y técnicos

- La comprobación visual GIS cubrió el mapa 2D del proyecto sintético, la ficha de una superficie y el selector de alternativas/criterios. No se completó el recorrido visual de mediciones, operaciones, NASA en directo, visor 3D general ni visor 3D aislado. No se afirma que esos recorridos hayan sido validados en este cierre.
- El modelo 3D no estaba disponible para las superficies sintéticas porque todavía no tenían un análisis topográfico persistido.
- Los cuatro productos solares instalados y el servicio WMS respondieron en las comprobaciones de servicio; no se contrastó cobertura NASA en vivo durante este cierre.
- Docker confirmó activos los servicios habituales y los diez contenedores FIX04A. Las consultas HTTP de loopback desde la shell de este entorno quedaron bloqueadas por aislamiento de red; la validación HTTP de FIX04A se había completado con el verificador de integración y el navegador.
- La pestaña de GIS abrió el asistente autenticado durante la prueba; al final del handoff el navegador volvió al inicio de sesión DSS. Hace falta autenticarse manualmente en la sesión visible antes de continuar la revisión interactiva.
- La integración es de desarrollo local: el Compose de GIS usa Vite en loopback y el Compose de producción DSS no habilita el puente GIS. No se certificaron DNS público, TLS/proxy inverso, cookies entre dominios ni red universitaria. Los recursos asignados por la Universidad de Jaén siguen sin conocerse.

## Estado de cierre

**Preparado para demostración local, con límites documentados; no preparado para despliegue.** FIX04A permanece activo para revisión. El proyecto y los datos creados pertenecen exclusivamente a la cuenta sintética de FIX04A. No se modificaron proyectos, Issues o publicaciones habituales, no se migraron datos, no se fusionó a `main` y no se inició CLOSE.05.
