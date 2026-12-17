# DEPLOY.02 — Preparación del GIS para producción

## Resultado

El GIS queda preparado como proyecto Docker Compose independiente, sin puertos públicos. El Nginx productivo del DSS es la entrada común y reenvía `/gis/` al Nginx interno del GIS. El frontend de producción se compila en una etapa Node y se sirve como contenido estático por Nginx; Vite solo se utiliza en desarrollo y compilación.

La composición incluye el frontend, API GIS, PostgreSQL/PostGIS, QGIS Server, migración de base de datos e inicialización cartográfica. Usa redes privadas propias y se conecta a las redes compartidas `cretevalleydss-production_frontend-edge` y `cretevalleydss-production_dss-gis-upstream`. El DSS añade un proxy opcional con resolución DNS dinámica: puede arrancar y atender su aplicación aunque el GIS no esté desplegado. El GIS no publica puertos del host.

La ruta base se configura con `GIS_BASE_PATH`: `/` para el entorno local y `/gis/` para producción. El Nginx GIS ofrece el enrutamiento de API, QGIS, autenticación DSS y proxies de NASA GIBS y PNOA. Se ajustaron las referencias a API, recursos, texturas, servicios WMS y assets para respetar la ruta base. Se mantiene la cobertura global de Natural Earth y ETOPO; el terreno Copernicus regional se prepara bajo demanda y los productos solares PVGIS se inicializan en el volumen cartográfico.

La composición productiva tiene sus propios volúmenes con nombres GIS y no reutiliza los del entorno local. Model Forge permanece exclusivamente local. QWC2 sigue eliminado. Este hito no adapta completamente el flujo productivo de autenticación ni incorpora CI/CD del GIS; ambos quedan para los siguientes hitos. Las validaciones usaron secretos y datos sintéticos, sin desplegar en servidores UJA.

## Validaciones focalizadas

Se construyeron las imágenes de producción y se probó una composición aislada con un DSS simulado, red y datos sintéticos. No se modificaron ni eliminaron los volúmenes habituales.

- Frontend estático servido por Nginx, acceso y recarga de rutas bajo `/gis/`, assets con prefijo correcto y ausencia de referencias a `localhost`/`127.0.0.1` en el bundle de producción.
- Proxies API, QGIS, autenticación DSS simulada, NASA GIBS y PNOA; comprobación de sesión con JWT sintético, sin relajar validaciones.
- Operación geométrica, guardado y recuperación de proyecto y geometría mediante PostGIS; salud de API y base de datos.
- QGIS Server `GetCapabilities`, render WMS de las capas globales e imagen de hillshade.
- Catálogo solar y cobertura de pruebas del backend: 177 pruebas entre autenticación compartida, geometría, catálogo/estadística solar y terreno; otras 23 pruebas QGIS para adquisición de productos y proyectos solares.
- Pruebas focalizadas del frontend: NASA GIBS, carga cartográfica, geometría (12), API de proyectos, mapa solar y sesión compartida (9).
- Compilación local de Vite y compilación con la ruta `/gis/`. `npm audit --omit=dev`: cero vulnerabilidades.
- Comprobación de dependencia: al parar el frontend GIS de la composición sintética, DSS siguió respondiendo; al reponerlo, `/gis/` volvió a responder.
- Compose de producción y archivos shell validados. Los contenedores habituales de GIS y DSS quedaron en ejecución; los frontends locales responden HTTP 200 y API/PostGIS locales aparecen saludables.

La inicialización sintética omitió la descarga de productos PVGIS en vivo. Las pruebas validan su catálogo e inicializador, pero no la disponibilidad futura del proveedor externo.

## Auditoría de seguridad

Auditoría realizada el 17 de diciembre de 2026 con Trivy 0.77.0 y `npm audit`. Se actualizaron los paquetes del sistema durante las construcciones, se fijaron imágenes base por digest, se eliminó `linux-libc-dev` de las imágenes GIS donde no se necesita y se actualizó PyJWT a 2.15.0. También se actualizaron pip a 26.3.1 y setuptools a 84.2.1 en la imagen API. El escaneo de filesystem de dependencias del código fuente y la imagen frontend de producción quedaron sin vulnerabilidades reportadas.

Hallazgos pendientes:

- **QGIS Server y API:** dos hallazgos HIGH corresponden a `libqt5pdf5` y `qt5-image-formats-plugin-pdf` (`CVE-2025-9900`), sin versión corregida disponible en los repositorios/base usados. Se conservan los módulos PDF por compatibilidad con las capacidades de impresión/exportación de QGIS.
- **PostGIS:** el escaneo de paquetes Debian/PGDG tras actualizar el sistema aún informa 1 CRITICAL, 99 HIGH, 250 MEDIUM, 410 LOW y 57 UNKNOWN, sin `FixedVersion` disponible en los metadatos de Trivy para esos paquetes. El CRITICAL señalado es `libxml2` (`CVE-2026-6653`). Debe repetirse la auditoría cuando la distribución publique paquetes corregidos.
- **`gosu` incluido en PostGIS:** Trivy detecta CVE del runtime estándar de Go en el binario oficial, incluido 1 CRITICAL, 30 HIGH, 31 MEDIUM y 4 LOW; varios tienen versión de Go corregida. La imagen oficial usa `gosu` 1.20, construido con Go 1.24.6. La [política de seguridad de gosu](https://github.com/tianon/gosu/blob/master/SECURITY.md) indica que no reconstruye por CVE del estándar que afecten APIs que el binario no utiliza, y recomienda `govulncheck`. Queda pendiente comprobar aplicabilidad/VEX con análisis de uso antes de considerar esos avisos resueltos; no se sustituyó el binario de la imagen oficial.
- **SBOM de la API:** el escaneo de imagen asocia además tres avisos a setuptools 70.3.0 a través de una entrada SBOM sin ruta, aunque la imagen construida instala y ejecuta setuptools 84.2.1. Trivy advierte que una SBOM de terceros puede ser inexacta. Se actualizaron las herramientas y se comprobó la versión instalada; queda pendiente corregir/verificar la SBOM que produce esa detección. Las dos detecciones HIGH de Qt anteriores también aparecen en esta imagen.

Los conteos de Trivy son detecciones del escáner, no una evaluación de explotación en el contexto de ejecución. No se desactivaron validaciones ni se omitieron componentes funcionales para reducir los resultados.

## Preparación del entorno DSS

El Nginx DSS incorpora solo el redirect `/gis` y el proxy `/gis/`; su backend se conecta a la red interna reservada para la integración. La configuración de redes compartidas y variables se documenta en el `.env.production.example` de ambos repositorios y en `docs/deployment.md` del DSS. La operación productiva depende de que el proyecto DSS cree primero sus redes compartidas. No se realizó despliegue ni push a GitLab.
