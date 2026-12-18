# Crete Valley GIS

Aplicación cartográfica para dibujar áreas y comparar alternativas sobre el terreno. Desde el mapa se pueden consultar elevaciones y perfiles, analizar pendiente y orientación, calcular estadísticas por zona y combinar geometrías. Las comparaciones publicadas se pueden abrir desde un issue en [Crete Valley DSS](https://github.com/Mario-Gijon/cretevalleydss).

El [frontend](Frontend) usa OpenLayers. El [backend](Backend) ofrece la API de terreno y persistencia, QGIS Server sirve mapas y PostGIS almacena proyectos y geometrías cuando está configurado.

## Arranque local

Requiere Git, Docker y el complemento Compose.

```bash
git clone https://github.com/Mario-Gijon/cretevalleygis.git
cd cretevalleygis
cp .env.example .env
```

Sustituye los dos valores de ejemplo de `POSTGIS_*_PASSWORD` en `.env` por contraseñas aleatorias distintas. Después ejecuta `docker compose up --build -d`. El mapa está en [localhost:5177](http://localhost:5177).

## Arquitectura de producción

`compose.production.yaml` construye un frontend estático con Nginx, una API GIS con QGIS, QGIS Server, PostgreSQL/PostGIS y las tareas de migración e inicialización cartográfica. El GIS no publica puertos: el Nginx del DSS reenvía `/gis/` por `cretevalleydss-production_frontend-edge`. La API, QGIS, autenticación DSS, NASA GIBS y PNOA se enrutan desde el Nginx GIS. La inicialización conserva la cobertura global Natural Earth y ETOPO y descarga los productos PVGIS fijados en su volumen cartográfico; el DEM Copernicus regional se prepara por área bajo demanda.

La composición requiere que el DSS haya creado las redes de producción `cretevalleydss-production_frontend-edge` y `cretevalleydss-production_dss-gis-upstream`. El valor de `GIS_BASE_PATH` debe coincidir con la ruta GIS del Nginx DSS (`/gis` por defecto). `VITE_DSS_FRONTEND_URL`, `VITE_DSS_RETURN_URL` y `GIS_FRONTEND_ORIGIN` se configuran para cada entorno; en producción usan HTTPS y el navegador accede al GIS en `/gis/`. El DSS comparte su cookie de sesión y verifica cada sesión contra su backend, sin usuarios GIS duplicados. Las llamadas de servicio usan un token compartido por los dos backends sobre la red privada. No ejecutes esta composición contra los volúmenes del entorno local.

## Capas e imágenes satelitales

El panel **Capas** distingue mapas base, capas visuales, información geográfica y capas activas reordenables. NASA VIIRS y MODIS permiten consultar fechas disponibles por producto y cambiar entre días publicados sin mezclar observaciones ni rellenar huecos. En España, el modo automático selecciona PNOA a escalas cercanas y usa Sentinel-2 Cloudless global como cobertura visual alternativa; durante el cambio conserva la imagen anterior hasta que la nueva está disponible. Las imágenes RGB son para exploración, no sustituyen bandas originales para análisis. La fuente efectiva, fecha, resolución y atribución aparecen en la interfaz.

El visor 3D aislado permite combinar Sentinel-2, PNOA, una fecha NASA explícita y cartografía Natural Earth como texturas georreferenciadas sobre la misma malla Polygon/MultiPolygon recortada. Los controles anterior/siguiente navegan alternativas geográficas del Issue o modelos GIS ya disponibles y preservan la perspectiva. Las texturas son visualización actual; no se archivan como evidencia del Issue ni se usan para análisis. Fuentes que requieren credenciales, cobro o términos de uso todavía no aclarados permanecen desactivadas; consulta [la guía de capas](docs/manual-desarrollo.md#catálogo-de-capas-e-imágenes-satelitales) y [TERCEROS.md](TERCEROS.md).

Consulta [la guía detallada de capas](docs/manual-desarrollo.md#catálogo-de-capas-e-imágenes-satelitales) y [TERCEROS.md](TERCEROS.md) para cobertura, resolución, licencias y limitaciones.

## Guías

- [Entorno local e integración con DSS](docs/manual-desarrollo.md#entorno-local-habitual-dssgis)
- [Preparación de GitLab CI/CD DEPLOY.04](docs/DEPLOY.04.md)
- [Despliegue DEPLOY.02 y validaciones](docs/DEPLOY.02.md)
- [PostGIS y persistencia de proyectos](docs/manual-desarrollo.md#postgresql-y-postgis-local)
- [Análisis de terreno desde el mapa](docs/manual-desarrollo.md#análisis-desde-la-interfaz-gis)
- [Diseño de integración](DESIGN.md) y [componentes de terceros](TERCEROS.md)
