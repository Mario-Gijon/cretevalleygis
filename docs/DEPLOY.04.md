# DEPLOY.04 — CI/CD del GIS

## Alcance

El GIS reutiliza el flujo SSH por releases del DSS. GitLab transfiere un archivo del commit de la pipeline y el archivo de variables protegido; el servidor extrae una release, construye allí las seis imágenes y las etiqueta con `SHA-pipeline-job`. No se usa un registro de imágenes.

El despliegue usa proyectos Compose separados: `cretevalleygis-desarrollo` y `cretevalleygis-production`. Las releases y los archivos de configuración también quedan separados bajo `GIS_DEPLOY_ROOT/desarrollo` y `GIS_DEPLOY_ROOT/production`. Los volúmenes con los datos tienen nombres propios de cada proyecto y el flujo nunca ejecuta `down -v`, `volume rm` ni poda volúmenes.

Antes de construir o cambiar el GIS, el servidor verifica que estén sanos los servicios frontend, backend y Decision Models Service del DSS del mismo entorno, y que existan sus redes `frontend-edge` y `dss-gis-upstream`. La configuración de desarrollo se rechaza si declara las redes de producción. El GIS no inicia, construye ni reinicia servicios DSS.

## Pipeline y recuperación

- Solo se despliega con una pipeline de tipo `push` sobre `desarrollo` o `main` protegidas. La rama debe coincidir con el entorno. Las demás pipelines se descartan en las reglas y en el script.
- `main` debe permitir únicamente fusiones autorizadas de merge requests revisadas, exigir las aprobaciones acordadas y bloquear pushes directos y forzados. La pipeline confirma la rama protegida, no quién revisó la fusión.
- Los grupos de recursos serializan despliegues dentro de cada entorno. Cada job permite hasta cuatro horas, incluida la primera descarga cartográfica.
- El servidor construye seis imágenes GIS con una etiqueta única por release. Se conservan la release activa y las cuatro anteriores, con sus imágenes para rollback.
- El orden remoto es PostGIS sano, migraciones Alembic completadas, inicialización cartográfica completada y frontend/API/QGIS sanos. Se dan hasta 30 minutos a las migraciones, 120 minutos a la primera inicialización cartográfica y 15 minutos a los healthchecks finales.
- Ante un fallo, las imágenes anteriores vuelven a arrancar y se comprueba su salud. El rollback no revierte migraciones ya aplicadas. Si una versión nueva cambió el esquema, puede hacer falta una migración hacia delante compatible o restaurar una copia de seguridad verificada. Antes de la primera migración de producción, UJA debe confirmar una copia y restauración probadas de PostGIS.

## Variables de GitLab

Crear cada variable con alcance de entorno exactamente `desarrollo` y `production`. Proteger ambas ramas y las variables sensibles. Las variables `File` deben contener archivos sintéticos o específicos de ese entorno; no se usan credenciales reales en este repositorio.

| Variable | Tipo | Valor |
| --- | --- | --- |
| `GIS_SSH_HOST` | Variable | Host asignado por UJA |
| `GIS_SSH_USER` | Variable | Cuenta de despliegue sin privilegios |
| `GIS_SSH_PORT` | Variable | Puerto SSH asignado |
| `GIS_SSH_PRIVATE_KEY` | File | Clave dedicada sin frase de paso interactiva |
| `GIS_SSH_KNOWN_HOSTS` | File | Clave del host verificada fuera de banda para ese host y puerto |
| `GIS_DEPLOY_ROOT` | Variable | Un nombre de directorio bajo el home de la cuenta; separado de `DSS_DEPLOY_ROOT` |
| `GIS_ENV_FILE` | File | Configuración y secretos GIS del entorno, basada en .env.development.example o .env.production.example |

No se necesita puerto publicado para el GIS. El frontend entra por `/gis/` a través de la red de borde que comparte con el frontend DSS.

### Contenido de GIS_ENV_FILE

- `GIS_COMPOSE_PROJECT_NAME`: `cretevalleygis-desarrollo` o `cretevalleygis-production`.
- `GIS_BASE_PATH`: `/gis`.
- `GIS_FRONTEND_ORIGIN`, `VITE_DSS_FRONTEND_URL` y `VITE_DSS_RETURN_URL`: orígenes y URL públicos del DSS en ese entorno.
- `GIS_DSS_EDGE_NETWORK`: `cretevalleydss-desarrollo_frontend-edge` o `cretevalleydss-production_frontend-edge`.
- `GIS_DSS_AUTH_NETWORK`: `cretevalleydss-desarrollo_dss-gis-upstream` o `cretevalleydss-production_dss-gis-upstream`.
- `GIS_POSTGIS_NETWORK_SUBNET`, `GIS_APP_NETWORK_SUBNET` y `GIS_EGRESS_NETWORK_SUBNET`: CIDR asignados por UJA, distintos entre sí y sin solaparse con las redes de DSS, otros contenedores o la institución. Los valores de ejemplo de desarrollo y producción son distintos; confírmalos contra la topología real.
- `POSTGIS_DB`, `POSTGIS_ADMIN_USER`, `POSTGIS_ADMIN_PASSWORD` y `POSTGIS_APP_PASSWORD`: base GIS y credenciales propias. Las dos contraseñas deben ser distintas y diferentes por entorno.
- `DSS_JWT_SECRET`: el mismo valor que `JWT_SECRET` en el `DSS_ENV_FILE` del mismo entorno.
- `GIS_SERVICE_TOKEN`: el mismo valor que `GIS_SERVICE_TOKEN` en el `DSS_ENV_FILE` del mismo entorno. Debe ser distinto entre desarrollo y producción.
- Los límites `TERRAIN_*` y `QGIS_SERVER_*` pueden ajustarse a los recursos asignados.

El proyecto DSS debe usar el mismo patrón de nombre Compose que espera el flujo: `cretevalleydss-desarrollo` o `cretevalleydss-production`. En el archivo DSS de desarrollo, asignar a `DSS_GIS_UPSTREAM_SUBNET` un CIDR distinto del de producción y de las redes GIS. La plantilla DSS muestra el valor de producción.

El archivo de GitLab se instala en cada release con permisos `0600`; el script comprueba valores requeridos, evita duplicados, valida que las redes compartidas correspondan al entorno y rechaza los marcadores de ejemplo. No imprime los secretos.

## Recursos que debe proporcionar UJA

- Un Docker Engine con Compose v2 y `flock`; la cuenta SSH debe ejecutar Docker sin `sudo`.
- DSS y GIS en el mismo host Docker para compartir las redes Compose, o una topología institucional ya existente que conserve las rutas de red requeridas. El proyecto no añade infraestructura de red.
- Espacio suficiente para construir seis imágenes GIS, conservar releases/imágenes para rollback y descargar los datos cartográficos iniciales.
- Un runner GitLab accesible por SSH desde el servidor, con Bash, Git, SSH, `ssh-keygen`, `tar`, `install`, `awk`, `sed`, `grep` y `mktemp`; su límite de job debe admitir 240 minutos.
- Nombres públicos y orígenes por entorno, rangos CIDR libres, política de proxy inverso para `/` y `/gis/`, cuentas y claves SSH, y claves de host verificadas.
- Copias de seguridad de PostGIS con una restauración de prueba antes del despliegue de producción.

## Primer despliegue

1. Configurar en los proyectos GitLab del DSS y GIS los alcances `desarrollo` y `production`, las variables protegidas y los runners. Proteger `desarrollo`; configurar `main` para fusiones revisadas y autorizadas, sin push directo ni forzado.
2. Completar ambos `DSS_ENV_FILE` y `GIS_ENV_FILE` para desarrollo. Usar secretos, nombres de red y subredes de desarrollo. Hacer coincidir `DSS_JWT_SECRET` con `JWT_SECRET` y `GIS_SERVICE_TOKEN` en el DSS de desarrollo.
3. Publicar el commit aprobado del DSS en la rama protegida `desarrollo` de GitLab. Esperar a que `deploy_dss_desarrollo` termine con los tres servicios sanos; esto crea las redes compartidas.
4. Después, publicar el commit aprobado del GIS en la rama protegida `desarrollo`. `deploy_gis_desarrollo` comprobará DSS y redes, construirá las imágenes, ejecutará migración y preparación cartográfica, y verificará los healthchecks.
5. Configurar el proxy de desarrollo y comprobar su URL `/` y `/gis/`, además del estado de frontend, API y QGIS del GIS.
6. Antes de producción, completar variables y copia restaurable de PostGIS. Revisar y fusionar primero el merge request DSS a `main`; esperar a que `deploy_dss_production` termine y comprobar sus redes. Después revisar y fusionar el merge request GIS a `main`; la pipeline protegida ejecutará `deploy_gis_production`.
7. Comprobar la URL institucional en `/` y `/gis/`, el inicio de sesión compartido y las capas cartográficas. No habilitar producción mientras el despliegue DSS o las redes no estén sanos.

El orden DSS → GIS se aplica por separado en desarrollo y producción. Una pipeline GIS que se ejecute antes del DSS correspondiente falla sin cambiar el proyecto GIS.

## Simulación local

La simulación no accede a GitLab ni a servidores. Sustituye SSH y Docker por dobles locales y verifica transferencia, extracción, permisos, repetición del mismo SHA, rollback, persistencia simulada, ausencia de operaciones Compose DSS y rechazo de redes de producción desde desarrollo:

    bash scripts/tests/ci-deploy-simulation.sh

Valida además Compose con los dos archivos de ejemplo:

    GIS_DEPLOY_ENV=desarrollo GIS_IMAGE_TAG=simulation GIS_COMPOSE_PROJECT_NAME=cretevalleygis-desarrollo \
      docker compose --project-name cretevalleygis-desarrollo --env-file .env.development.example \
      --file compose.production.yaml config --quiet
    GIS_DEPLOY_ENV=production GIS_IMAGE_TAG=simulation GIS_COMPOSE_PROJECT_NAME=cretevalleygis-production \
      docker compose --project-name cretevalleygis-production --env-file .env.production.example \
      --file compose.production.yaml config --quiet
