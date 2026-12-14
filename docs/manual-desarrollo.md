# Manual de desarrollo de Crete Valley GIS

Entorno local de desarrollo con el frontend OpenLayers, QGIS Server y la demo de referencia QWC2. La imagen oficial de QGIS Server está fijada en `qgis/qgis-server:3.44.16-noble`.

## Entorno local habitual DSS–GIS

El uso diario mantiene una sola instancia por frontend: DSS en `http://localhost:5173` y GIS en `http://localhost:5177`. Los backends siguen en `5000` y `7200`; los servicios cartográficos/de datos internos conservan sus puertos actuales. Evita arrancar Vite adicionales o abrir duplicados de las aplicaciones. Las pruebas E2E pueden usar puertos aislados, pero deben detener sus contenedores al terminar y conservar sus volúmenes salvo autorización expresa para borrarlos.

DSS es la autoridad de autenticación. GIS acepta únicamente la cookie `HttpOnly` firmada por DSS; no guarda contraseñas ni crea cuentas independientes. Configura `DSS_JWT_SECRET` en el `.env` ignorado de GIS con el valor local `JWT_SECRET` del DSS, define `DSS_AUTH_SESSION_URL` como la ruta interna `/api/auth/gis/sessions` de DSS y comparte el mismo secreto aleatorio `GIS_SERVICE_TOKEN` entre ambos `.env` de backend. No copies secretos al frontend, la documentación o Git. El acceso directo a GIS usa el login de DSS y vuelve sin incluir tokens en la URL.

Cada login de DSS crea una familia de sesión propia. GIS valida en DSS el identificador de sesión y su versión de autenticación en cada petición autenticada; esta consulta no se almacena en caché, por lo que un logout o cambio de contraseña invalida también un access token copiado. Los refresh tokens rotan en cada renovación y solo se conserva su hash en DSS. Las cuentas conservan sesiones independientes por dispositivo; cerrar sesión revoca la actual y `POST /api/auth/logout-all` revoca todas. La inactividad durante 30 días vence la sesión. Al desplegar este esquema, los JWT stateless anteriores deben iniciar sesión una vez más: no es posible revocarlos individualmente porque no tenían una sesión persistida en el servidor.

Para comprobaciones manuales utiliza las cuentas de desarrollo existentes. Mantén `DISABLE_OUTBOUND_EMAILS=true`; no envíes invitaciones reales. Los `.env.example` contienen solo valores de muestra.

## Arranque

Requiere Git, Docker y Docker Compose.

```bash
git clone --recurse-submodules https://github.com/Mario-Gijon/cretevalleygis.git CreteValleyGIS
cd CreteValleyGIS
cp .env.example .env
# Edit .env and replace the two POSTGIS_*_PASSWORD examples with different random secrets.
docker compose up --build -d
```

Abre el frontend propio en <http://localhost:5177>. QGIS Server se publica localmente en <http://localhost:8085>; el frontend le consulta mediante el proxy del mismo origen `/qgis`. Si QGIS Server no responde, el mapa vuelve a OpenStreetMap y muestra un aviso no bloqueante.

La demo QWC2 permanece disponible en <http://localhost:5176/?t=qwc_demo>. Si solo quieres iniciar el frontend propio y QGIS Server, usa `docker compose up --build -d frontend qgis-server`. Vite conserva hot reload. Para ver los registros de este hito: `docker compose logs -f frontend qgis-server qgis-world-data`. Para detener el entorno: `docker compose down`.

El contenedor Vite ejecuta con el UID/GID del host para que los archivos de `Frontend/dist` sigan siendo editables. El valor predeterminado es `1000:1000`; si tu usuario usa otros identificadores, define `HOST_UID` y `HOST_GID` en `.env` antes de arrancar Compose.

## Integración local con Crete Valley DSS

El modo de entrega de publicaciones se habilita únicamente en Vite de desarrollo y necesita el puente Docker `cretevalleygis-dss-integration`. Compose crea una red interna (`10.254.241.0/24` por defecto) para que el backend DSS alcance FastAPI; los servicios publicados siguen ligados a `127.0.0.1`. En `.env` se puede ajustar `GIS_INTEGRATION_NETWORK`, `GIS_INTEGRATION_SUBNET` y `DSS_RETURN_URL` (por defecto `http://localhost:5173/dashboard/create`). Mantén ese retorno en loopback. La publicación seleccionada en el panel de comparación vuelve al DSS como una referencia opaca; el backend DSS obtiene los datos a través de `GIS_SERVICE_URL`, sin enviar credenciales en la URL.

Para iniciar el backend GIS y la red de integración sin reiniciar QWC2:

```bash
docker compose up --build -d backend
```

El GIS puede abrirse directamente: si no hay una sesión DSS válida, redirige al login del DSS y vuelve a `localhost:5177` sin transferir tokens en la URL.

El DSS vuelve a validar la publicación al crear el Issue y guarda una referencia compacta, no las geometrías ni los rásteres. Solo usa mediciones GIS automáticamente en TOPSIS cuando el dominio numérico, las unidades, el rango y la cobertura son compatibles; en otros casos conserva la medición como referencia. Las celdas de valores GIS verificadas quedan bloqueadas durante la evaluación.

En el asistente DSS, cada criterio GIS hoja muestra su modo efectivo («Objective values» o «Expert evaluation»). La representación de una única celda solar se ofrece como información de representatividad, no como advertencia de cobertura; los avisos reales por cobertura parcial o ausencia de datos se conservan. La integración sigue siendo de desarrollo local: el Compose de producción DSS no habilita el puente GIS y el Compose GIS actual está orientado a Vite en loopback. No usar estos valores locales como configuración de despliegue público.

## PostgreSQL y PostGIS local

El servicio `postgis` utiliza la imagen oficial `postgis/postgis:18-3.7`, fijada al digest verificado para `linux/amd64`. Su volumen Docker `postgis_data` se monta en `/var/lib/postgresql`; `PGDATA` es `/var/lib/postgresql/18/docker`, dentro de ese volumen según el diseño de PostgreSQL 18. Este volumen es independiente de `qgis_world_data`, que conserva los GeoTIFF, datos Natural Earth y proyectos de QGIS. No borres volúmenes para reiniciar los servicios.

Antes del primer arranque, copia `.env.example` a `.env` si todavía no existe y sustituye los dos valores de ejemplo por secretos aleatorios distintos (por ejemplo, genera cada uno con `openssl rand -hex 32`). El archivo `.env` está ignorado por Git y debe permanecer privado. Compose utiliza las variables `POSTGIS_ADMIN_USER`, `POSTGIS_ADMIN_PASSWORD`, `POSTGIS_APP_PASSWORD` y `POSTGIS_DB`. El administrador de inicialización es propietario de la base y no se pasa al backend. Un script de inicialización crea `cretevalleygis_app` sin superusuario, `CREATEDB`, `CREATEROLE`, propiedad de la base ni privilegios `CREATE` en esquemas. Las tablas de negocio se crean mediante migraciones explícitas ejecutadas por separado con el perfil administrativo. La imagen instala `postgis` y `postgis_topology` en la base configurada `cretevalleygis`. Las tablas `spatial_ref_sys`, `topology.layer` y `topology.topology` son metadatos de esas extensiones, no tablas de negocio. El script local solo configura el rol y el acceso. Las variables de inicialización se aplican únicamente cuando el directorio de datos está vacío: cambiarlas después no altera las credenciales que ya guarda PostgreSQL.

El contenedor de base solo pertenece a la red interna `postgis-private`, sin puerto publicado. Su subred local predeterminada es `10.254.240.0/24` (`POSTGIS_NETWORK_SUBNET`); cámbiala en `.env` si se solapa con otra red del equipo. FastAPI conserva la red Compose habitual para QGIS y se conecta además a la red privada mediante `postgis:5432`. El frontend y QWC2 no pertenecen a esa red. La conexión del backend usa exclusivamente el rol de aplicación y Psycopg 3.3.9; PostgreSQL es opcional para el arranque y para las funcionalidades GIS actuales.

```bash
docker compose up --build -d postgis backend
docker compose ps
curl -i http://localhost:7200/health
curl -i http://localhost:7200/health/database
docker compose exec postgis psql -U cretevalleygis_admin -d cretevalleygis -c 'SELECT version(), PostGIS_Full_Version(), current_database(), current_user;'
```

`/health` conserva su contrato y comprueba el almacenamiento de terreno del backend. El healthcheck Docker de PostGIS con `pg_isready` solo indica que el servidor acepta conexiones. `/health/database` comprueba aparte la autenticación de la aplicación, la identidad esperada y que `PostGIS_Full_Version()` puede ejecutarse; responde `200` cuando ambos servicios están disponibles y `503` con estados públicos genéricos si falla alguna comprobación. El backend no espera a PostGIS durante el arranque y la falta de base no desactiva otras rutas GIS.

Para diagnóstico se pueden consultar `docker compose logs postgis backend` y `docker compose exec postgis psql -U cretevalleygis_admin -d cretevalleygis`. Para verificar la ruta efectiva de almacenamiento usa `SHOW data_directory;`. Una copia lógica básica se puede guardar fuera del repositorio con `docker compose exec -T postgis pg_dump -U cretevalleygis_admin -d cretevalleygis -Fc > /secure/location/cretevalleygis.dump`. Ese archivo no incluye el volumen `qgis_world_data` ni los roles globales; protégelo como información privada y no lo añadas a Git.

El puerto PostgreSQL no se expone por defecto. Para usar DBeaver localmente, añade temporalmente un override Compose como el siguiente y levanta el servicio con ambos archivos; mantén el binding en loopback:

```yaml
services:
  postgis:
    ports:
      - "127.0.0.1:5432:5432"
```

```bash
docker compose -f compose.yaml -f compose.local-db.yaml up -d postgis
```

### Modelo GIS inicial y migraciones

Las migraciones viven en `Backend/migrations/` y se gestionan con Alembic 1.20.1 y SQLAlchemy 2.1.9. La revisión inicial `0001_projects_geometries` crea el esquema `gis`, sin habilitar ni mover extensiones PostGIS. Alembic se ejecuta únicamente bajo demanda como servicio `db-migrate` del perfil `migrations`; el backend normal no recibe las credenciales administrativas ni aplica DDL al arrancar. Las dependencias son compatibles con Python 3.12 del contenedor. Consulta el [tutorial oficial de Alembic](https://alembic.sqlalchemy.org/en/latest/tutorial.html) y las [versiones soportadas de SQLAlchemy](https://www.sqlalchemy.org/download.html).

```mermaid
erDiagram
    projects ||--o{ geometries : contains
    projects {
        uuid id PK
        varchar name
        varchar description
        timestamptz created_at
        timestamptz updated_at
    }
    geometries {
        uuid id PK
        uuid project_id FK
        varchar name
        geometry geometry
        integer geometry_revision
        timestamptz created_at
        timestamptz updated_at
    }
    projects ||--o| objective_comparisons : draft
    objective_comparisons {
        uuid id PK
        uuid project_id FK
        varchar catalog_version
        jsonb comparison_payload
        char content_fingerprint
        integer version
        timestamptz created_at
        timestamptz updated_at
    }
```

`gis.projects` contiene proyectos y `gis.geometries` sus entidades geográficas. Ambos usan UUID generados por PostgreSQL, nombres no vacíos y marcas temporales con zona horaria. No hay datos de demostración. La FK de `project_id` es obligatoria y `ON DELETE RESTRICT`; el gestor actual solo permite eliminar proyectos vacíos y mantiene esa restricción como garantía final.

La geometría es `geometry(Geometry,4326)` 2D y admite únicamente `Point`, `LineString`, `Polygon` y `MultiPolygon`. Restricciones PostGIS exigen SRID 4326, no vacío, validez topológica, coordenadas finitas dentro de longitud/latitud válidas y tipo permitido. No se reparan ni simplifican geometrías automáticamente; se conservan huecos y componentes separados. Los índices son B-tree en `project_id` y GiST en `geometry`. Las consultas futuras deben filtrar con funciones indexables, por ejemplo `ST_Intersects(geometry, ST_MakeEnvelope(..., 4326))`, y deben comprobar sus planes con `EXPLAIN`; una tabla pequeña puede usar legítimamente un escaneo secuencial.

La revisión `0003_objective_comparisons` añade un único borrador mutable por proyecto. `comparison_payload` JSONB conserva el orden explícito, snapshots GeoJSON acotados, celdas y procedencia; análisis y rásteres completos no se duplican. La comparación referencia los UUID/revisiones geométricas y los UUID/huellas exactos de análisis, pero no tiene FK a geometrías: borrar un área deja su snapshot consultable y la API la marca como ausente/invalidada. La FK del proyecto usa `ON DELETE CASCADE`, por lo que un proyecto vacío elimina su borrador; la restricción existente impide eliminar proyectos que aún tengan geometrías. Los borradores no son publicaciones históricas y no sustituyen los snapshots independientes que necesitará el DSS.

`geometry_revision` comienza en 1 y un trigger compara EWKB exacto para incrementarlo solo si cambia la representación geométrica. Renombrar no incrementa la revisión. La revisión local de OpenLayers es independiente; las mediciones y los resultados analíticos no se almacenan en estas tablas.

El rol de migración es el administrador local y se inyecta solo en el servicio one-shot del perfil `migrations`. `cretevalleygis_app` no es propietario de ninguna tabla y recibe `USAGE` del esquema más `SELECT`, `DELETE` y permisos de `INSERT`/`UPDATE` por columna para los campos de negocio; no puede modificar UUID, marcas temporales, revisión, DDL, extensiones ni `public.alembic_version`. Estos privilegios son de infraestructura y no implementan autorización de usuarios por proyecto.

Comandos administrativos (requieren `.env` local y PostGIS activo):

```bash
# Revisar la revisión aplicada, exigir que esté al día y consultar el historial.
docker compose --profile migrations run --rm db-migrate current
docker compose --profile migrations run --rm db-migrate current --check-heads
docker compose --profile migrations run --rm db-migrate history --verbose
docker compose --profile migrations run --rm db-migrate heads

# Crear un archivo de revisión vacío para añadir DDL escrito y revisado a mano.
docker compose --profile migrations run --rm db-migrate revision -m "describe schema change"

# Aplicar todas las migraciones pendientes de forma explícita.
docker compose --profile migrations run --rm db-migrate upgrade head
```

Antes de futuras migraciones, guarda un `pg_dump -Fc` en almacenamiento privado fuera del repositorio, comprueba que el archivo es legible y prueba su restauración en una base aislada. No uses `docker compose down -v` ni elimines `postgis_data`. En pruebas aisladas, `downgrade -1` revierte la revisión inicial; no ejecutes ese downgrade contra la base persistente. La suite `Backend/tests/test_spatial_schema.py` usa el rol de aplicación, una transacción revertida y una base desechable seleccionada con `SCHEMA_TEST_DATABASE`.

Para repetir esa prueba local, crea una base desechable desde `template1`, instala allí las extensiones y concede conexión al rol de aplicación. Sustituye el nombre de ejemplo por un identificador único; el ciclo de migración de prueba incluye upgrade repetido, downgrade de la última revisión y re-upgrade antes de aplicar los tests; elimina solo esa base desechable al terminar:

```bash
docker compose exec postgis createdb -U cretevalleygis_admin --owner=cretevalleygis_admin --template=template1 cretevalleygis_test
docker compose exec postgis psql -U cretevalleygis_admin -d cretevalleygis_test -c 'CREATE EXTENSION postgis; CREATE EXTENSION postgis_topology;'
docker compose exec postgis psql -U cretevalleygis_admin -d postgres -c 'GRANT CONNECT ON DATABASE cretevalleygis_test TO cretevalleygis_app;'
docker compose --profile migrations run --rm -e MIGRATIONS_DATABASE_NAME=cretevalleygis_test db-migrate upgrade head
docker compose --profile migrations run --rm -e MIGRATIONS_DATABASE_NAME=cretevalleygis_test db-migrate upgrade head
docker compose --profile migrations run --rm -e MIGRATIONS_DATABASE_NAME=cretevalleygis_test db-migrate downgrade -1
docker compose --profile migrations run --rm -e MIGRATIONS_DATABASE_NAME=cretevalleygis_test db-migrate upgrade head
docker compose run --rm --no-deps -v "$PWD/Backend/tests:/app/tests:ro" -e SCHEMA_TEST_DATABASE=cretevalleygis_test backend /opt/backend-venv/bin/python -m unittest -v /app/tests/test_spatial_schema.py
docker compose exec postgis dropdb -U cretevalleygis_admin cretevalleygis_test
```

La API REST alimenta ahora la selección de proyectos y la persistencia explícita de geometrías del frontend. No hay autenticación ni autorización por usuario; exponer el servicio fuera del equipo local no es seguro. Almacenamiento en EPSG:4326 no significa que todas las operaciones GIS sean válidas en regiones polares o a través del antimeridiano: el mapa Web Mercator no puede representar latitudes superiores a aproximadamente 85,05° y la carga de un proyecto con una entidad fuera de ese rango se rechaza completa, sin alterar sus coordenadas. El esquema no impone los límites de teselas Copernicus a todas las geometrías.

### API REST de proyectos y geometrías

FastAPI publica las rutas bajo `/api/projects`. PostgreSQL/PostGIS es la fuente de verdad; las operaciones REST usan únicamente `cretevalleygis_app`, conexiones asíncronas cortas y un máximo de ocho conexiones simultáneas por proceso. Cada conexión limita las consultas a 5 segundos y la espera por bloqueos a 2 segundos. El frontend permite elegir exploración temporal o un proyecto persistente, crear proyectos con nombre y descripción, recuperarlos y gestionarlos desde un diálogo. No crea proyectos de forma automática.

| Método y ruta | Función | Respuesta correcta |
| --- | --- | --- |
| `GET /api/projects?limit=50&offset=0` | Lista proyectos | `200` y página |
| `POST /api/projects` | Crea un proyecto | `201` y proyecto |
| `GET /api/projects/{project_id}` | Recupera un proyecto | `200` o `404` |
| `PATCH /api/projects/{project_id}` | Cambia `name`, `description` o ambos (`description: null` la elimina) | `200`, `404`, `412` |
| `DELETE /api/projects/{project_id}` | Elimina solo un proyecto vacío | `204`, `404`, `409`, `412` |
| `GET /api/projects/{project_id}/geometries?limit=20&offset=0` | Lista geometrías del proyecto | `200` y página |
| `POST /api/projects/{project_id}/geometries` | Crea una geometría | `201` y geometría |
| `GET /api/projects/{project_id}/geometries/{geometry_id}` | Recupera una geometría dentro del proyecto | `200` o `404` |
| `PATCH /api/projects/{project_id}/geometries/{geometry_id}` | Cambia `name`, `geometry` o ambos | `200`, `404` o `412` |
| `DELETE /api/projects/{project_id}/geometries/{geometry_id}` | Elimina una geometría | `204`, `404` o `412` |

Ejemplo reproducible de creación y lectura:

```bash
project=$(curl -fsS -X POST http://localhost:7200/api/projects \
  -H 'Content-Type: application/json' \
  -d '{"name":"Proyecto de evaluación territorial","description":"Área piloto"}')
project_id=$(printf '%s' "$project" | python -c 'import json,sys; print(json.load(sys.stdin)["id"])')

curl -i -X POST "http://localhost:7200/api/projects/$project_id/geometries" \
  -H 'Content-Type: application/json' \
  -d '{"name":"Punto de referencia","geometry":{"type":"Point","coordinates":[24.85,35.2]}}'
curl -i "http://localhost:7200/api/projects/$project_id/geometries?limit=20&offset=0"
```

Los UUID, fechas y `geometry_revision` los genera PostgreSQL. El contrato solo admite objetos GeoJSON `Point`, `LineString`, `Polygon` y `MultiPolygon` en orden longitud/latitud EPSG:4326, con dos dimensiones. No acepta `Feature`, `crs`, propiedades adicionales, tipos no soportados, anillos abiertos ni geometrías topológicamente inválidas. No cierra, repara, reproyecta, redondea ni simplifica coordenadas. Cada geometría admite como máximo 50.000 posiciones y 6 MiB de GeoJSON; el cuerpo completo de la API está limitado a 8 MiB. PostGIS aplica además las restricciones de tipo, dominio y validez del esquema.

Cada proyecto incluye `geometry_count` y una versión opaca; la lectura individual y cada escritura devuelven el ETag HTTP fuerte correspondiente. La versión de proyecto se calcula con UUID, nombre, descripción y `updated_at`, y protege sus metadatos: la actividad de geometrías no modifica esta fecha. El listado cuenta los elementos confirmados en PostgreSQL por página mediante una consulta agregada, sin recuperar coordenadas ni generar consultas N+1. El cliente busca por nombre y descripción y ordena por nombre o edición de metadatos.

El `PATCH` de proyecto diferencia campos omitidos de nulos: un cuerpo vacío, un nombre nulo/blanco, campos desconocidos o valores fuera de límite se rechazan; `description: null` borra la descripción. La escritura requiere `If-Match`; sin la cabecera responde `428`, con formato inválido `400` y con versión obsoleta `412`. El servidor bloquea la fila antes de comparar y escribir. El cliente conserva el formulario ante conflicto, permite cargar la versión actual o volver a aplicar conscientemente los cambios, y consulta el estado tras una respuesta incierta.

La eliminación de proyecto requiere `If-Match` y solo admite proyectos sin geometrías. El backend comprueba el recuento confirmado y la FK `ON DELETE RESTRICT` protege ante inserciones concurrentes. Si hay elementos devuelve `409` y conserva el proyecto y sus geometrías; no hay borrado en cascada. Las publicaciones se almacenan sin FK al proyecto y sobreviven a su eliminación.

La respuesta de una geometría incluye `geometry_revision` y `version`; las respuestas individuales de lectura y escritura también envían el `ETag` HTTP fuerte correspondiente. El ETag es una huella opaca del UUID, pertenencia, nombre, revisión geométrica, fecha de actualización y EWKB persistido. Para `PATCH` y `DELETE` se requiere `If-Match: "<version>"`; una petición sin cabecera devuelve `428`, con formato inválido `400` y con versión obsoleta `412`. El servidor bloquea la fila dentro de la misma transacción antes de comparar y escribir, por lo que un renombrado concurrente también se detecta. El token evita cambios de esquema y no es un mecanismo de autenticación. En listados, cada elemento incluye `version`, que se envía entre comillas en la siguiente cabecera `If-Match`.

`geometry_revision` empieza en 1 y el trigger existente la incrementa solo si cambia EWKB. Renombrar no la incrementa; una geometría idéntica recuperada y guardada conserva la revisión. La API general de proyectos mantiene `ST_AsGeoJSON(geometry, 17, 0)` por compatibilidad con las identidades de los snapshots solares existentes; ese formato puede redondear coordenadas pequeñas y no sirve como representación para validar EWKB topográfico. El inicio de un trabajo topográfico persistente decodifica el EWKB almacenado directamente y devuelve `canonical_geometry` junto a la identidad del trabajo. Python serializa esos doubles en JSON con una representación IEEE-754 que permite reconstruirlos. Las pruebas comprueban Polygon y MultiPolygon, decimales de alta precisión, huecos y orden de componentes.

Los listados ordenan de forma estable por `created_at, id`, devuelven `has_more` y `next_offset`, y no cargan colecciones ilimitadas. Proyectos: límite predeterminado 50 y máximo 100. Geometrías: predeterminado 20 y máximo 50 para moderar el tamaño de cada respuesta. Continúa con `offset=next_offset` hasta que `has_more` sea `false`.

Los errores públicos incluyen `400` para `If-Match` mal formado, `404` para un recurso ausente o fuera del proyecto indicado, `409` para conflictos de integridad o bloqueo, `412` para una versión obsoleta, `413` para cuerpos mayores de 8 MiB, `422` para datos o geometrías inválidas, `428` cuando falta `If-Match` y `503` si la base está saturada o no disponible. Las respuestas no incluyen SQL, DSN, trazas ni contenido de geometrías inválidas. Cada escritura se ejecuta en una transacción: confirma antes de responder y revierte si falla.

### Persistencia desde el mapa

En **Áreas**, el selector **Proyecto** ofrece *Exploración temporal* y los proyectos existentes; `+` crea un proyecto y **Gestionar proyectos** abre el catálogo. El diálogo permite buscar por nombre o descripción, ordenar y consultar metadatos, recuentos confirmados, fechas y proyecto activo. Crear desde allí no cambia el mapa; abrir reutiliza el mismo flujo seguro del selector. La aplicación recuerda solo el UUID del último proyecto seleccionado en `localStorage` y lo recupera en el siguiente inicio si todavía existe y el servidor está disponible. Si falla el listado o la recuperación, el mapa y el modo temporal siguen utilizables y el panel ofrece reintento.

Los elementos temporales viven solo en memoria. En un proyecto, dibujar, editar, renombrar, crear buffers u operaciones geométricas sigue siendo local hasta que se pulsa **Guardar**. Los registros cargados se recuperan secuencialmente con paginación (100 proyectos y 25 geometrías por página en el frontend), validación del proyecto, UUID, respuesta, límites de tamaño, GeoJSON y cobertura completa; cualquier página inválida o error impide la hidratación parcial. La carga es de solo lectura. La paginación por `offset` no es una instantánea: escrituras concurrentes durante una carga pueden cambiar las posiciones entre páginas; vuelve a cargar el proyecto para actualizarlo. Los GeoJSON se conservan en WGS84 2D con su precisión, huecos y componentes; una geometría fuera del límite de Web Mercator bloquea la carga completa para evitar una representación o sobrescritura engañosa.

Cada geometría mantiene un ID local de OpenLayers estable durante su sesión y, por separado, UUID de PostGIS, UUID del proyecto, `geometry_revision` del servidor, versión ETag y revisión local de geometría. Recibir el resultado de `POST` nunca cambia el ID local. El GeoJSON original del servidor permanece como referencia mientras no se edite la geometría; el nombre por sí solo genera un `PATCH` que contiene únicamente `name`. Las ediciones de vértices usan la revisión local existente para invalidar análisis y solo envían `geometry` al guardar explícitamente. La revisión local nunca se sustituye por `geometry_revision`.

La lista y la ficha indican **Temporal**, **Sin guardar**, **Guardando**, **Guardado**, **Cambios sin guardar**, **Error de guardado**, **Conflicto**, **Resultado incierto** o **No existe en servidor**. Las eliminaciones del proyecto esperan confirmación `204` con `If-Match` antes de retirar la entidad local. Las eliminaciones múltiples son solicitudes independientes; un fallo conserva la entidad afectada y su estado.

Los `PATCH` y `DELETE` envían `If-Match` con la versión confirmada más reciente. Un `412` conserva los cambios locales y ofrece cargar explícitamente la versión remota o conservar los cambios y volver a aplicarlos con confirmación. Si un `POST` pierde su respuesta, no se reintenta automáticamente: se puede consultar el proyecto, asociar manualmente un registro candidato o confirmar un nuevo envío aceptando el riesgo de duplicación. Un `PATCH` incierto se reconcilia con una lectura; un `DELETE` incierto se confirma consultando si el registro aún existe. Los cambios sin guardar advierten antes de cerrar o recargar la pestaña. Los cambios locales no se guardan durante el cierre.

Al cambiar de proyecto se confirma el reemplazo del contenido local; lecturas antiguas se cancelan e ignoran. Las escrituras se serializan y no se cancelan como si eso revirtiera la transacción del servidor. Pasar a modo temporal separa las entidades visibles de sus asociaciones persistentes sin modificar el servidor. El gestor bloquea la eliminación del proyecto activo si hay geometrías en el mapa, trazado u operación en curso, y vuelve a consultar el servidor ante conflicto, desaparición o resultado incierto. Borrar un proyecto distinto del activo no altera el mapa actual. Al recuperar un proyecto, las estadísticas persistentes vigentes se consultan en segundo plano con concurrencia limitada; el historial se carga bajo demanda. Los borradores comparativos se persisten por proyecto y las publicaciones inmutables se pueden recuperar por UUID. Perfiles, marcadores y estado de cámara 3D no se persisten. No hay autenticación, autorización por proyecto, borradores GIS offline ni historial de geometrías. Los `3F000` (esquema ausente) y `42P01` (tabla ausente) se devuelven como `503` de persistencia no preparada; los errores SQL no relacionados conservan su clasificación.

**Ver todas las geometrías** encuadra los elementos abiertos en 2D o 3D sin guardar la cámara y mantiene rumbo e inclinación en 3D. La acción se omite con una explicación si el conjunto cruza el antimeridiano, abarca al menos medio mundo o rebasa el límite de latitud de Web Mercator; no intenta producir un encuadre ambiguo.

Actualizar el catálogo solo consulta la lista y nunca sustituye las geometrías del mapa. Reintentar la apertura de un proyecto fallido y recargar expresamente el proyecto activo son acciones separadas; antes de reemplazar el espacio de trabajo se protegen ediciones locales, conflictos, escrituras inciertas y operaciones en curso. Si una recuperación automática inicial termina después de que el usuario haya empezado a dibujar, los dibujos se conservan en modo temporal y la apertura queda a elección del usuario.

Una respuesta `2xx` de escritura con JSON incompleto, ilegible, inválido o asociado a otro UUID se trata como resultado incierto: el usuario debe consultar/reconciliar el servidor antes de volver a enviar. Los candidatos de `POST` se muestran con fecha e ID abreviado y requieren asociación manual uno a uno; nombre y coordenadas coincidentes nunca asocian registros automáticamente. Un reintento explícito puede crear duplicados: el cliente no ofrece garantía de creación exactamente una vez cuando se pierde una respuesta, y no hay clave de idempotencia en el contrato REST actual. La actualización parcial de un proyecto guarda las entidades confirmadas, conserva las pendientes y no cambia de proyecto hasta que todas las escrituras requeridas estén confirmadas.

El backend continúa arrancando si PostgreSQL no está disponible. En ese caso estas rutas responden `503`. `/health` mantiene su contrato y las rutas de proyectos comprueban la sesión compartida con DSS y el propietario de cada recurso.

Las pruebas HTTP necesitan una base PostGIS desechable migrada y un backend temporal con `DATABASE_NAME` apuntando a ella. Aplica `upgrade head` sobre esa base y configura una clave de firma exclusiva de la prueba en `API_TEST_JWT_SECRET`. La suite firma las solicitudes con esa clave y el backend verifica la cookie y el origen mediante el flujo habitual. `API_TEST_ORIGIN` debe coincidir con `GIS_FRONTEND_ORIGIN`. Ejecuta las pruebas con las dependencias de `Backend` instaladas.

```bash
# Terminal 1: backend temporal; conserva la base persistente habitual.
docker compose run --rm --no-deps -p 127.0.0.1:7201:7200 \
  -e DATABASE_NAME=cretevalleygis_test \
  -e DSS_JWT_SECRET="$API_TEST_JWT_SECRET" -e GIS_FRONTEND_ORIGIN="$API_TEST_ORIGIN" backend \
  /opt/backend-venv/bin/uvicorn app.main:app --host 0.0.0.0 --port 7200

# Terminal 2: la suite escribe únicamente en la base indicada por el backend temporal.
API_TEST_BASE_URL=http://127.0.0.1:7201 API_TEST_JWT_SECRET="$API_TEST_JWT_SECRET" API_TEST_ORIGIN="$API_TEST_ORIGIN" \
  python3 -m unittest discover -s Backend/tests -p 'test_projects_api_integration.py' -v
```

Ese módulo prueba CRUD, cuatro tipos geométricos, precisión, versiones obsoletas, escrituras concurrentes, paginación, aislamiento por proyecto y rollback. Para incluir análisis de terreno y comparaciones, prepara también un `/io/data` desechable con la capa pública Natural Earth 1:10m de tierras emergidas bajo `world/data/land_10`. Ejecuta `unittest discover` con acceso al mismo `/io/data` que el backend temporal, porque la comprobación de procedencia consulta los manifiestos y rásteres generados. Define también `SCHEMA_TEST_DATABASE` y la conexión a la base temporal para incluir las pruebas de esquema. Retira los recursos temporales al terminar.

La suite unitaria y las comprobaciones espaciales existentes se ejecutan con:

```bash
docker compose run --rm --no-deps -e PYTHONDONTWRITEBYTECODE=1 \
  -v "$PWD/Backend:/app" backend \
  /opt/backend-venv/bin/python -m unittest discover -s /app/tests -v
```

`Backend/tests/test_geojson_validation.py` prueba el contrato estructural sin base de datos.

Posibles relaciones futuras, aún no implementadas: vincular un proyecto a una decisión del DSS cuando se defina su identificador externo; marcar explícitamente una geometría como alternativa en una relación funcional; vincular análisis a `geometry_id` y `geometry_revision`; asociar resultados de criterios con análisis y procedencia; y añadir catálogos de capas, usuarios y permisos. Un polígono no se considera automáticamente una alternativa y las tablas no almacenan todavía resultados ni procedencias analíticas.

## Mapas base y datos de análisis

El selector incluye **Minimalista** (OpenFreeMap Positron, inicial), **Oscuro** (Dark), **Detallado** (Liberty), OpenStreetMap y Crete Valley GIS (QGIS). OpenFreeMap usa `ol-mapbox-style` sobre la instancia OpenLayers existente; los estilos y sus recursos vectoriales se cargan al elegir cada estilo, sin clave de API. Si falla la carga, el visor vuelve a OpenStreetMap y muestra un aviso sin bloquear las herramientas.

Las atribuciones de los mapas se muestran en el control del mapa y en el panel: [OpenFreeMap](https://openfreemap.org/), [OpenMapTiles](https://openmaptiles.org/) y [OpenStreetMap](https://www.openstreetmap.org/copyright) para los estilos vectoriales; OpenStreetMap para su mapa base; Natural Earth para QGIS. Consulta [OpenFreeMap Quick Start](https://openfreemap.org/quick_start/) y la [documentación de `ol-mapbox-style`](https://openlayers.org/ol-mapbox-style/). Los mapas base son únicamente para visualización: los futuros criterios deberán calcularse con los datos geográficos originales, nunca leyendo los colores de teselas renderizadas.

## Mapa mundial propio

El servicio ejecuta QGIS Server `3.44.16` desde la imagen oficial de QGIS, fijada por versión y digest. Los límites se configuran con `QGIS_SERVER_CPUS` (predeterminado `1.0`) y `QGIS_SERVER_MEMORY` (predeterminado `1g`), definidos en `.env.example`. Compose toma estos valores del entorno activo, de modo que desarrollo y producción pueden usar archivos de entorno independientes sin cambiar el YAML. El servidor de producción compartido debe recibir límites acordes a los recursos que asigne la Universidad de Jaén; mientras no se conozcan, no se presupone una capacidad mayor. El servicio auxiliar `qgis-world-data` prepara únicamente los 18 conjuntos necesarios de Natural Earth: tierra, países, límites, localidades, ríos y lagos para 1:110m, 1:50m y 1:10m. Cada archivo comprimido se valida con SHA-256 antes de extraerse a un volumen Docker; no se versionan los datasets ni el proyecto generado.

El proyecto cambia de escala entre 1:110m, 1:50m y 1:10m, y QGIS gestiona los límites de visibilidad. Las etiquetas de países, ciudades, ríos y lagos usan la colocación anticolisión de QGIS. El WMS expone grupos de nombres por tema, por ejemplo `boundaries_110m,boundaries_50m,boundaries_10m` y `rivers_110m,rivers_50m,rivers_10m`.

La preparación es incremental: reutiliza los shapefiles íntegros que ya existen, valida sus componentes y actualiza `world.qgs` de forma atómica sin borrar el volumen ni sustituir datasets previos. Para volver a ejecutar la preparación sobre el volumen actual:

```bash
docker compose run --rm --no-deps qgis-world-data
docker compose restart qgis-server
```

El origen, las descargas seleccionadas, sus huellas SHA-256, estilos y procedimiento están declarados en `QGIS/scripts/prepare-world.py`.

## Relieve local

La topografía usa una tesela del **Copernicus DEM GLO-30 Public**, un modelo digital de superficie de 30 m. El producto público está disponible sin cuenta AWS en el bucket `copernicus-dem-30m`, con cobertura incompleta en algunos países. Se almacena el COG original en `terrain/source/tiles` y los GeoTIFF derivados en `terrain/derived` del volumen Docker persistente `qgis_world_data`; ningún ráster se versiona en Git. El recorte de prueba cubre el macizo del Ida en Creta, caja WGS84 `24.60,35.10,24.96,35.35`. Se descargó una tesela de 1° × 1° (14.584.365 bytes); los dos derivados ocupan aproximadamente 4,67 MB.

El script `QGIS/scripts/prepare-terrain.py` es reutilizable: recibe `--bbox oeste,sur,este,norte` y `--name`, o las variables `TERRAIN_BBOX` y `TERRAIN_AREA_NAME`. Limita cada preparación a 4° por lado, 16 teselas y 30 millones de píxeles proyectados a 30 m; comprueba los tres límites antes de descargar. Los límites se pueden ajustar con `TERRAIN_MAX_SPAN_DEGREES`, `TERRAIN_MAX_TILES` y `TERRAIN_MAX_RASTER_PIXELS`. El trabajo tiene un límite predeterminado de 30 minutos (`TERRAIN_JOB_TIMEOUT_SECONDS`); al expirar o fallar libera el único espacio de trabajo activo. Conserva originales, registra ETag y SHA-256, reusa archivos válidos, recorta/reproyecta a un CRS métrico local, genera hillshade con GDAL y actualiza el proyecto QGIS de forma separada a los vectores. El ráster de elevación mantiene metros, datum vertical EGM2008 y NoData `-9999`. Como el COG público no declara NoData, se enmascaran las zonas de mar con Natural Earth 1:10m; los píxeles sin datos son transparentes y no representan 0 m. El producto es un DSM, por lo que vegetación y edificios pueden influir en la cota.

Para preparar otra zona, copia `.env.example` a `.env`, cambia el nombre y la caja, y ejecuta:

```bash
docker compose run --rm --no-deps qgis-world-data
docker compose restart qgis-server
```

La etapa de elevación reutiliza la tesela y los derivados si sus checksums y metadatos siguen válidos. Un fallo en la descarga o procesamiento topográfico no impide que se sirvan Natural Earth y el frontend. En el visor, las dos capas aparecen apagadas por defecto y tienen controles de opacidad. ETOPO conserva la escala absoluta mundial; cada terreno Copernicus usa una escala adaptativa regional con paleta interpolada y leyenda recibida del backend. Las escalas regionales no son comparables directamente entre zonas. Los valores NoData permanecen transparentes.

### Copernicus DEM: licencia y atribución

GLO-30 Public se ofrece gratuitamente para el público conforme a la licencia Copernicus WorldDEM-30. La licencia permite reproducir, adaptar y comunicar el producto bajo sus condiciones; la aplicación muestra los avisos requeridos para el original y el producto derivado, así como el descargo de responsabilidad. La disponibilidad de teselas públicas no cubre todos los países.

Aviso para el original: “© DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved.”

Aviso para productos modificados: “produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved.”

Aviso de responsabilidad: “The organisations in charge of the Copernicus programme by law or by delegation do not incur any liability for any use of the Copernicus WorldDEM-30”. El servicio local de desarrollo está enlazado solo a loopback; no publica el DEM en una URL externa.

Fuentes oficiales: [producto, especificaciones y licencia](https://dataspace.copernicus.eu/explore-data/data-collections/copernicus-contributing-missions/collections-description/COP-DEM), [bucket público y acceso sin cuenta AWS](https://registry.opendata.aws/copernicus-dem/), [estructura COG](https://copernicus-dem-30m.s3.amazonaws.com/readme.html) y [licencia del GLO-30](https://dataspace.copernicus.eu/sites/default/files/media/files/2025-06/copernicus_contributing_mission_data_access_v2_cop_dem_licenses.pdf).

## Relieve mundial y resolución automática

El fallback mundial utiliza **ETOPO 2022 surface, 60 arc-seconds** de NOAA NCEI: un solo GeoTIFF de cobertura global que integra elevación terrestre y batimetría oceánica, con celdas de aproximadamente 1,85 km en el ecuador. Su CRS horizontal es WGS84 (EPSG:4326) y las alturas están referidas a EGM2008. NOAA publica el producto bajo CC0 1.0 y recomienda citarlo mediante el [DOI 10.25921/fd45-gt74](https://doi.org/10.25921/fd45-gt74); no es apto para navegación.

El GeoTIFF original se guarda separado en `terrain/global/source`; GDAL crea productos `terrain/global/derived` comprimidos, en bloques y con pirámides internas. La caché GDAL está limitada a 192 MiB y las estadísticas se procesan por bloques. En la preparación actual, el original ocupa 465.969.062 bytes y los dos derivados 746.076.156 bytes en el volumen Docker. Los rásteres no se guardan en Git. El frontend decide qué fuente pedir según `TERRAIN_VISIBILITY_THRESHOLDS` en `Frontend/src/lib/topographic-layers.ts`: ETOPO se muestra desde 800 m por píxel; Copernicus se muestra hasta 60 m por píxel si cubre al menos el 80 % de la vista. En las escalas intermedias, con cobertura insuficiente o muy cerca fuera de la zona preparada, conserva solo el mapa base. Cada casilla solicita como máximo una fuente WMS; la preferencia permanece marcada mientras la capa está temporalmente oculta. QGIS usa remuestreo bilineal solo al representar los rásteres; los GeoTIFF originales y sus valores no cambian. Las opacidades iniciales, contrastadas visualmente sobre OpenStreetMap, son 15 % para el sombreado y 10 % para la elevación.

ETOPO 60″ sirve para visualización general, no para navegación ni como dato local validado para análisis detallados. Copernicus de 30 m ofrece mayor detalle visual en el macizo del Ida, pero sigue siendo un DSM y requiere validación específica antes de un uso analítico. Los valores negativos representan batimetría; NoData permanece transparente y no se confunde con 0 m. La interfaz muestra el rango mundial de elevación y la resolución disponible. Fuentes: [NOAA ETOPO Global Relief Model](https://www.ncei.noaa.gov/products/etopo-global-relief-model) y [guía del producto](https://www.ngdc.noaa.gov/mgg/global/relief/ETOPO2022/docs/1.2%20ETOPO%202022%20User%20Guide.pdf).

### Relieve de exploración Mapzen

La topografía de exploración de todo el mapa utiliza las teselas [Mapzen Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) en AWS Open Data, servidas en formato Terrarium (`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`). Cada tesela PNG de 256 × 256 píxeles codifica elevaciones en metros mediante `256 × R + G + B/256 − 32768`. Es un mosaico de fuentes abiertas con resoluciones y coberturas variables; la disponibilidad hasta zoom 15 no implica que todos los lugares tengan el mismo detalle. La aplicación conserva como atribución visible el enlace de [fuentes y créditos de Tilezen/Mapzen](https://github.com/tilezen/joerd/blob/master/docs/attribution.md), con las condiciones de los proveedores incluidos.

### Visor interactivo 3D

El selector **2D | 3D** abre un visor MapLibre GL JS `6.20.0` cargado de forma diferida. OpenLayers sigue siendo el motor principal y conserva su instancia, herramientas, geometrías y análisis: al activar 3D se desacopla temporalmente su destino de renderizado y se vuelve a conectar al regresar. Cada transición lee la cámara del visor que está activo; el centro y la escala aproximada pasan entre motores con la conversión de zoom correspondiente (MapLibre usa teselas mundiales de 512 px y OpenLayers de 256 px). Al entrar en 3D se usa siempre el centro y zoom actuales de 2D, conservando el rumbo e inclinación 3D previos. Al salir, el centro y la escala 3D se aplican a OpenLayers; rumbo e inclinación quedan guardados para la siguiente entrada. **Volver a Creta** restablece además centro, zoom, rumbo norte e inclinación.

El visor ofrece los estilos vectoriales OpenFreeMap **Minimalista**, **Detallado** y **Oscuro**, navegación, zoom, giro, inclinación, restablecimiento de norte/perspectiva y exageración vertical ajustable (1× por defecto). La exageración cambia solo la presentación. MapLibre comparte la fuente y la caché de decodificación de Terrarium ya usada por el mapa 2D. Como MapLibre interpreta el RGB y no usa alfa como máscara DEM, el adaptador solicita como máximo z15, detecta los píxeles negros RGB `0,0,0` como NoData y completa huecos con hasta tres niveles de teselas padre geográficamente correspondientes. Solo entrega teselas opacas completamente válidas; si aún hay huecos, omite la tesela sin inventar cotas y comunica la cobertura en el visor. Las cancelaciones de solicitudes que MapLibre descarta al mover o cambiar el estilo no se presentan como errores. La cobertura y resolución de Mapzen varían por región; estas superficies son de exploración visual y no sustituyen los datos preparados para análisis.

En la vista 3D se ocultan temporalmente las herramientas 2D que no están implementadas sobre el terreno. Los dibujos y análisis se mantienen en memoria y reaparecen al volver a OpenLayers. La interfaz indica fallos de WebGL o falta de elevación; sigue siendo posible regresar al modo 2D.

Las geometrías de sesión se derivan de `useDrawingTools` como GeoJSON WGS84 hacia una única fuente GeoJSON de MapLibre. Capas nativas de relleno, contorno, línea y punto se dibujan sobre el terreno; Polygon, MultiPolygon y sus huecos conservan las coordenadas originales. Actualizar, seleccionar o renombrar elementos solo actualiza esa fuente; al cambiar estilo, MapLibre restaura una vez las capas y recibe los datos más recientes. Un clic selecciona el ID compartido y abre su ficha sin mover la cámara; localizar desde la lista encuadra toda la extensión y conserva rumbo e inclinación. Si hay geometrías superpuestas, se prioriza punto, línea y después superficie; entre superficies gana la creada más recientemente. Las vistas previas de buffers, perfiles y operaciones geométricas requieren volver a 2D. La elevación 3D es solo una visualización exploratoria: no cambia ni recalcula las mediciones o análisis derivados de Copernicus.

El selector conserva cinco mapas base convencionales y agrupa bajo **Mapas topográficos** tres opciones directas: **Elevación**, **Pendientes** y **Orientación de laderas**. Cada una combina el estilo vectorial Positron con esta misma fuente y capa WebGL, de modo que carreteras y nombres siguen visibles. La sección de topografía aparece únicamente con una de esas tres vistas. Las preferencias de relieve sombreado y modo de elevación se conservan al cambiar de mapa; la selección temática guardada por versiones anteriores se migra a la vista equivalente. ETOPO se pausa para evitar duplicar el relieve.

El sombreado (30 %) se mantiene independiente de la representación temática, que empieza en elevación (70 %); ambos pueden combinarse. Al elegir otro mapa base, la capa WebGL se desactiva sin perder la selección. OpenLayers procesa la fuente en una única capa `WebGLTile`; cuando hay una representación temática, la iluminación modula suavemente sus colores. El sombreado usa exageración vertical 1,1×, con iluminación a 45° de elevación y 315° de azimut. Los valores y el relieve se estiman al representar; los valores numéricos originales no se alteran.

La escala predeterminada es **absoluta**: mantiene una correspondencia fija entre altitud y color, independiente del zoom y la región. La rampa terrestre continua usa 0 m `#367d53`, 250 m `#7fa65e`, 500 m `#b6bc75`, 1.000 m `#d4b87b`, 1.500 m `#b28a64`, 2.500 m `#906b64`, 4.000 m `#765470` y 9.000 m `#523a69`. La escala oceánica independiente pasa de `#092e53` a −11.000 m por `#145d8b` a −8.000 m, `#3d91af` a −4.000 m y `#79b2ad` a −2.000 m, y enlaza suavemente con el verde terrestre a 0 m. La leyenda reutiliza esos puntos y posiciones no lineales. Las teselas Terrarium codifican solo una cota, no una máscara de costa: las depresiones terrestres bajo el nivel del mar pueden tomar tonos de la rampa oceánica (por ejemplo, alrededor del mar Muerto), y no se pueden clasificar con certeza sin datos adicionales de tierra/agua. Las teselas transparentes permanecen transparentes.

El modo **adaptativo regional** sigue disponible como opción. Al activarlo o solicitar «Recalcular», muestrea una cuadrícula de 12 × 12 puntos de las teselas visibles ya cargadas, calcula los percentiles 5 y 95 de las cotas no negativas y fija ese rango hasta que se solicite otro cálculo. Requiere al menos 180 muestras y aplica un rango mínimo de 400 m para zonas llanas; si los datos son insuficientes, vuelve a la paleta absoluta y permite reintentar después de cargar más teselas. La leyenda identifica valores inferiores o superiores al rango. La caché de muestreo se limita a 96 teselas y 12 × 12 valores por tesela.

Las tres vistas topográficas se representan desde el zoom mínimo del visor (2) hasta el nivel de datos disponible (15). Las vistas mundiales se calculan con las teselas de baja resolución correspondientes y se indican como generalizadas; no se fuerza contraste artificial. Al acercar, se solicitan niveles progresivamente más detallados. No hay precarga: se reutiliza una única fuente y capa WebGL, y la caché queda limitada a 96 teselas. Los umbrales, las clases, la paleta, la escala y los parámetros de sombreado están centralizados en `Frontend/src/lib/exploration-terrain.ts`.

Las derivadas usan clases fijas: pendiente = 100 × módulo del gradiente central, en rangos 0–5, >5–15, >15–30, >30–60 y >60 %, con los colores compartidos con QGIS. La orientación es el azimut de descenso, en grados desde el norte en sentido horario, con ocho categorías cardinales; las superficies de hasta 0,1 % se marcan «plana / sin orientación». Ambas se calculan también desde zoom 2 con la resolución efectiva de la tesela seleccionada, limitada a z15, y se convierten a distancia terrestre con el coseno de la latitud de la vista. El sobremuestreo por encima de z15 no aumenta artificialmente la pendiente. Como Terrarium no contiene máscara tierra/agua, la derivada solo se muestra cuando el centro y sus cuatro vecinos tienen elevación positiva: esto oculta batimetría, pero también puede ocultar depresiones terrestres bajo el nivel del mar y algunos píxeles costeros. Las muestras próximas a bordes de tesela pueden producir pequeñas discontinuidades. Los resultados son visuales, varían con la resolución de origen y no sustituyen rásteres numéricos validados para criterios del DSS.

Esta capa sirve para explorar, no para mediciones ni análisis objetivos. Cuando el relieve está visible, el sombreado general ETOPO se oculta para no duplicar sombras. En los modos de capas independientes, un hillshade preparado pausa Mapzen; con cualquiera de las tres vistas topográficas, Mapzen permanece debajo del terreno preparado y visible fuera de su polígono. Al cerrar el terreno, la preferencia independiente se reactiva automáticamente. Los terrenos Copernicus y sus derivados analíticos conservan su estado independiente. Si falla WebGL o el acceso a teselas, permanecen disponibles el mapa base vectorial (con OpenStreetMap como respaldo) y las herramientas.

Para preparar o actualizar las capas sin volver a descargar datos válidos:

```bash
docker compose run --rm --no-deps qgis-world-data
docker compose restart qgis-server
```

Pruebas directas del servicio:

```bash
curl 'http://localhost:8085/ogc/world?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetCapabilities'
curl -o /tmp/crete-world.png 'http://localhost:8085/ogc/world?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&CRS=EPSG:3857&BBOX=-20037508,-10018754,20037508,10018754&WIDTH=1024&HEIGHT=512&LAYERS=land_110m,land_50m,land_10m,countries_110m,countries_50m,countries_10m&STYLES=&FORMAT=image/png'
curl -o /tmp/crete-hillshade.png 'http://localhost:8085/ogc/world?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&CRS=EPSG:3857&BBOX=2730000,4140000,2840000,4260000&WIDTH=900&HEIGHT=700&LAYERS=terrain_hillshade&STYLES=&FORMAT=image/png&TRANSPARENT=TRUE'
curl -o /tmp/crete-elevation.png 'http://localhost:8085/ogc/world?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&CRS=EPSG:3857&BBOX=2730000,4140000,2840000,4260000&WIDTH=900&HEIGHT=700&LAYERS=terrain_elevation&STYLES=&FORMAT=image/png&TRANSPARENT=TRUE'
curl -o /tmp/world-elevation.png 'http://localhost:8085/ogc/world?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&CRS=EPSG:3857&BBOX=-20037508,-10018754,20037508,10018754&WIDTH=1024&HEIGHT=512&LAYERS=terrain_elevation_global&STYLES=&FORMAT=image/png&TRANSPARENT=TRUE'
curl -o /tmp/world-hillshade.png 'http://localhost:8085/ogc/world?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&CRS=EPSG:3857&BBOX=-20037508,-10018754,20037508,10018754&WIDTH=1024&HEIGHT=512&LAYERS=terrain_hillshade_global&STYLES=&FORMAT=image/png&TRANSPARENT=TRUE'
```

Natural Earth publica los datos en dominio público; la atribución es opcional y la interfaz incluye “Made with Natural Earth”. OpenStreetMap se mantiene como mapa base alternativo y requiere atribución visible. Las descargas iniciales de vectores y elevación requieren Internet. Esta configuración es para desarrollo local, no para producción.

## Inspector de puntos

La herramienta **Inspeccionar** consulta elevación al pulsar el mapa y mantiene un único marcador temporal, independiente del mapa base. Reutiliza la fuente, decodificación numérica, máscara de validez y caché Terrarium del relieve; empieza por z15 sin depender del zoom visible y busca hasta tres niveles padre (como mínimo z12) cuando falten muestras. La elevación se interpola solo con píxeles válidos. Pendiente y azimut de descenso usan diferencias centrales entre vecinos y el espaciado terrestre del píxel, corregido por latitud. Si no hay vecinos válidos, se muestra la elevación sin inventar derivadas; los píxeles NoData, los errores del servicio y las coordenadas fuera de Web Mercator se distinguen. El espaciado mostrado es nominal para la tesela consultada y no garantiza la resolución nativa de sus fuentes. El resultado es exploratorio: no crea geometrías permanentes ni trabajos zonales y no sustituye el análisis Copernicus de áreas.

## Perfiles de elevación

En la ficha de una línea dibujada se puede generar y volver a abrir su perfil. El muestreo geodésico recorre cada segmento e incluye todos los vértices; limita cada perfil a 500 muestras, 64 solicitudes nuevas de teselas y cuatro consultas simultáneas. Reutiliza la caché Terrarium compartida con el relieve y el inspector. La gráfica muestra recorrido, cotas inicial y final, mínimo, máximo, media ponderada por distancia, relieve máximo, ascenso, descenso y cobertura. Los tramos sin datos quedan como interrupciones: no se interpolan ni se suman a través de huecos. Al señalar una muestra en la gráfica, un marcador temporal señala su posición en el mapa.

Estos perfiles son exploratorios y dependen de la separación de muestreo y de las teselas [Mapzen Terrain Tiles](https://registry.opendata.aws/terrain-tiles/). El tamaño nominal de píxel de una tesela no garantiza la resolución nativa de sus fuentes. Los resultados se mantienen en memoria durante la sesión, asociados al identificador y revisión geométrica de la línea; modificar o eliminar esa línea invalida solo su perfil. No se crean trabajos en el backend ni se modifican los datos de terreno preparados para análisis zonales.

## Buscador geográfico

El endpoint local `GET /api/search/places?q=Jaén` busca en los shapefiles Natural Earth 1:10m que ya existen en el volumen `qgis_world_data`: `admin_0_countries` (258 países y territorios) y `populated_places` (7.342 localidades en la copia preparada). El backend crea una sola vez por proceso un índice en memoria mediante GDAL/OGR y reutiliza los nombres normalizados en las peticiones. Considera los campos `NAME`, `NAMEASCII`, `NAMEPAR`, `NAMEALT`, `NAME_EN`, `NAME_ES` y, cuando existen, las traducciones griegas y francesas; países y localidades tienen identificadores Natural Earth estables. Los resultados incluyen tipo, país, región, coordenadas WGS84, extensión de países y fuente. La consulta admite de 2 a 80 caracteres y devuelve como máximo diez coincidencias, ordenadas por coincidencia exacta, prefijo y fragmento.

El campo del frontend también acepta coordenadas decimales `latitud, longitud` o `latitud longitud`, por ejemplo `37.7796, -3.7849`. Las coordenadas se validan y navegan localmente, no llaman a la API. El servicio no consulta proveedores externos ni crea marcadores permanentes.

Natural Earth es una cartografía generalizada: este catálogo no contiene calles, direcciones ni todas las poblaciones pequeñas, y no garantiza que exista una localidad concreta. El buscador no sustituye a un geocodificador detallado; muestra solo los países y lugares incluidos en la versión local de los datos.

## Licencias

QWC2 conserva su licencia BSD-2-Clause y atribuciones originales en [`upstream/qwc2/LICENSE`](../upstream/qwc2/LICENSE). QGIS Server conserva los avisos de licencia de su imagen oficial. Consulta [TERCEROS.md](../TERCEROS.md) para las licencias y fuentes de software y datos.

## Backend local y preparación bajo demanda

El backend FastAPI se ejecuta en `http://localhost:7200`, enlazado solo a loopback. Usa la misma imagen fijada de QGIS Server 3.44.16 para llamar a `QGIS/scripts/prepare-terrain.py`; no duplica la descarga Copernicus ni el procesamiento GDAL. Las teselas originales y los derivados siguen en el volumen Docker persistente `qgis_world_data`. Cada extensión y nombre normalizados generan un proyecto independiente en `/io/data/terrain/regions/<id>/terrain.qgs`; `world.qgs` y las regiones anteriores se conservan.

Endpoints:

- `GET /health`: estado del servicio y acceso al volumen.
- `POST /api/terrain/jobs`: acepta `{"area_name":"Jaén","bbox_wgs84":[-3.8,37.7,-3.5,37.9]}` y devuelve `202` con el identificador y las rutas de consulta.
- `GET /api/terrain/jobs/{job_id}`: estado `queued`, `running`, `completed` o `failed`.
- `GET /api/terrain/jobs/{job_id}/result`: cobertura WGS84, resolución, rango de elevación, archivos y referencias WMS (`terrain_hillshade` y `terrain_elevation`) con el parámetro `MAP` del proyecto regional.

Las peticiones comparten la validación del script: extensión WGS84 creciente, máximo 4° por lado, no más de 16 teselas y 30 millones de píxeles proyectados a 30 m. El límite de trabajo predeterminado es de 30 minutos. Solo se ejecuta un trabajo a la vez; otra región mientras haya un trabajo activo recibe `409`. Una solicitud equivalente devuelve el resultado guardado con `reused: true`; la preparación también reutiliza teselas y rásteres verificados. Si un resultado guardado tiene un proyecto anterior a la escala adaptativa, FastAPI actualiza solo el estilo del proyecto QGIS: no vuelve a descargar teselas ni a generar rásteres.

Arranque y parada del backend:

```bash
docker compose up -d --build backend
docker compose stop backend
```

## Pendientes y orientación de laderas

Desde un terreno regional ya preparado, el panel **Topografía** permite generar pendientes y orientación con `POST /api/terrain/jobs/{job_id}/derivatives`. El backend reutiliza el GeoTIFF de elevación almacenado; no descarga ni reprocesa el DEM. El trabajo utiliza la cola de un único proceso existente y respeta el timeout y el límite de 768 MiB del backend. GDAL procesa las dos salidas de forma secuencial con Horn, bloques y compresión DEFLATE.

Las pendientes se guardan como valores Float32 en porcentaje de ascenso; su leyenda QGIS mantiene clases fijas de 0–5, 5–15, 15–30, 30–60 y más de 60 %. La orientación se guarda como azimut Float32 en grados, en sentido horario desde el **norte de cuadrícula** del CRS métrico proyectado. Los bordes sin vecindad suficiente y las superficies planas conservan NoData (`-9999`) en el ráster numérico. Para mostrar las superficies planas como «sin orientación», un ráster de visualización separado usa el código `-1`; ese código no se mezcla con el producto numérico de análisis. La capa de orientación se remuestrea por vecino más cercano para mantener las ocho clases cardinales e intercardinales discretas.

Ambas salidas conservan la resolución de la elevación preparada (30 m), su proyección y NoData. Sus metadatos registran fuente Copernicus DEM GLO-30 Public, huella SHA-256 de la elevación, CRS y unidades horizontales/verticales, algoritmo, unidades del producto y referencia norte. Los rásteres se almacenan junto al terreno regional en el volumen persistente `qgis_world_data`; el producto de orientación para visualización se identifica como tal y la API conserva las rutas de los productos numéricos para futuros análisis zonales. QGIS Server expone `terrain_slope` y `terrain_aspect` dentro del proyecto regional. En el visor solo se muestra una capa temática a la vez, opcionalmente combinada con el relieve sombreado, recortada visualmente por el polígono seleccionado; ambas capas empiezan desactivadas.

La derivación de estos productos está disponible mediante el endpoint existente `POST /api/terrain/jobs/{job_id}/derivatives`; el backend reutiliza la elevación y no descarga datos. Dibujar o seleccionar un área no inicia procesamiento. Los rásteres existentes se reutilizan si coinciden la elevación, la cuadrícula, los archivos y sus checksums.

GDAL documenta el algoritmo Horn y las unidades de salida en [gdaldem](https://gdal.org/en/stable/programs/gdaldem.html). Estos valores numéricos alimentan el motor local de estadísticas zonales descrito a continuación; todavía no se generan criterios del DSS.

El estado de trabajos en curso vive en memoria y se pierde si se reinicia el backend. Los trabajos completados se reconstruyen desde sus resultados persistidos en el volumen y siguen disponibles por identificador. Es una cola de un único proceso para desarrollo local, no un servicio de procesamiento distribuido.

## Estadísticas zonales del terreno

`Backend/app/zonal_statistics.py` expone `calculate_zonal_terrain_statistics(geometry_geojson, elevation_raster, slope_raster, aspect_raster)`, independiente de FastAPI y del visor. Recibe una geometría GeoJSON `Polygon` o `MultiPolygon` en longitud/latitud WGS84 y los tres GeoTIFF numéricos de un mismo terreno preparado. Use `aspect-degrees.tif`, nunca `aspect-display.tif`. Los rásteres deben compartir CRS proyectado, resolución, alineación y dimensiones; la geometría se reproyecta antes de calcular.

El motor rasteriza la geometría real, incluidos sus huecos, e incluye un píxel solo si su centro cae dentro del polígono. Lee la ventana correspondiente en bloques de hasta 256 filas y rechaza ventanas mayores que el límite configurado de 30 millones de píxeles. La superficie del polígono se estima en EPSG:6933. La cobertura válida se calcula por separado de la selección estadística: para cada variable, el motor intersecta las huellas exactas de los píxeles válidos con la geometría en el CRS proyectado del ráster y divide esa superficie cubierta entre el área de la misma geometría transformada en ese CRS. Las máscaras se procesan por bloques de hasta 256 filas. La superficie válida que se comunica se obtiene multiplicando esa fracción por el área del polígono en EPSG:6933. Este método sustituye la intersección directa anterior en EPSG:6933. Mantener numerador y denominador en una misma representación evita pequeñas diferencias artificiales de cobertura completa causadas por volver a proyectar y densificar los bordes de cada bloque por separado; los huecos NoData siguen contabilizándose como cobertura ausente. El porcentaje de cobertura ya no es una medición directa de área equivalente: depende de la proyección del ráster. En la zona UTM local, la distorsión de área se cancela en gran medida al usar un cociente dentro del mismo CRS, aunque puede haber pequeñas diferencias frente a EPSG:6933 y estas pueden crecer en geometrías extensas o en CRS más distorsionados. El cambio no altera qué píxeles aportan estadísticas ni los cálculos estadísticos. Si la cobertura no puede verificarse, se conserva como `coverage_unverified` y no se promueve a completa para la evaluación DSS. La fracción de muestras válidas dentro de los píxeles rasterizados se incluye por separado.

En las comparaciones de criterios, las etiquetas de esquema zonal 1.2–1.4 se consideran una misma familia de estadísticas por centro de píxel: esas versiones mantienen la selección de muestras y los cálculos numéricos, y difieren en la medición o clasificación de cobertura. Esto evita que solo el número de esquema invalide alternativas con la misma fuente, resolución y receta de preparación y derivados. La cobertura sigue determinando la elegibilidad de cada celda; un valor `coverage_unverified` permanece consultable, pero no se admite para evaluación DSS. Cambios reales de fuente, resolución o receta sí requieren revisión.

Elevación devuelve mínimo, máximo, media, desviación estándar poblacional y `maximum_relief_m` (máximo menos mínimo). Pendiente devuelve los mismos estadísticos y distribución por clase. Los porcentajes de pendiente y orientación usan como denominador los píxeles válidos de esa variable; NoData e inválidos quedan excluidos. Las clases de pendiente reutilizan `terrain_derivative_config.py`.

La orientación sigue el norte de cuadrícula y no calcula media angular. GDAL deja las celdas planas como NoData en el ráster numérico; el motor las reconoce como planas únicamente cuando pendiente válida es ≤0,000001 % y orientación es NoData. Otros píxeles NoData no se confunden con superficie plana. Si falta cobertura válida, el estado de esa variable es `no_data` y sus estadísticas son nulas. El resultado JSON incluye área aproximada, píxeles incluidos y válidos, cobertura, CRS, resolución, unidades, fuente disponible y advertencias; no modifica ningún GeoTIFF.

Para ejecutar el análisis, copie un archivo que contenga la geometría GeoJSON al contenedor y use las rutas numéricas del campo `storage` del resultado del trabajo ya preparado:

```bash
docker compose cp /tmp/area.geojson backend:/tmp/area.geojson
docker compose exec backend /opt/backend-venv/bin/python -m app.zonal_statistics \
  --geometry-file /tmp/area.geojson \
  --elevation /io/data/terrain/derived/ID_DEL_TERRENO/ID_DEL_PRODUCTO/elevation.tif \
  --slope /io/data/terrain/derived/ID_DEL_TERRENO/ID_DEL_PRODUCTO/slope-percent.tif \
  --aspect /io/data/terrain/derived/ID_DEL_TERRENO/ID_DEL_PRODUCTO/aspect-degrees.tif
```

El JSON se escribe en stdout y puede guardarse redirigiendo la salida. Este motor es una primera utilidad local de análisis: no crea endpoints, no prepara datos automáticamente y no sustituye la validación de criterios posteriores.

## API de análisis automático de áreas

El backend expone `POST /api/analysis/jobs`, `GET /api/analysis/jobs/{id}` y `GET /api/analysis/jobs/{id}/result`. El POST recibe el nombre del área y una geometría GeoJSON `Polygon` o `MultiPolygon` en WGS84; no acepta rutas de archivos ni identificadores de terrenos. Antes de encolar, valida la geometría y aplica los límites actuales de extensión, teselas Copernicus y píxeles. El trabajo comprueba primero regiones compatibles ya preparadas; si faltan elevaciones las prepara con el proceso existente y genera derivados numéricos cuando sea necesario. Finalmente calcula las estadísticas sobre la geometría original, no sobre su rectángulo delimitador.

Los trabajos comparten el ejecutor único del backend con las tareas existentes de preparación y derivados. Los estados son `queued`, `checking_data`, `preparing_elevation`, `generating_derivatives`, `calculating_statistics`, `completed` y `failed`; el campo `stage` contiene una etiqueta legible y no se inventa un porcentaje de progreso. Un resultado sin píxeles válidos se completa con estados `no_data` y valores estadísticos nulos. Los errores técnicos usan mensajes públicos genéricos y no exponen rutas ni trazas.

La API responde `422` para solicitudes geométricas inválidas o límites excedidos y para consultar el resultado de un trabajo fallido, `409` si el trabajador está ocupado y `404` para identificadores inexistentes o resultados cuyos datos ya no están disponibles.

Ejemplo de solicitud:

```http
POST /api/analysis/jobs
Content-Type: application/json

{
  "area_name": "Jaén auto derivatives",
  "geometry": {
    "type": "Polygon",
    "coordinates": [[
      [-4.235, 37.762], [-4.19, 37.762], [-4.19, 37.799],
      [-4.235, 37.799], [-4.235, 37.762]
    ]]
  }
}
```

Respuesta inicial (`202 Accepted`):

```json
{
  "analysis_id": "725bfdc2d4d33eca",
  "status": "queued",
  "stage": "Pendiente",
  "area_name": "Jaén auto derivatives",
  "status_url": "/api/analysis/jobs/725bfdc2d4d33eca",
  "result_url": null
}
```

Consulta `status_url` hasta `completed` y después solicita `result_url` (`200 OK`):

Fragmento abreviado de una respuesta real:

```json
{
  "analysis_id": "725bfdc2d4d33eca",
  "status": "completed",
  "data_status": "available",
  "area_name": "Jaén auto derivatives",
  "geometry": {
    "type": "Polygon",
    "coordinates": [[[-4.235, 37.762], [-4.19, 37.762], [-4.19, 37.799], [-4.235, 37.799], [-4.235, 37.762]]]
  },
  "source": "Copernicus DEM GLO-30 Public",
  "resolution_m": 30,
  "terrain_reused": true,
  "derivatives_reused": false,
  "result": {
    "schema_version": "1.0",
    "elevation": {
      "status": "available", "unit": "m",
      "statistics": { "minimum": 266.354492, "mean": 342.04315 },
      "warnings": []
    },
    "slope": {
      "status": "available", "unit": "%",
      "statistics": { "minimum": 0.024456, "mean": 12.558063 },
      "distribution": { "denominator_pixel_count": 18079 }, "warnings": []
    },
    "aspect": {
      "status": "available", "unit": "degrees", "statistics": null,
      "distribution": { "denominator_pixel_count": 18079 }, "warnings": []
    }
  }
}
```

El resultado incluye la geometría original, versión del esquema, cobertura, unidades, distribuciones, advertencias y estadísticas completas. Una solicitud equivalente completada se reutiliza cuando coinciden la versión analítica, los productos numéricos y sus huellas de archivo; dos geometrías distintas mantienen identidades y resultados separados aunque compartan el mismo bbox. Los trabajos completados se guardan atómicamente bajo `/io/data/terrain/analyses` en el volumen persistente; las rutas internas de los rásteres se conservan solo en ese archivo y no se devuelven por la API.

### Persistencia de análisis vinculados a geometrías

La revisión Alembic `0002_geometry_analyses` añade `gis.geometry_analyses`, destinada a resultados de trabajo del GIS. No es una publicación histórica del DSS: esas futuras publicaciones deberán conservar sus propias instantáneas incluso si se elimina la geometría de trabajo. Cada fila tiene UUID propio y referencia una geometría y su `geometry_revision` de PostGIS. Se conservan `Polygon` y `MultiPolygon` completos, incluidos huecos y componentes, en `geometry_snapshot` JSONB. `geometry_fingerprint` es SHA-256 del EWKB exacto de PostGIS (incluye SRID); la API verifica además que el EWKB del trabajo completado coincide byte a byte antes de guardar.

El análisis persistente soporta por ahora solo `terrain_zonal` y conserva sin recalcular el objeto completo `ZonalTerrainStatistics`, incluidos estados `available`, `partial_data` y `no_valid_data`, valores `null`, distribuciones y advertencias. El `analysis_id` hexadecimal de 16 caracteres se conserva como referencia de trabajo, no como identidad persistente. El resultado guarda versiones de configuración/algoritmo, fuente, resolución, CRS, fecha de cálculo y procedencia verificable. GeoTIFF, proyectos QGIS y manifiestos siguen en `qgis_world_data`; no se migran a PostgreSQL ni se archivan con este registro.

`result_fingerprint` usa JSON canónico UTF-8 (claves ordenadas, separadores compactos y sin NaN) sobre: `geometry_id`, `geometry_revision`, `geometry_fingerprint`, `analysis_type`, versiones de esquema y algoritmo, fuente, resolución, CRS horizontal, `data_status`, `result_payload` completo y `provenance`. La procedencia incluye SHA-256 disponibles para elevación, pendiente y orientación, además del identificador de preparación y configuración. Los campos de disponibilidad `file_fingerprint` (tamaño/mtime y ruta privada omitida) se guardan para comprobar el modelo, pero se excluyen de esta huella; también quedan fuera `analysis_job_id`, nombre, `calculated_at` y cualquier indicador volátil como `reused`. Así una repetición del mismo contenido no duplica filas, mientras un cambio real en estadística, versión o hash de origen genera otro UUID aunque el trabajo conserve su identificador. La restricción única en PostgreSQL aplica la misma identidad.

Las respuestas de resultado incluyen `execution_fingerprint`, un SHA-256 del contenido analítico completado, geometría y revisión persistentes, configuración, procedencia del DEM y fingerprints acotados de los archivos (tamaño/mtime, nunca rutas). No usa como identidad el `analysis_id` hexadecimal corto ni incluye el timestamp de presentación. El cliente envía esta huella al confirmar; el servidor vuelve a calcularla desde el snapshot actual del trabajo antes de cualquier escritura y devuelve `409` si el resultado cambió desde que el cliente lo leyó. La huella de ejecución se conserva en procedencia y se excluye de `result_fingerprint`, por lo que una fila de contenido idéntico mantiene el UUID y la fecha originales. La reconciliación de escrituras compara el mismo fingerprint y normaliza timestamps ISO equivalentes a instantes.

La API ofrece estas operaciones:

| Método y ruta | Función y respuesta |
| --- | --- |
| `POST /api/projects/{project_id}/geometries/{geometry_id}/analysis/jobs` | Inicia o reutiliza el análisis usando la geometría WGS84 canónica de PostGIS. Body: `{"geometry_revision":1}`. Responde `202` en curso, `200` si ya está completo; `404` si no pertenece al proyecto, `412` para revisión obsoleta, `409` si el procesador está ocupado y `422` para tipos no poligonales o entradas fuera del contrato. La transacción termina antes de encolar el trabajo. |
| `POST /api/projects/{project_id}/geometries/{geometry_id}/analyses` | Confirma explícitamente un análisis completado. Body: `{"analysis_id":"…16 hex…","geometry_revision":1,"execution_fingerprint":"…64 hex…"}`. `201` al insertar y `200` si la misma huella ya existe. Devuelve el registro persistente con UUID, instantánea, estadísticas y procedencia. |
| `GET /api/projects/{project_id}/geometries/{geometry_id}/analyses?limit=20&offset=0&current_only=false` | Lista resúmenes paginados (máximo 100); `current_only=true` limita a la revisión actual. El orden es `calculated_at`, `created_at` y UUID descendentes. El primer resultado de cada tipo y revisión es el último calculado/guardado según ese orden; no se infiere vigencia por ser el registro más reciente de otra revisión. |
| `GET /api/projects/{project_id}/geometries/{geometry_id}/analyses/{analysis_uuid}` | Recupera estadísticas persistentes desde PostgreSQL aunque falten los archivos ráster. Indica si la fila coincide con la revisión actual; una edición deja resultados anteriores disponibles como históricos. Un renombrado no incrementa la revisión ni los invalida. |
| `GET /api/projects/{project_id}/geometries/{geometry_id}/analyses/{analysis_uuid}/model-availability` | Comprueba bajo demanda la compatibilidad de configuración y disponibilidad actual de fuentes/modelo 3D. Devuelve estados explícitos; no descarga archivos ni modifica el resultado persistido. |
| `GET /api/projects/{project_id}/geometries/{geometry_id}/analyses/{analysis_uuid}/terrain-model` | Extrae una cuadrícula del trabajo cuya instantánea coincide con el resultado persistente; comparte la reserva de procesamiento y vuelve a validar las fuentes al terminar. Admite `max_dimension` e `include_derivatives`. |

La confirmación rechaza trabajos en curso/fallidos, datos ya no vigentes, trabajo vinculado a otra geometría persistente, geometría distinta, revisión obsoleta e inconsistencias de procedencia. El rol `cretevalleygis_app` tiene `SELECT`/`INSERT` sobre resultados confirmados, sin `UPDATE` ni `DELETE`; no hay rutas PATCH/DELETE. El FK usa `ON DELETE CASCADE` solo para borrar análisis de trabajo junto con su geometría. Las publicaciones históricas del DSS se guardarán fuera de este ciclo de vida.

La lectura de estadísticas no depende de los rásteres. La disponibilidad 3D sí: se compara el trabajo, algoritmo, geometría, resultado y huellas almacenadas. Si la fuente falta o no coincide, el resultado numérico se mantiene y el modelo se informa como no disponible/incompatible. La huella de tamaño/mtime no es un hash criptográfico; al confirmar el análisis, el backend recalcula SHA-256 de elevación, pendiente y orientación y comprueba los derivados contra el manifiesto. Las consultas de detalle y disponibilidad no vuelven a leer ni hashear rásteres. Esta persistencia no garantiza conservación histórica completa ni que la fuente externa sea la versión más reciente.

### Catálogo backend y matrices de comparación objetivas (03B.5B.1)

El endpoint `GET /api/objective-criteria` publica el catálogo versionado `objective-criteria-1.0.0`, con 21 identificadores en este hito agrupados en geometría (2), elevación (5), pendientes (8) y orientación (6). Cada definición incluye nombre, descripción, unidad, dependencias, método y versión `1.0.0`; el catálogo puede crecer sin que el consumidor imponga un máximo fijo. No incluye preferencias, maximización/minimización, pesos ni rankings.

Los criterios geométricos se calculan sobre el GeoJSON WGS84 canónico de PostGIS, con las mismas funciones esféricas de OpenLayers 10.11: radio medio WGS84 `6.371.008,8 m`, fórmula de anillos Chamberlain–Duquette para área y distancia de gran círculo Haversine para cada segmento. El área de cada polígono es `abs(anillo exterior) − sum(abs(huecos))`; los multipolígonos suman componentes. El perímetro suma todos los anillos, incluidos los interiores. Superficie se almacena en hectáreas sin redondear; perímetro en metros. No se usa `geography` elipsoidal. La prueba compartida frontend/backend acepta `1e-11` de error relativo para incluir el redondeo numérico de la transformación del mapa entre EPSG:3857 y WGS84. La definición heredada no normaliza el antimeridiano y no está destinada a polígonos globales, polares o que abarquen gran parte del mundo.

Los 19 criterios analíticos leen exclusivamente `result_payload` de `gis.geometry_analyses`; no abren ni generan rásteres. Estadísticos minimum/maximum/mean/standard deviation y maximum relief usan los valores JSON almacenados. Las clases porcentuales se vuelven a calcular desde sus recuentos enteros y `denominator_pixel_count`: por ejemplo pendiente `≤15 % = 100 × (slope-0-5 + slope-5-15) / denominator`. No se suman porcentajes redondeados. Cero es un número válido; `null`, una categoría requerida ausente, `no_data` o denominador cero producen valor nulo y `insufficient_data`. La cobertura parcial conserva el valor disponible y advertencias/porcentaje de cobertura en su procedencia.

| Método y ruta | Contrato |
| --- | --- |
| `GET /api/objective-criteria` | Catálogo, categorías y versión, independiente de PostgreSQL. |
| `POST /api/projects/{project_id}/objective-comparison/preview` | Matriz calculada por servidor con aislamiento repeatable-read/read-only; no escribe. |
| `GET /api/projects/{project_id}/objective-comparison` | Recupera el snapshot exacto sin recalcular y añade aparte `validity` por geometría, análisis, definición y celda. |
| `PUT /api/projects/{project_id}/objective-comparison` | Recalcula y guarda expresamente. Crear requiere `If-None-Match: *`; actualizar requiere el ETag fuerte recibido en `If-Match`. Versiones obsoletas responden `412`, precondición ausente `428`. |
| `POST /api/projects/{project_id}/objective-comparison/publications` | Crea una publicación inmutable desde el borrador actual mediante `If-Match`. |
| `GET /api/projects/{project_id}/objective-comparison/publications` | Lista snapshots por proyecto de origen con paginación acotada. |
| `GET /api/objective-comparison-publications/{publication_id}` | Recupera una publicación por UUID aunque el proyecto de origen ya no exista. |

Preview y PUT aceptan `alternatives` y `criteria` ordenados, sin un máximo funcional de alternativas ni un máximo fijo de criterios independiente del catálogo. El servidor rechaza IDs duplicados/desconocidos, versiones geométricas obsoletas, geometrías que no sean polígonos persistentes del proyecto, análisis de otra geometría/revisión y configuraciones analíticas incompatibles. Sin UUID de análisis, selecciona de forma determinista el análisis actual compatible más reciente; si solo existen análisis actuales incompatibles, devuelve celdas `incompatible`; si no hay análisis actual, quedan `pending`. Nunca selecciona resultados de revisiones históricas. Para mantener acotados el procesamiento y el transporte aplica 20.000 celdas por matriz, 512 KiB por geometría, 2 MiB para snapshots geométricos, 8 MiB por solicitud y 6 MiB por respuesta.

Cada celda conserva criterio/versión, valor sin redondear o `null`, unidad, estado (`available`, `insufficient_data`, `pending`, `incompatible` o `invalidated`), geometría/revisión/hash y, en criterios topográficos, UUID y fingerprint del análisis, configuración, fuente, resolución, CRS, cobertura, recuentos, denominador y advertencias. Criterios geométricos identifican su método y no inventan análisis. `gis.objective_comparisons` guarda un borrador mutable JSONB por proyecto, con orden, snapshots geométricos pequeños y matriz. No duplica archivos ni resultados zonales. La concurrencia es optimista por versión/ETag; la escritura bloquea proyecto y geometrías seleccionadas en orden determinista y confirma antes de responder. Rename conserva revisión y vigencia. Editar una geometría o borrar un área no altera silenciosamente el snapshot guardado: GET mantiene los valores originales e informa esa área/celdas como `revision_changed`, `missing` o `invalidated`; se requiere una nueva PUT para recalcular. Un proyecto vacío elimina el borrador por cascada; las geometrías no tienen FK desde el borrador para que puedan eliminarse.

La interfaz `ObjectiveAreaComparison` consulta y guarda este borrador en modo persistente; el modo temporal continúa siendo orientativo y local.

#### Integración del frontend

Al abrir un proyecto, el frontend espera a recuperar las geometrías y sus revisiones PostGIS, y luego consulta análisis de superficies persistidas con hasta tres lecturas concurrentes. La hidratación es de solo lectura, paginada y no inicia cálculos; un error en un área no bloquea las demás. Cada resultado se adapta explícitamente al modelo de la ficha y conserva estadísticas, `null`, cobertura, advertencias, fecha y procedencia. Los IDs locales y revisiones OpenLayers se mantienen separados de los UUID/revisiones PostGIS.

Las superficies guardadas sin cambios geométricos se analizan con la revisión canónica de PostGIS y el resultado completado se confirma automáticamente. Un cambio de nombre no altera esa elegibilidad. Una geometría nueva o con coordenadas pendientes puede seguir analizándose de forma temporal, pero no se asocia a una revisión guardada. Si falla el guardado, el cálculo permanece visible y se puede reintentar sin recalcular; una respuesta incierta se comprueba contra el historial y la instantánea completa antes de darla por guardada. Si se cambia de proyecto mientras el servidor calcula, el trabajo puede continuar sin asociarse: al volver al proyecto, vuelve a solicitarse el mismo análisis persistente para recuperar el trabajo reutilizable y confirmarlo.

La ficha muestra estados de guardado/recuperación y un **Historial** paginado bajo demanda. El detalle histórico es de solo consulta: no reemplaza el análisis actual ni alimenta la comparación vigente. Las estadísticas compatibles recuperadas se reutilizan en la comparación; resultados de versiones analíticas anteriores siguen consultables, pero se excluyen de criterios topográficos actuales.

El modelo 3D persistente se solicita por UUID del registro, proyecto y geometría, no solo por `analysis_id`. El backend valida de nuevo la misma instantánea y reserva exclusiva de procesamiento que usa para extraer la malla. La caché del frontend separa identidades persistentes de trabajos temporales. El visor histórico 3D queda aplazado; solo se abre desde el análisis actual de la geometría. No se archivan los GeoTIFF, por lo que los resultados numéricos históricos pueden seguir disponibles aunque su modelo 3D ya no pueda reconstruirse.

#### DEMO.01 — Fidelidad geométrica y estado del análisis

PostGIS conserva coordenadas como doubles binarios. `ST_AsGeoJSON(geometry, 17, 0)` limita decimales después del separador; para la latitud `-0.0021897741175394003` de Área 5, generaba `-0.0021897741175394` y la reconstrucción EWKB difería. El inicio del análisis topográfico persistente decodifica el EWKB almacenado directamente, preservando orden de anillos/componentes y coordenadas exactas; el resto de la API mantiene su representación anterior para no invalidar fingerprints solares. El guardado sigue comparando EWKB byte a byte, además de revisión, vínculo del trabajo, fingerprint y procedencia.

El recálculo individual ahora propaga `force` hasta el envío para no detenerse en el resultado reutilizable del frontend. La reutilización del backend sigue permitida cuando el identificador y las fuentes coinciden; una geometría reconstruida exactamente produce la identidad correcta del trabajo. Los resultados persistentes se asocian por proyecto, geometría y revisión confirmados por servidor; los temporales mantienen la comparación exacta de coordenadas. El validador de recuperación admite `partial_data` por variable, además de `available` y `no_data`, para que la cobertura parcial guardada sea visible sin cambiar estadísticas. Un resultado marcado con discrepancia geométrica deja de presentarse como vigente para revisión o modelo 3D. La etiqueta de resultado parcial y reutilizado muestra un separador visible.

En `04C.4B Validación solar 20261205`, la superficie que coincide exactamente con los valores comunicados es Área 5 (UUID `608387db-4ffe-4b9b-abba-8566db9a589f`, revisión 1): elevación media `76.018459 m`, pendiente media `3.631756 %` y relieve `60.499992 m`. PostGIS conserva la latitud `-0.0021897741175394003`; el GeoJSON general la devuelve como `-0.0021897741175394`. La reconstrucción EWKB desde esa cadena no coincide bit a bit. No era un análisis obsoleto ni una edición local: era pérdida de precisión durante la serialización. El análisis persistido anterior y sus cuatro snapshots solares se conservaron. ERA5 está completo. SARAH3 conserva cobertura parcial del 49,545 % porque aproximadamente la otra mitad del polígono queda fuera de la extensión raster; la cobertura válida dentro de esa extensión es 100 % y no hay área NoData dentro. Esto es un límite real de cobertura del producto, no un fallo de persistencia ni una razón para rellenar valores.

La misma serialización había provocado un falso **Resultado incierto** al guardar cambios geométricos: el `PATCH` respondía `200`, pero la UI exigía igualdad numérica literal entre el GeoJSON local y la respuesta PostGIS; la reconciliación por `GET` repetía esa comparación y mostraba un conflicto pese a que la geometría ya estaba guardada. La API y la reconciliación ahora comparan la estructura tras aplicar exactamente la precisión decimal `ST_AsGeoJSON(..., 17, 0)`. No aplican una tolerancia espacial. Las comparaciones exactas de identidad, revisión y EWKB usadas por los análisis topográficos permanecen intactas; una variación real de coordenadas no queda confirmada como si fuera el mismo guardado.

La validación sintética creó y guardó Área 6 (`54d35cfb-bbf3-49f4-9b70-83e60ca903b3`) en ese proyecto, ejecutó y recuperó tras recargar el análisis topográfico y los cuatro productos PVGIS, y abrió su modelo 3D. Las cuatro celdas solares quedaron disponibles para la geometría de prueba. Se editó la superficie y se guardó una revisión nueva: la revisión anterior y sus resultados permanecieron en el historial, mientras la interfaz invalidó su vigencia; la revisión actual se volvió a analizar y el modelo 3D volvió a estar disponible. La elevación informa cobertura parcial del análisis zonal, mientras la rejilla 3D de representación cubre sus 81 de 81 nodos. Repetir «Analizar superficie» reutilizó de forma segura las cinco tareas ya confirmadas.

En el asistente GIS–DSS se recuperó la matriz previa de 3 alternativas por 3 criterios: 6/9 celdas utilizables, 2 sin análisis y 1 incompatible; la generación permaneció bloqueada correctamente. Para comprobar también el recorrido solar elegible se previsualizaron, sin publicar, Área 5 y Área 6 con Superficie, Perímetro y ERA5 horizontal: las 6/6 celdas tenían valores disponibles, ambas celdas solares estaban completas y la generación quedó habilitada. No se generó ni creó un Issue. Se restauró el borrador original y se confirmó otra vez su bloqueo por incompatibilidad.

Los artefactos topográficos permanecen en el volumen cartográfico; ningún historial o publicación se elimina para reparar una representación incompatible.

### Cuadrícula de elevación para el futuro visor 3D aislado

`GET /api/analysis/jobs/{analysis_id}/terrain-model` expone una cuadrícula numérica acotada para una alternativa cuyo análisis zonal ya terminó y conserva referencias vigentes. Reutiliza exclusivamente el GeoTIFF Copernicus DEM GLO-30 numérico enlazado al análisis: no consulta WMS, no usa las teselas Terrarium, no inicia trabajos ni descarga datos. El ráster sigue siendo un DSM; la respuesta incluye su procedencia, CRS horizontal, unidades y referencia vertical disponible (EGM2008 en los terrenos preparados actuales). Los valores de esta cuadrícula son para representación y no reemplazan las estadísticas zonales.

El parámetro opcional `max_dimension` admite enteros de 16 a 256 y usa 128 por defecto. Cuando la ventana proyectada cabe en ese límite, se leen valores de píxel nativos. En ventanas mayores, GDAL genera una rejilla de hasta `256 × 256` con remuestreo bilineal y un límite de 32 MiB para su área de trabajo; las separaciones de salida nunca se reducen por debajo del tamaño de celda fuente. El remuestreo no modifica el GeoTIFF. La geometría determina la extensión rectangular y se añade un margen de contexto de 90 m a 300 m; si el ráster no lo cubre, se conserva la extensión completa de la geometría, se limita el contexto y se informa en `context` y `warnings`.

La geometría de entrada es GeoJSON `Polygon` o `MultiPolygon` WGS84. El backend transforma una copia al CRS proyectado métrico del ráster y devuelve `geometry_local_m` conservando componentes y huecos. El origen local `(east=0, north=0)` es la esquina suroeste de `extent_projected_m`; X apunta al este e Y al norte. `grid.values_m` usa filas norte-sur y columnas oeste-este. `first_sample_local_m` identifica el centro de la primera celda y `sample_spacing_m` permite derivar las demás posiciones. La cuadrícula es rectangular: puede incluir elevación de contexto bajo los huecos del polígono y todavía no genera paredes ni recorta la malla a sus límites.

Los valores NoData, enmascarados y no finitos se devuelven como `null`; cero y elevaciones negativas permanecen válidos. `coverage.availability` distingue `available`, `partial`, `no_data` e `insufficient_data`. Conteos y rango solo consideran muestras válidas. El futuro visor deberá omitir triángulos que atraviesen `null`. La cobertura describe esta cuadrícula visual, no la cobertura zonal del análisis. La respuesta tiene `schema_version: "1.0"`, filas y columnas, método de muestreo, geometría local, cobertura, rango visual y advertencias. El máximo es 65.536 muestras y se limita la geometría de salida a 50.000 vértices.

Ejemplo abreviado (JSONC; se omiten partes de las coordenadas y la matriz):

```http
GET /api/analysis/jobs/725bfdc2d4d33eca/terrain-model?max_dimension=128
```

```jsonc
{
  "schema_version": "1.0",
  "analysis_id": "725bfdc2d4d33eca",
  "source": "Copernicus DEM GLO-30 Public",
  "model_type": "DSM",
  "horizontal_crs": "EPSG:32630",
  "vertical_reference": "EGM2008",
  "units": {"horizontal": "m", "vertical": "m"},
  "local_origin": {"projected_m": {"east": 400000, "north": 4179000}, "local_m": {"east": 0, "north": 0}},
  "geometry_local_m": {"type": "Polygon", "coordinates": [[/* vertices in local metres */]]},
  "grid": {"columns": 128, "rows": 96, "row_order": "north_to_south", "column_order": "west_to_east", "sampling_method": "bilinear_at_cell_centres", "values_m": [[/* metres or null */], /* remaining rows */]},
  "coverage": {"availability": "partial", "valid_samples": 11820, "missing_samples": 468, "valid_sample_fraction": 0.961914},
  "sampled_elevation_range_m": {"minimum": 21.2, "maximum": 1012.4}
}
```

#### Derivados numéricos alineados (contrato 1.1)

La solicitud conserva el contrato 1.0 por defecto, incluido el endpoint que consume el visor actual. Para obtener también las capas numéricas del mismo análisis, solicita explícitamente:

```http
GET /api/analysis/jobs/725bfdc2d4d33eca/terrain-model?max_dimension=128&include_derivatives=true
```

La respuesta usa `schema_version: "1.1"`, mantiene sin cambios los campos 1.0 de elevación y añade `derivatives`. Se leen exclusivamente `raster_paths["slope"]` y `raster_paths["aspect"]` del análisis completado: son los GeoTIFF numéricos Copernicus generados con Horn. Se validan la huella de elevación de origen, algoritmo, unidades, CRS equivalente, transformación afín, dimensiones, tamaño de píxel y alineación norte-arriba. `derivative_version` identifica la etiqueta guardada en los dos GeoTIFF y `analysis_manifest_version` la del manifiesto del análisis; pueden diferir si solo cambió la revisión de estilo. La fuente, suma SHA de elevación, Horn, unidades y rejilla deben seguir siendo compatibles. Un archivo ausente, incompatible o cambiado durante la lectura produce un error controlado; no se usa el ráster de visualización de orientación ni se calcula un sustituto.

`derivatives.target_grid` referencia `grid`: ambas matrices temáticas tienen exactamente las mismas filas, columnas, centros, extensión, CRS local, orden oeste-este/norte-sur y separación que `grid.values_m`. Si la cuadrícula de elevación es nativa, las capas leen las mismas celdas originales. Si se reduce, la elevación conserva su bilineal actual y pendiente/orientación usan vecino más próximo en esos mismos centros de salida. Esta selección conserva valores fuente, evita promediar ángulos como 359° y 1°, y **no** calcula promedios por celda ni conserva necesariamente las proporciones de categorías del análisis zonal. La resolución fuente de 30 m, el algoritmo Horn y la procedencia quedan en los metadatos de `derivatives`.

`derivatives.slope.values_percent` expresa pendientes como porcentaje sin limitar valores superiores a 100 %. Cero es una pendiente válida; valores negativos, NoData, máscaras GDAL y muestras no finitas quedan ausentes. `derivatives.aspect.values_degrees` conserva los ángulos válidos de 0° a 360° respecto al norte de cuadrícula: 0° y 360° son direcciones norte válidas. Una matriz booleana `flat_mask` separa terreno plano de dirección y de ausencia de datos. Se marca plano solo si aspect no tiene muestra válida y la pendiente correspondiente, válida, es ≤ `FLAT_SLOPE_THRESHOLD_PERCENT` (el umbral ya usado por las estadísticas zonales); un aspect NoData en otra situación sigue siendo `null`.

Cada variable informa `total_samples`, `valid_samples`, `missing_samples`, `invalid_domain_samples`, `valid_sample_fraction` y su solapamiento con elevación. Aspect además separa `directional_samples` y `flat_samples`. Estas fracciones describen la cuadrícula rectangular de visualización, no la cobertura zonal de la alternativa; `valid_with_elevation_samples` identifica lo que puede pintarse sobre caras con elevación. Una variable completamente ausente devuelve cobertura `no_data`, no una lectura fallida. Los valores de la cuadrícula no se añaden a estadísticas ni criterios objetivos.

La extracción mantiene el límite existente de 128 muestras por dimensión por defecto y 256 como máximo, lee ventanas GDAL acotadas y comparte la reserva/exclusión mutua del endpoint. Antes y después verifica las huellas de elevación, pendiente y orientación. Cambiar `include_derivatives` no inicia trabajos ni vuelve a procesar los rásteres; el resultado ampliado aumenta el tamaño JSON por incluir dos matrices (y `flat_mask`). Los límites de request, área y reserva siguen siendo los del endpoint 1.0.

El análisis debe estar completado y vigente. El endpoint no acepta rutas de archivo. Devuelve `404` si el análisis o sus datos no existen, `409` si sigue en curso o hay otro procesamiento/extracción activa, `422` para límites inválidos o un análisis fallido y `409` ante un ráster incompatible. Solo se admite una extracción simultánea; durante la lectura reserva el indicador de trabajo existente para evitar competir con una regeneración interna de terreno.

## Análisis desde la interfaz GIS

Selecciona un área en la pestaña **Áreas** y pulsa **Analizar área** en su ficha. Se admiten geometrías `Polygon` y `MultiPolygon`; la segunda se conserva como una sola área con una identidad y un análisis zonal conjunto. La interfaz consulta el estado del trabajo mediante el proxy `/api`, muestra la fase del backend y presenta las estadísticas en esa misma ficha. Elevación media, pendiente media, desnivel y superficie con pendiente de hasta el 5 % aparecen primero; el resto de estadísticas, las distribuciones y la información de fuente y cobertura quedan agrupadas en secciones plegables. Cada resultado queda asociado a la revisión geométrica de su área durante la sesión: editar cualquier componente invalida solo ese resultado, mientras que renombrar conserva las estadísticas. No se inicia procesamiento al dibujar o seleccionar y el análisis no cambia la vista del mapa.

Con dos o más áreas, incluidas áreas compuestas, **Comparar áreas** abre una matriz para elegir áreas y criterios geométricos, de elevación, pendiente y orientación. Cada `MultiPolygon` ocupa una sola columna. Las medidas geométricas suman los componentes y excluyen los huecos; los criterios topográficos reutilizan el análisis zonal conjunto y no lanzan trabajos automáticamente. Los porcentajes de clases se calculan con sus recuentos y el denominador de píxeles válidos. La matriz muestra cobertura y estado por valor; los datos pendientes o insuficientes permanecen nulos y nunca se presentan como cero. La selección de áreas y criterios se conserva durante la sesión.

La acción **Calcular criterios** inicia explícitamente los análisis que falten para las áreas y criterios seleccionados. Las medidas geométricas no envían solicitudes al backend; una ejecución topográfica devuelve todas las variables y se reutiliza para los criterios que dependan de ellas. Los trabajos se coordinan de uno en uno y el estado persiste en la interfaz aunque se cierre la matriz. **Detener siguientes** permite que el trabajo actual termine y evita iniciar los restantes; se puede continuar después. Los resultados quedan asociados a la revisión de cada geometría, y los trabajos con seguimiento incierto bloquean de forma segura el inicio de otras áreas.

### Comparación persistente de criterios objetivos

La matriz ofrece dos modos claramente separados. **Temporal** conserva el catálogo y los cálculos locales de sesión; sus resultados son orientativos y no se guardan en PostgreSQL. **Persistente** usa el catálogo backend `objective-criteria-1.0.0` y requiere un proyecto y áreas `Polygon`/`MultiPolygon` con UUID y revisiones confirmadas. Las geometrías nuevas o editadas se guardan primero o se comparan en modo temporal. Renombrar un área no cambia sus valores geométricos; hasta confirmar el nombre, la matriz persistente conserva el nombre que tiene el servidor.

La selección mantiene un orden explícito: el orden de alternativas define columnas y el de criterios define filas. Se puede recuperar el orden de un borrador guardado, mover elementos y excluir explícitamente filas históricas de áreas eliminadas. No hay un máximo funcional de alternativas ni un límite fijo de criterios; el límite técnico compartido es de 20.000 celdas. También se conservan límites de 512 KiB por geometría, 2 MiB de snapshots geométricos, 8 MiB por solicitud y 6 MiB por respuesta. La interfaz no simplifica geometrías ni ignora criterios antiguos.

El catálogo se consulta en `GET /api/objective-criteria`; la previsualización usa `POST /api/projects/{project_id}/objective-comparison/preview`, y el borrador se recupera o guarda en `GET`/`PUT /api/projects/{project_id}/objective-comparison`. Previsualizar es una lectura y no reemplaza un borrador guardado. Guardar requiere una acción explícita: la primera escritura usa `If-None-Match: *`, las siguientes el ETag fuerte y opaco recibido por el servidor. La previsualización entrega una huella de contenido; el backend vuelve a calcular dentro de la transacción y devuelve `409 preview_changed` sin escribir si los valores, las referencias o el orden ya no coinciden. Los conflictos `412` ofrecen cargar la versión remota o conservar la selección local y preparar una nueva actualización; las respuestas de escritura inciertas se consultan antes de reintentar.

Para criterios topográficos se selecciona una referencia por UUID de análisis persistente compatible con la revisión, o se indica expresamente **No usar análisis**. La interfaz no trata el ID hexadecimal de un trabajo como UUID persistente y no adopta automáticamente una ejecución nueva al recuperar un borrador. Si solo se eligen criterios geométricos, no se requiere procesamiento topográfico. Los análisis calculados pero aún no confirmados en PostgreSQL no se consideran referencias persistentes.

El borrador recuperado conserva sus instantáneas y valores originales y consulta por separado la vigencia. Las celdas geométricas, analíticas o de criterio se marcan actuales, pendientes, obsoletas o incompatibles según su revisión, referencia y versión; si se edita o elimina un área, sus valores quedan visibles como históricos y no como actuales. `0` es un valor válido y `null` representa ausencia de información. La procedencia de cada celda incluye cuando existe fuente, resolución, CRS, unidad, método, versión del criterio, UUID analítico, revisión geométrica, cobertura y advertencias. La matriz no asigna preferencias, ponderaciones ni rankings.

Los cambios de selección y criterio se protegen al cambiar de proyecto. **Guardar** persiste geometrías antes de intentar guardar la comparación, pero esas dos operaciones no son atómicas; un fallo parcial se comunica y los cambios restantes se conservan. Cerrar el diálogo no descarta el borrador local del proyecto abierto.

### Publicaciones inmutables de comparaciones (03B.5C)

`POST /api/projects/{project_id}/objective-comparison/publications` crea una publicación únicamente desde el borrador guardado más reciente y exige su ETag en `If-Match`. Devuelve `412` si la comparación cambió y `428` si falta la precondición. `GET /api/projects/{project_id}/objective-comparison/publications` devuelve un listado paginado; `GET /api/objective-comparison-publications/{publication_id}` recupera la instantánea por UUID sin consultar el proyecto de origen.

La migración `0004_obj_compare_pubs` crea una tabla JSONB append-only sin FK a datos editables. Cada publicación contiene proyecto/comparación/versionado de origen, fecha, orden, geometrías GeoJSON completas, criterios con nombre, definición y unidad, celdas con valores, estado, nulls y procedencia, y los resultados JSON de análisis persistentes disponibles. Resultados ausentes y celdas parciales se identifican sin convertir `null` en cero. La fecha y versión de origen, más la versión del esquema de publicación, proporcionan el contexto necesario sin añadir contadores de versión redundantes. El rol de aplicación puede consultar e insertar; no puede actualizar ni borrar, y la API no tiene rutas de edición/eliminación. Los límites de transporte y snapshot siguen activos. No se archivan GeoTIFF, cuadrículas 3D ni imágenes. El DSS consulta únicamente las alternativas importadas mediante el puente autenticado de Issues; las publicaciones originales permanecen inmutables.

### Modelo aislado de terreno 3D

En la ficha de un área `Polygon` o `MultiPolygon`, **Ver terreno en 3D** se habilita cuando hay un análisis completado y vigente. Para un análisis temporal usa `GET /api/analysis/jobs/{analysis_id}/terrain-model`; para uno persistente usa `GET /api/projects/{project_id}/geometries/{geometry_id}/analyses/{analysis_uuid}/terrain-model`. Ambos conservan los contratos `schema_version: "1.0"`/`"1.1"`; la ruta persistente valida el resultado concreto y comparte la reserva del extractor. Si solo faltan derivados compatibles, el visor usa elevación `1.0` y desactiva Pendientes y Orientación. Errores generales no activan fallback silencioso. No recalcula estadísticas ni descarga o cambia los datos Copernicus.

El componente `IsolatedTerrainView` se importa con `React.lazy`, y Three.js 0.187.0 con `OrbitControls` se incluye solo en el chunk cargado al abrir el modelo. El renderer WebGL dibuja bajo demanda cuando cambia la cámara, el tamaño, el tema o la exageración; no ejecuta un ciclo continuo de animación. El visor se superpone al espacio GIS, que permanece montado para conservar mapa, selección, análisis y cámara; no se detiene explícitamente el renderizado que administra OpenLayers o MapLibre. Escape o el botón de cierre devuelven el foco al botón de apertura.

La malla usa X = este, Y = elevación y Z = norte negativo. Para fila `r` y columna `c`, este y norte se obtienen con los centros de celda que da la API: `east = first.east + c × spacing.east`, `north = first.north − r × spacing.north`. Se resta al terreno una cota de referencia visual (el punto medio del rango) para centrar la precisión gráfica; no se cambian las cotas absolutas informadas. A 1× las distancias horizontales y verticales comparten escala métrica; el control 0,5×–3× solo escala el eje vertical.

El selector **Extensión del modelo** ofrece **Alternativa aislada** (predeterminada) y **Con entorno**. La primera intersecta la elevación con la geometría Polygon/MultiPolygon real: elimina caras exteriores y conserva huecos y componentes desconectados. La segunda muestra la cuadrícula rectangular que ya rodeaba el área y superpone su geometría publicada; solo en este modo aparecen las opciones de límite **Relleno y contorno**, **Solo contorno** y **Ocultos**. La última selección de límite se conserva al volver al entorno. Ambas mallas se preparan con la cuadrícula cargada y alternan en la misma escena Three.js, sin repetir el análisis ni reconstruir el renderer, mover la cámara o volver a solicitar datos.

El selector **Superficie / Volumen** cambia la forma del modelo de extensión activa. En **Volumen** se generan paredes siguiendo los bordes válidos de esa malla y una base formada por la proyección de sus triángulos válidos; la alternativa aislada conserva los perímetros exactos y el entorno conserva el rectángulo de la cuadrícula. La base queda un 12 % de la menor dimensión horizontal del área visible por debajo de la muestra mínima; incluso el terreno plano tiene grosor. Es una convención visual, no una profundidad geológica ni un cálculo de volumen real. La exageración vertical escala conjuntamente superficie, paredes y base.

Cada celda completa usa dos triángulos con normales hacia arriba; si falta una sola de sus cuatro muestras, se usa el triángulo de las otras tres. Con dos o menos muestras no se crea triángulo. NoData no se interpola ni se convierte en cota cero: no se crean caras a través de huecos, y los componentes válidos separados mantienen bases independientes. En una cuadrícula completa el perímetro queda cerrado; con cobertura parcial solo se generan soportes a partir de las caras disponibles. Las paredes y la base usan tonos neutros de la misma paleta y no cambian el color temático de la superficie ni el contorno del área.

En **Con entorno**, la geometría local en metros devuelta por la API se proyecta también sobre una textura independiente de hasta 512 × 512 píxeles para dibujar el relleno y el contorno. Las coordenadas de textura van de centro de muestra a centro de muestra, con el norte arriba. Cada polígono se pinta por separado; `evenodd` mantiene huecos interiores y `MultiPolygon` conserva componentes separados. El contorno de color se rasteriza y su precisión visual depende de esa textura; en **Alternativa aislada**, el propio borde geométrico recortado representa el perímetro.

### Temas y superposiciones

El control **Representación temática** ofrece **Relieve natural**, **Elevación absoluta**, **Relieve sombreado**, **Pendientes** y **Orientación de laderas** sobre la misma malla y el mismo renderer. Relieve natural adapta una paleta vegetal, terrosa y de cotas altas al rango válido local; es una convención visual, no indica vegetación ni cobertura del suelo, y un mismo color puede corresponder a cotas distintas entre alternativas. Los rangos planos usan el tono intermedio de forma segura.

Elevación absoluta utiliza una paleta de tierra fija entre −11.000 y 9.000 m, interpolada entre las paradas de `ABSOLUTE_ELEVATION_STOPS`; extiende el extremo bajo con un verde apagado para no clasificar automáticamente como agua las cotas negativas del DSM Copernicus. Cero es válido y los valores fuera del intervalo se limitan al color del extremo. La leyenda muestra la misma rampa, sus cotas fijas en metros y el rango de la cuadrícula actual. **Relieve sombreado** usa materiales neutros y la iluminación de Three.js para resaltar las normales de la superficie; es una ayuda de percepción, no un hillshade solar ni una simulación de fecha u hora. Por eso no presenta una leyenda numérica.

Elevación y relieve natural se colorean desde las cotas interpoladas sobre triángulos fuente válidos, en metros absolutos, no desde alturas exageradas ni normales. Las pendientes usan solamente `derivatives.slope.values_percent`, en porcentaje, con Horn y las clases fijas del GIS: `0–5 % #4f9f83`, `>5–15 % #a8c96f`, `>15–30 % #f0df73`, `>30–60 % #ed9c58` y `>60 % #c84a43`. Cada límite superior pertenece a la categoría indicada; no se convierten valores a grados ni se limitan pendientes mayores del 100 %.

Orientación usa exclusivamente `derivatives.aspect.values_degrees` y `flat_mask`. Los ocho sectores, respecto al norte de cuadrícula, reutilizan la paleta del GIS: N `#f2d34f`, NE `#9bc85b`, E `#48a88e`, SE `#4b9dc5`, S `#526dba`, SO `#8567b8`, O `#c06b9b` y NO `#e18759`. La clasificación sigue los intervalos zonales: N incluye 0°, 22,5° y valores >337,5° hasta 360°; los sectores restantes excluyen el límite inferior e incluyen el superior. Una dirección norte válida no se confunde con terreno plano (`flat_mask=true`, `#c9c9c4`) ni con NoData (`#687783`). Dirección nula con máscara plana falsa permanece NoData; no se convierte en norte ni en plano. Pendiente y orientación NoData tienen un color neutral propio cuando la variable tiene cobertura parcial; sus huecos no eliminan la superficie de elevación.

Las vistas categóricas se dibujan como una textura RGBA de un píxel por muestra en la cuadrícula declarada por la API. Atributos UV independientes (`uv1`) dirigen cada vértice al centro de su texel; la fila norte queda arriba y las columnas van de oeste a este. El filtrado nearest y la ausencia de mipmaps evitan mezclar colores de clases; las texturas se marcan sRGB y no se multiplican por los colores de elevación. La iluminación neutra del material conserva volumen visual. La categoría representa una muestra de la cuadrícula, no todos los píxeles Copernicus, ni una clasificación del área completa.

La cobertura temática distingue la fracción de muestras temáticas válidas en la cuadrícula rectangular de visualización de `fraction_of_elevation_samples_covered`, es decir, su solapamiento con las muestras de elevación válidas. La interfaz informa fuente Copernicus DEM GLO-30 Public, algoritmo Horn, resolución fuente y separación de muestras, método de muestreo, cobertura y, para orientación, recuentos direccionales y planos. Se conservan advertencias de cálculo, cobertura y diferencias de revisión de estilo. La cobertura no equivale a superficie válida ni sustituye estadísticas zonales o criterios objetivos; los mapas tampoco expresan idoneidad energética.

Las texturas temáticas se generan una vez al cargar el modelo y se reutilizan al alternar temas. La respuesta puede usar muestreo nativo o vecino más próximo en centros comunes cuando la elevación se redujo bilinealmente. La cuadrícula está limitada a 128 muestras por dimensión por defecto, por lo que las categorías son una visualización muestreada y no una reproducción exacta de todos los píxeles del ráster.

La geometría sigue usando X = este, Y = elevación y Z = norte negativo: la fila 0 de la cuadrícula está al norte y sus UV de límites tienen `v = 1`. Los UV categóricos se desplazan medio texel para alinear sus centros con las mismas posiciones. Fixtures norte-sur y oeste-este verifican la orientación sin invertir la malla.

Las elevaciones `null` no se triangulan; conservan huecos abiertos en ambas superficies. En los temas categóricos, una variable ausente sobre elevación existente se pinta con el swatch neutral NoData, sin inferir valores. La ausencia de elevación nunca se presenta como cota cero. En **Con entorno**, **Límites de la alternativa** permite mantener relleno y contorno, mostrar solo el contorno o esconder ambos; en **Alternativa aislada** ese control se oculta. **Mostrar malla triangular** dibuja las aristas únicas válidas de la extensión activa, desplazadas ligeramente sobre sus normales y sometidas a la prueba de profundidad para evitar z-fighting y líneas a través del terreno.

Cambiar extensión alterna dos grupos de malla ya generados en la misma escena: mantiene renderer, cámara, rotación, desplazamiento, zoom, tema, forma y exageración sin consultar el backend. Cambiar tema, límites o malla actualiza atributos, material, iluminación, textura o visibilidad. La exageración solo transforma verticalmente el grupo y no cambia cotas ni categorías. Extensión, forma, tema, límites, malla y exageración se guardan en `sessionStorage`. El botón de restablecer calcula el encuadre con la extensión, forma y exageración actuales y el aspecto del viewport. Three.js sigue cargándose de forma diferida y el renderizado es bajo demanda.

La ficha muestra superficie de la alternativa, fuente Copernicus DEM GLO-30 Public, tipo DSM, resolución del ráster original, separación de las muestras, cobertura y rango de elevación de la cuadrícula, y referencia vertical si existe. La paleta natural usa el rango visible de la malla recortada; los metadatos de cobertura y resolución describen la cuadrícula fuente y no sustituyen las estadísticas zonales. Resultados, criterios objetivos y cotas analíticas no cambian al abrir el modelo.

La petición solicita hasta 128 × 128 muestras; el backend puede devolver una cuadrícula menor para respetar la resolución efectiva disponible. El visor limita el pixel ratio a 1,5 y libera renderer, textura del límite, geometrías de superficie y soportes, controles y observadores al cerrar. Los cambios exclusivamente visuales no generan nuevas peticiones: si el área no tiene un análisis vigente, primero se debe ejecutar el flujo **Analizar área**. Un resultado parcial muestra únicamente triángulos con cobertura y advierte de los huecos; NoData completo o muestras insuficientes explican por qué no hay superficie. El visor requiere WebGL; el volumen solo representa visualmente las muestras del DEM y no es una malla geológica ni sustituye mediciones o análisis.

### Curvas de nivel del modelo aislado

**Mostrar curvas de nivel** genera segmentos mediante marching triangles sobre los índices de la malla de elevación recortada. Cada intersección se interpola linealmente sobre aristas reales de esos triángulos y conserva sus coordenadas horizontales métricas. Las alturas se interpolan desde las muestras válidas que forman cada triángulo y se convierten a coordenada local restando `referenceElevationM`; las curvas respetan el perímetro, los huecos y los componentes desconectados. Ni la exageración ni el color temático intervienen en el cálculo. Un desplazamiento vertical gráfico mínimo reduce el z-fighting, mientras las líneas permanecen hijas del mismo grupo que superficie, paredes y base: escalan juntas, se someten a profundidad y no se proyectan en paredes o soportes.

La equidistancia **Automática** elige entre 5, 10, 20, 50, 100 y 200 m el intervalo que se aproxima a doce niveles legibles para el rango de la cuadrícula, y muestra la distancia efectiva. Los intervalos manuales son los mismos. Todos los niveles son múltiplos absolutos del intervalo respecto a cero, incluidos valores negativos; no empiezan en un mínimo local arbitrario. **Destacar curvas maestras** diferencia cada quinto nivel absoluto mediante color y opacidad, sin depender del ancho de línea WebGL. La opacidad de usuario se aplica en ambos grupos. Las opciones de intervalo, énfasis, opacidad y visibilidad se guardan en `sessionStorage`; las curvas empiezan desactivadas.

Las aristas y vértices coincidentes con una cota usan tolerancia vertical de `1e-7 m`; segmentos horizontales menores de `1e-6 m` se descartan. Los segmentos repetidos se deduplican por sus aristas/vértices de origen y las caras completamente planas sobre una cota no producen curvas decorativas. Las cotas mínimas, máximas y cero siguen la misma regla de múltiplos absolutos. Solo se recorren triángulos válidos de la malla recortada, de modo que las curvas no rellenan NoData ni se dibujan fuera del polígono, dentro de huecos o entre componentes desconectados.

Para mantener acotado el coste se permiten hasta 256 niveles, 200.000 segmentos y 2.000.000 de comprobaciones triángulo-nivel por cálculo. Si se supera un límite, no se deja una geometría parcial ni se cambia silenciosamente el intervalo: la interfaz pide seleccionar uno mayor. Cambiar tema, forma, exageración, opacidad o visibilidad conserva los buffers; la geometría solo se crea al activarla o al cambiar el modelo o la equidistancia efectiva. Se agrupan curvas ordinarias y maestras en dos `LineSegments` y se liberan sus buffers/materiales al reconstruir o cerrar el visor. La cuadrícula, limitada por defecto a 128 muestras por dimensión, generaliza el DEM original; estas curvas son para inspección visual, no un producto topográfico de precisión ni un cálculo analítico independiente. Las etiquetas de cota quedan pendientes: requieren resolver de forma robusta su colocación, solapamiento y oclusión en la cámara orbital sin añadir una dependencia.

## Zonas de influencia

`POST /api/geometry/buffer` acepta `geometry` como GeoJSON WGS84 `Point`, `LineString`, `Polygon` o `MultiPolygon`; `distance_m` es una magnitud positiva; y `direction` es opcional, con valores `outward` (predeterminado, compatible con clientes existentes) e `inward`. El exterior amplía la geometría y, para superficies, conserva la superficie original. El interior solo admite `Polygon` y `MultiPolygon` y reduce la superficie. Los puntos y las líneas conservan únicamente la opción exterior.

La respuesta declara `direction`, `result_status` (`success` o `empty`), `result_geometry_type`, `processing_crs`, `geometry` y `warnings`, además de los metadatos existentes. `success` siempre entrega `Polygon` o `MultiPolygon`. Si la reducción elimina toda la superficie, `empty` devuelve `geometry: null` y `result_geometry_type: null`; no se ofrece añadir ese resultado. La API rechaza distancias cero, negativas, no finitas o mayores de 50 km, direcciones y tipos no admitidos, y geometrías inválidas. La magnitud introducida en la interfaz permanece positiva en ambas direcciones.

El backend elige el CRS métrico local con `QGIS/scripts/terrain_request.py`, transforma la entrada WGS84 y calcula el buffer OGR/GEOS de extremos redondeados (32 segmentos por cuadrante); solo la dirección determina el signo interno. El cálculo es plano en esa proyección local, no un buffer geodésico global exacto. No usa EPSG:3857 para medir distancias, no repara ni simplifica entradas y no descarga datos ni usa la cola de preparación del terreno. Huecos, componentes que desaparecen y divisiones de una superficie al reducirse siguen la topología resultante.

Se mantienen los límites independientes de buffers de GEO.1.1: 10.000 vértices de entrada, 50 km, 4° por lado y 500 km de extensión métrica procesada. La salida se valida antes y después de transformarla y vuelve a comprobarse tras serializar GeoJSON; debe cumplir el contrato de persistencia (50.000 vértices y 6 MiB). El middleware limita los cuerpos HTTP a 8 MiB. Se rechazan regiones polares y cruces del antimeridiano; los resultados que exceden los límites producen un error de complejidad comprensible, sin truncamiento ni simplificación.

La ficha permite solicitar una vista previa, introducir metros o kilómetros y asignar un nombre. En superficies muestra el área original y resultante, variación absoluta y porcentual, perímetro, número de polígonos, distancia, dirección y CRS; en puntos y líneas omite el área de origen. Cambiar dirección, distancia, elemento, revisión o contexto invalida la vista previa; cancelar retira la capa temporal y se descartan respuestas tardías. Confirmar crea un elemento superficial independiente sin alterar la geometría ni los análisis originales. Puede guardarse, recuperarse y reutilizarse en las operaciones geométricas y análisis existentes.

## Operaciones geométricas entre áreas

`POST /api/geometry/overlay` conserva el contrato binario `{"operation":"union|intersection|difference","geometry_a":<Polygon|MultiPolygon WGS84>,"geometry_b":<Polygon|MultiPolygon WGS84>}`. Para operaciones con varias áreas se usa `POST /api/geometry/overlay/multiple` con `{"operation":"union|intersection|difference|symmetric_difference","geometries":[<Polygon|MultiPolygon WGS84>, ...]}`. El array es ordenado: diferencia calcula el primer elemento menos la unión de los restantes; diferencia simétrica exige exactamente dos elementos. Unión e intersección requieren entre 2 y 20 geometrías.

Ambas rutas comparten validación y cálculo OGR/GEOS en EPSG:3857, el plano del mapa. Cada geometría de entrada está limitada a 50.000 vértices y 6 MiB, el conjunto de entradas a 100.000 vértices y el cuerpo HTTP a 8 MiB. Los resultados intermedios y la unión de exclusiones también se limitan a 100.000 vértices; la salida final conserva el límite de persistencia de 50.000 vértices y se valida con el contrato completo de GeoJSON, incluido el máximo de 6 MiB. Se rechazan coordenadas incompatibles con Web Mercator y cruces de segmentos por el antimeridiano. Las entradas no se reparan, simplifican ni truncan silenciosamente. Los buffers siguen usando sus límites independientes de GEO.1.1: hasta 10.000 vértices de entrada, 50 km, 4° por lado y 500 km de extensión métrica de salida.

La unión conserva toda la superficie y cuenta las zonas compartidas una sola vez; la intersección conserva la superficie común; la diferencia calcula A menos B, y la diferencia simétrica conserva la superficie exclusiva de cada una de dos áreas. Se devuelven todos los componentes `Polygon`/`MultiPolygon` y sus huecos. Si no queda superficie (por ejemplo, contacto solo por borde o vértice, intersección vacía o áreas idénticas en diferencia simétrica), la respuesta usa `result_status: "empty"` y `geometry: null`. Componentes lineales o puntuales no se convierten en áreas y se comunican mediante advertencias cuando acompañan superficies.

En la lista **Áreas**, **Operaciones geométricas** abre un panel no modal que deja el mapa navegable. Elegir los operandos u operación no hace peticiones: el backend se consulta al pedir la vista previa. Confirmarla añade un área independiente sin copiar análisis; editar o eliminar cualquiera de las áreas de origen invalida el resultado pendiente.

## Envolvente convexa

`POST /api/geometry/convex-hull` recibe `{"geometries":[<Point|LineString|Polygon|MultiPolygon WGS84>, ...]}` y admite entre 1 y 20 geometrías. Calcula con OGR/GEOS el polígono convexo mínimo que contiene todos los componentes, sin unirlos previamente ni modificar los originales. La diferencia respecto a una unión es que la envolvente puede cubrir zonas adicionales entre componentes, rellenar huecos y eliminar concavidades. Los overlays siguen aceptando exclusivamente Polygon/MultiPolygon con sus cardinalidades actuales.

El cálculo es plano en EPSG:3857, coherente con los segmentos que muestra el mapa; no representa convexidad geodésica sobre esfera o elipsoide ni usa las áreas proyectadas como métricas geográficas. La superficie y el perímetro visibles se calculan con las estimaciones esféricas existentes. Se conservan los rechazos de latitud fuera del dominio Web Mercator y de segmentos que cruzan el antimeridiano. Si los segmentos nuevos de la envolvente cruzan el antimeridiano, también se rechaza el resultado, sin envolver ni partir automáticamente el globo.

Cada entrada mantiene el máximo de persistencia de 50.000 vértices y 6 MiB; el conjunto admite 100.000 vértices y el cuerpo HTTP sigue limitado a 8 MiB. La salida se limita a 50.000 vértices y 6 MiB y debe cumplir el contrato completo de persistencia. No se simplifican, reparan ni truncan geometrías. Los resultados Point o LineString (por ejemplo, un único punto o entradas colineales) se devuelven como `result_status: "empty"`, con geometría nula y una advertencia; no se convierten artificialmente en áreas. Una salida correcta es siempre Polygon.

En **Operaciones geométricas**, «Envolvente convexa» admite puntos, líneas, áreas y combinaciones; el panel muestra el tipo de cada elemento, permite seleccionar uno solo y limita la selección a 20 elementos. Unión, intersección, diferencia y diferencia simétrica mantienen su selección de superficies. La vista previa muestra el resultado, superficie, perímetro, número de vértices (incluido el cierre del anillo), cantidad de entradas, CRS y advertencias. Confirmar crea un área independiente mediante el flujo existente; puede guardarse, recuperarse y reutilizarse en overlays, buffers y análisis compatibles. Las geometrías originales, sus revisiones y sus análisis no cambian.

## Simplificación topológica

`POST /api/geometry/simplify` recibe `{"geometry":<Polygon|MultiPolygon WGS84>,"tolerance_m":<número>}` y procesa una sola superficie por solicitud. `tolerance_m` es estrictamente positiva, finita y no supera 50.000 m proyectados; se rechazan booleanos, texto, campos adicionales y números inválidos. GDAL/OGR invoca `SimplifyPreserveTopology()` de GEOS. No se usa la simplificación sin preservación, algoritmos propios, Shapely, Turf ni reparaciones automáticas.

El motor transforma una copia de WGS84 a EPSG:3857, simplifica en ese plano y transforma el resultado a WGS84. La tolerancia sigue las unidades proyectadas del mapa, no es una distancia terrestre exacta; la distorsión depende de la latitud. Superficie y perímetro de la interfaz mantienen las estimaciones esféricas existentes. Se conservan las restricciones Web Mercator y de antimeridiano: un segmento nuevo que cruce el antimeridiano invalida el resultado.

La respuesta satisfactoria incluye `operation: "simplify"`, `geometry`, `result_geometry_type`, `result_status: "success"`, `processing_crs: "EPSG:3857"`, `tolerance_m`, `input_vertex_count`, `result_vertex_count` y `warnings`. Los recuentos OGR incluyen los cierres de los anillos. OGR/GEOS puede devolver `Polygon` para una entrada `MultiPolygon` de un solo componente; antes de serializar se conserva ese componente dentro de un contenedor MultiPolygon, sin alterar coordenadas ni huecos, y el serializador genérico recibe una opción limitada a simplificación para no aplanar ese contenedor. Se exige que el resultado no esté vacío, sea válido y mantenga el tipo Polygon/MultiPolygon, el número de componentes y la cantidad de huecos asociada a cada componente, también después de serializar. Los overlays, la envolvente convexa y los buffers conservan su serialización y contrato existentes. No se promete igualdad de área o perímetro, contención del original, límites compartidos ni distancias terrestres. El resultado nunca cambia la geometría fuente. Una tolerancia que no reduce vértices sigue siendo válida y avisa; la interfaz deshabilita su incorporación para evitar un duplicado innecesario.

La entrada admite hasta 50.000 vértices y 6 MiB; la salida conserva los mismos máximos y el cuerpo HTTP el límite vigente de 8 MiB. Se valida la estructura WGS84, topología proyectada, topología y cardinalidad del resultado, coordenadas tras transformar y contrato GeoJSON serializado. No se truncan, descartan ni reparan componentes. Entradas o resultados incompatibles devuelven 422; la indisponibilidad de la primitiva GEOS devuelve 503. La ruta mantiene la autenticación, el control de origen y la sanitización compartidos.

El panel requiere seleccionar exactamente una superficie Polygon o MultiPolygon y conserva la selección al cambiar desde una operación múltiple hasta que el usuario la reduzca. Permite tolerancia en m o km y muestra el máximo. La vista previa mantiene el original visible e informa recuentos original/resultante, vértices eliminados y porcentaje, superficie y variación absoluta/porcentual, perímetro, componentes, tolerancia, EPSG de cálculo y advertencias. Cambiar tolerancia, operación, geometría, revisión o proyecto invalida la solicitud y la vista previa; cancelar retira la capa temporal y descarta respuestas tardías. Confirmar añade un área independiente mediante la persistencia existente, que puede guardarse, recuperarse, reutilizarse en otras operaciones y analizarse dentro de los límites raster existentes. Las geometrías originales, revisiones y análisis permanecen intactos.

## División de superficies

`POST /api/geometry/split` recibe una sola superficie y una o varias líneas de corte:

```json
{
  "geometry": {"type": "Polygon", "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]]},
  "cut_lines": [{"type": "LineString", "coordinates": [[0.5, -0.1], [0.5, 1.1]]}]
}
```

La superficie admite `Polygon` y `MultiPolygon`. Cada corte es `LineString` o `MultiLineString`; este tipo compuesto solo se acepta en esta ruta y no amplía el contrato de geometrías persistibles. El modelo HTTP estricto prohíbe campos adicionales. Las líneas cerradas, autointersectantes y que se cruzan pueden nodificarse; no se prolongan líneas abiertas. Contactos puntuales, tangencias, líneas exteriores o coincidentes solo con el contorno pueden terminar en `no_split`.

El motor crea copias y calcula localmente con GDAL/OGR/GEOS en EPSG:3857; PostGIS no participa en la división. Calcula la intersección de cada corte con la superficie para distinguir contactos lineales de contactos puntuales y preparar la advertencia `no_split`. Para el linework añade los anillos del límite y las líneas originales, y deja que una sola operación `Union(linework, linework)` nodifique sus cruces exactos. Así evita brechas subnanométricas que aparecían al reutilizar extremos calculados en dos intersecciones independientes; no desplaza ni ajusta coordenadas. `Polygonize()` genera las caras y solo se conservan las cuyo punto interior pertenece a la fuente; las caras externas se cuentan antes del filtrado y deben respetar el límite de 100. Conserva también los componentes MultiPolygon no cortados. Cada pieza se devuelve como `Polygon` WGS84 independiente; no se crea una `GeometryCollection`, no se persiste nada y no se cambia la geometría fuente. Una división no efectiva devuelve HTTP 200 con `result_status: "no_split"`, `piece_count: 0`, `total_vertex_count: 0`, `pieces: []` y una advertencia; nunca incluye la fuente como pieza confirmable.

La respuesta efectiva incluye `operation: "split"`, `result_status: "success"`, `source_geometry_type`, `source_component_count`, `processing_crs: "EPSG:3857"`, `piece_count`, `total_vertex_count`, `pieces` y `warnings`. Cada pieza contiene su `piece_index` determinista, GeoJSON `geometry`, `result_geometry_type: "Polygon"` y `vertex_count`. Los recuentos incluyen las posiciones de cierre de anillos. No se devuelven áreas proyectadas ni identificadores de persistencia ficticios.

| Presupuesto | Límite |
| --- | ---: |
| Geometrías de corte y líneas internas agregadas | 20 |
| Vértices de la superficie | 50.000 |
| Vértices agregados de cortes | 10.000 |
| Tamaño individual de geometría | 6 MiB |
| Comparaciones de envelopes previas al noding | 250.000 |
| Parejas candidatas con envelopes solapados | 10.000 |
| Vértices intermedios de linework | 100.000 |
| Caras candidatas y piezas resultantes | 100 |
| Vértices agregados serializados | 50.000 |
| Respuesta JSON completa | 6 MiB |
| Cuerpo HTTP | 8 MiB |

Se rechaza toda la operación cuando se excede cualquiera de estos límites; nunca se truncan, descartan ni simplifican resultados para ajustarlos. La respuesta cuenta también la estructura y sobrecarga JSON agregada. Antes de proyectar o ejecutar intersecciones corte-superficie, el preflight construye un envelope por segmento de los cortes y de todos los anillos fuente (exteriores y huecos). Un barrido por el eje con menos segmentos degenerados mantiene activos los intervalos con un heap; compara cortes entre sí, incluidos segmentos de una misma línea, y cortes contra límites, pero no materializa parejas ni calcula intersecciones exactas. Se detiene al superar 250.000 comparaciones o 10.000 pares cuyos envelopes se solapan en ambos ejes. Los presupuestos de entrada limitan el almacenamiento temporal a menos de 60.000 segmentos. Las parejas son candidatas conservadoras: los envelopes pueden solaparse aunque las líneas no se crucen. Un rechazo se devuelve como HTTP 422 antes del noding.

Tras cada operación GEOS se comprueban los vértices o caras disponibles. El límite de 100 caras se aplica inmediatamente después de `Polygonize()` y mientras se extraen sus componentes, pero GEOS puede consumir memoria al producirlas antes de devolverlas; no constituye un tope de memoria durante esa llamada. El preflight limita el trabajo de estimación, no garantiza un máximo absoluto de memoria o tiempo dentro de GEOS.

La medición aislada progresiva utilizó polígonos regulares y un corte vertical, con una CPU, 768 MiB, red desactivada y límite temporal externo. El tiempo de preflight corresponde a la estimación de envelopes; el tiempo total incluye validación, división, invariantes y serialización. La memoria es el máximo RSS del proceso medido en Linux, no un presupuesto aislado de GEOS:

| Vértices de entrada | Segmentos | Comparaciones / candidatos | Preflight | Total observado | Pico RSS | Resultado |
| ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1.000 | 1.000 | 999 / 2 | 0,0059 s | 0,0471 s | 76,7 MiB | 2 piezas, 1.005 vértices |
| 10.000 | 10.000 | 9.999 / 2 | 0,0292 s | media 0,4154 s (5 ejecuciones) | 104,9 MiB | Resultado estable: 2 piezas, 10.005 vértices |
| 25.000 | 25.000 | 24.999 / 2 | 0,0761 s | 2,0995 s | 133,4 MiB | 2 piezas, 25.005 vértices |
| 45.000 | 45.000 | 44.999 / 2 | 0,1432 s | 5,0935 s | 180,1 MiB | 2 piezas, 45.005 vértices |

En una línea de 2.001 vértices que retrazaba repetidamente el mismo segmento dentro de un rectángulo, el preflight encontró 10.001 parejas candidatas tras 10.283 comparaciones: rechazó en **0,0151 s** con **75,0 MiB RSS**, antes de las operaciones geométricas. En una línea monótona de 3.000 vértices con envelopes X anchos, el límite de comparaciones detuvo el examen en **250.001 comparaciones y 704 candidatas**, tras **0,0333 s** y **75,4 MiB RSS**. Las pruebas instrumentadas confirman que en el rechazo no se llamaron `Intersection`, `Union` ni `Polygonize`. Son mediciones sintéticas, no un compromiso de latencia; la caja envolvente es conservadora y puede rechazar líneas válidas con muchos envelopes coincidentes. El límite efectivo de vértices también puede ser inferior a 50.000 si las operaciones GEOS posteriores superan un presupuesto intermedio.

Antes de responder se validan las piezas y se comprueba la partición en EPSG:3857 mediante unión, diferencias en ambas direcciones, diferencia simétrica y comparación de áreas. Las sumas de área usan `math.fsum()` y son una comprobación independiente, no una puerta que habilite o deshabilite la comprobación de solapamientos. Para cada pareja de hasta 100 piezas cuyos envelopes se superponen en ambos ejes, el motor calcula la intersección real y suma su área con `math.fsum()`. Bordes y vértices compartidos producen intersecciones de área cero y son válidos. Si los envelopes coinciden, las piezas con intersección no mayor que `epsilon_area` se comparan por WKB y, cuando hace falta, por diferencia simétrica topológica vacía; esto rechaza duplicados diminutos sin tratar como solapamiento cualquier residuo bajo tolerancia. Los duplicados mayores se rechazan por su intersección interior. Se repiten las comprobaciones antes y después de serializar. La geometría OGR recién leída del GeoJSON se valida como Polygon topológicamente válido y se comprueban coordenadas WGS84, antimeridiano y latitud Web Mercator antes de reproyectarla. La partición rechaza pérdidas, expansiones, solapamientos incompatibles con la tolerancia y piezas fuera de la fuente, sin construir un MultiPolygon inválido a partir de piezas que comparten bordes.

La política calibrada usa `epsilon_area = min(0,001, max(1e-12, source_area * 1e-12))` m² y exige que el desplazamiento de los cuatro extremos del envelope de la unión no exceda `1e-6` m. La comprobación de envelope complementa las comprobaciones de área y no es una distancia Hausdorff de todo el contorno. La política pasó casos pequeños y estrechos, incluidas piezas menores de `0,001 m²`, una extensión regional que cruza varias zonas UTM, un polígono nacional, geometrías próximas al máximo de latitud EPSG:3857 y el recorrido de serialización. Las pruebas rechazan pérdida, expansión, solapamiento y duplicados diminutos; mantienen válidas particiones que solo comparten un borde o vértice. No hay un área mínima ni filtrado de piezas positivas.

El endpoint sigue la autenticación y el control de origen compartidos. Errores estructurales se sanitizan sin devolver coordenadas enviadas; entradas o resultados incompatibles producen 422, cuerpo excesivo 413 y falta de GEOS 503. Por los recursos del backend se procesa como máximo una división simultánea por proceso: una solicitud concurrente devuelve 503 temporal de operación ocupada. El backend habitual ejecuta un worker Uvicorn; no se añade un sistema de trabajos ni persistencia. El cálculo es síncrono y `Polygonize()` puede usar memoria proporcional al noding, por lo que las pruebas no sustituyen una medición específica en despliegues con varios procesos.

GEO.3D.1 incorporó únicamente el endpoint y el motor. La interfaz temporal de captura descrita a continuación se añadió en GEO.3D.2; el cálculo y la creación de piezas siguen reservados para GEO.3D.3.

### Interfaz temporal de captura (GEO.3D.2)

En el mapa 2D del espacio de trabajo editable, **Operaciones geométricas → Dividir superficie** abre el panel cuando existe al menos una geometría Polygon o MultiPolygon válida. El usuario elige exactamente una superficie; se muestran su nombre, tipo y superficie disponible. Al cambiar de fuente, se descartan sus cortes. Si la fuente se edita o elimina, se cancela el dibujo, se invalida la selección y se exige elegir de nuevo.

Los cortes usan una capa vectorial OpenLayers propia, con estilo discontinuo de alto contraste, situada sobre la cartografía. La capa solo se muestra mientras la herramienta está abierta en un contexto compatible. Cada interacción Draw de LineString se añade al mapa únicamente durante la captura; al terminar se retiran tanto la interacción como la geometría de boceto. Los cortes completados son GeoJSON WGS84 2D y admiten líneas abiertas, quebradas, cerradas, cruzadas y cuyos extremos queden fuera de la superficie. No se recortan, prolongan, ajustan ni reparan.

El panel permite iniciar y terminar una línea, deshacer el último vértice, cancelar el dibujo actual sin perder cortes ya completados, encuadrar o eliminar un corte y eliminar la colección completa. Los identificadores y nombres locales avanzan de forma monótona durante la sesión, aunque se eliminen cortes. La interfaz contabiliza durante el dibujo el máximo de 20 cortes y 10.000 vértices agregados; cada línea requiere dos posiciones distintas. Rechaza coordenadas no finitas, fuera del dominio Web Mercator o que crucen el antimeridiano. El presupuesto se libera al retirar un corte.

La identidad de entrada preparada incluye fuente (ID, tipo y revisión geométrica), proyecto o espacio temporal, generación aleatoria de sesión, revisión de la colección, IDs y coordenadas de sus cortes. `getSnapshot()` valida que fuente y contexto sigan actuales y devuelve copias profundas de `geometry` y `cut_lines`, de modo que ediciones posteriores no cambien una instantánea ya preparada. El panel muestra **Entradas preparadas** cuando hay fuente vigente, cortes completos y límites respetados. GEO.3D.2 no envía esa instantánea al endpoint, no calcula piezas y no crea ni guarda geometrías.

La herramienta cierra y libera sus recursos al ocultar el panel o cambiar a Capas, elegir una herramienta ordinaria incompatible, entrar en 3D o visor aislado, cambiar de proyecto/espacio/sesión, invalidarse la fuente o desmontarse/sustituirse el mapa. Navegar y usar el zoom siguen disponibles. Dibujo ordinario, edición, selección, medición e inspector de puntos no comparten una interacción con la captura. `DrawingToolbar.tsx` no forma parte de este cambio.

La regresión pura `npm run test:geometry-split` cubre LineString válidas e inválidas, Polygon/MultiPolygon en la instantánea, presupuesto y recuperación, geografía, identidad y copias profundas; no simula el desmontaje de OpenLayers. La validación manual en el proyecto QA temporal comprobó dibujo de cortes, cancelación, Ctrl+Z, terminación, eliminación y limpieza, cambio a una herramienta de línea, visibilidad/cierre del panel y ausencia de cortes en la lista ordinaria. También se comprobó el visor 3D. La captura visual de esta pasada usó un Polygon sintético; no se dispuso de una fuente MultiPolygon de prueba ni se realizó un cambio visual de proyecto. La prueba pura verifica que la clave de identidad cambia con el proyecto/sesión; las transiciones del hook se revisaron en código, no mediante una prueba automatizada de integración.

### Cálculo, vista previa y creación de piezas locales (GEO.3D.3)

El botón explícito **Calcular división** envía una instantánea profunda a `POST /api/geometry/split` mediante `protectedFetch` y `AbortController`. El frontend no sondea trabajos, no guarda el resultado y no calcula durante el dibujo. La respuesta se valida completa antes de crear la vista previa: operación, tipo y componentes de origen, CRS, estado, índices consecutivos, hasta 100 piezas y 50.000 posiciones agregadas, cuerpos de hasta 6 MiB, Polygon válido con anillos cerrados, coordenadas representables en EPSG:3857 y métricas geodésicas finitas y positivas. Los recuentos del backend incluyen cierres de anillo; el listado aplica la convención GIS de contar vértices sin repetirlos. Un error en cualquier pieza descarta toda la respuesta.

Las respuestas `no_split` solo se aceptan con cero piezas y cero posiciones; el aviso del servidor permanece visible y no hay acción de confirmación. Errores HTTP 401, 403, 413, 422 y 503 tienen mensajes acotados, sin exponer coordenadas ni cuerpos arbitrarios. Se muestran errores de red, JSON inválido y respuesta incompatible, sin reintentos automáticos. Cancelar invalida el token y aborta la petición del navegador; no se presupone que eso cancele trabajo GEOS ya iniciado en el servidor. El token, la fuente y su revisión, el contexto/sesión, los cortes y su revisión vuelven a comprobarse después de cada espera y antes de publicar o confirmar. Los resultados tardíos o de contexto anterior se descartan.

La vista previa vive en una fuente vectorial temporal separada, encima de las geometrías y debajo de los cortes. Usa rellenos semitransparentes, colores y etiquetas numéricas; el panel compacto informa superficies, perímetros, cortes, CRS y advertencias, permite encuadrar/resaltar piezas, ocultar los cortes, cambiar el nombre base (máximo de almacenamiento: 120 caracteres) y descartar solo la vista previa. La fuente original no se modifica. **Añadir N áreas** es la única confirmación: valida otra vez la identidad y los nombres y prepara todas las geometrías antes de insertarlas. La inserción local por lote verifica el espacio de trabajo editable, asigna IDs reales únicos, actualiza selección/contadores una sola vez y elimina exclusivamente las piezas recién añadidas si el lote falla, restaurando la selección previa. Un éxito añade Polygon independientes como áreas sin guardar y cierra la herramienta; no llama al API de persistencia ni crea IDs ficticios. El modo Issue de solo lectura oculta ambas capas temporales.

La prueba visual real en `Proyecto QA integración DSS-GIS 20261201` ejecutó contra el servicio GIS habitual un Polygon sintético. Un corte vertical produjo 2 piezas; dos cortes produjeron 3. Se comprobaron superficie y perímetro por pieza, visibilidad de cortes, encuadre/resaltado, renombrado, descarte y recálculo. Una línea exterior devolvió `no_split`, mostró el aviso del servidor y mantuvo la fuente y el corte. La confirmación añadió las tres piezas a la lista como áreas locales sin guardar y dejó el Polygon fuente visible e intacto; no se pulsó **Guardar**. Para revisión visual permanecen en la sesión GIS cuatro geometrías sintéticas sin guardar (la fuente de prueba y sus tres piezas); no se escribió ninguna en el proyecto, la base ni una publicación. La UI también se ajustó para conservar un mapa utilizable junto al panel en la ventana estrecha del navegador integrado.

`npm run test:geometry-split` (7), `npm run test:geometry-split-result` (6), `npm run test:geometry-operations` (9), `npm run test:geometry-buffer` (4) y `npm run test:geometry-simplification` (5): **31/31 aprobadas**. Cubren validación estricta, `no_split`, límites, nombres, errores, identidad/solicitudes tardías, inserción del lote, rollback parcial, selección y conservación de geometrías existentes. `npm run build` pasó con TypeScript; Vite conserva la advertencia existente de chunks mayores de 500 kB. La inspección visual usó Polygon; no había una fuente MultiPolygon con huecos para probar visualmente. Las respuestas HTTP negativas se validaron mediante pruebas del parser; no se generaron fallos de autenticación ni cuerpos excesivos contra el servicio habitual.

### Consolidación e integración (GEO.3D.4)

La caché de estilos comparte color y trazo por índice/estado resaltado, pero ya no conserva geometrías de vistas previas anteriores: la geometría de etiqueta se obtiene de la feature que OpenLayers está dibujando en ese momento. La capa de cortes sincroniza en un único punto el ref, el estado React y `VectorLayer.setVisible()`. Descartar, iniciar o retirar un corte, invalidar una fuente, cancelar o recibir `no_split`/error restaura su visibilidad al volver a preparación; la visibilidad puede alternarse mientras se revisa una vista previa válida.

La ruta asíncrona usada por el hook está extraída a `executeGeometrySplitRequest()`, que comprueba vigencia antes y después del fetch, lectura de cuerpo y validación. La prueba diferida conduce A y B por esa ruta: cancela A, inicia B, entrega A tarde y permite publicar/confirmar únicamente B. También comprueba cancelación durante `response.text()`, identidad de proyecto/fuente/cortes/sesión, cierre y las guardas de doble cálculo y doble confirmación. Abortar el fetch descarta la respuesta en navegador, pero no garantiza detener trabajo GEOS ya iniciado por el servidor.

`Backend/tests/test_projects_api_integration.py` amplía el recorrido HTTP/PostGIS: conserva IDs, nombres, proyecto y geometrías de la fuente y piezas al guardar/recargar cada entidad; reconstruye la fuente con unión y comprueba diferencias vacías en ambas direcciones; reutiliza las piezas en intersección, diferencia, buffer, envolvente convexa y simplificación. Las pruebas del lote vectorial cubren conversión previa, inserción parcial, rollback, selección restaurada y conservación de elementos ajenos. El lote de interfaz sigue siendo local; cada pieza persistente se guarda con la acción habitual individual.

#### Pruebas ejecutadas

- Backend GIS aislado: **216 pruebas ejecutadas, 32 omitidas, resultado OK**. El directorio auxiliar de terreno y el código se montaron de forma controlada; los datos de terreno del proceso vivieron en `/tmp`, con red desactivada.
- API/PostGIS HTTP desechables: **19/19 aprobadas**, tras aplicar migraciones a una base nueva en tmpfs y usar un verificador DSS sintético en una red Docker interna. Cubre éxito, `no_split`, autenticación, origen, límites de cuerpo/entrada, persistencia, recarga y reutilización. Los contenedores/red se retiraron al acabar; no se conectó a la base habitual.
- Frontend: división **7/7**, respuesta/inserción/estilos/visibilidad **8/8**, flujo de petición diferida **4/4**, selección geométrica **9/9**, buffer **4/4**, simplificación **5/5**; también pasaron persistencia API, sesión compartida, análisis persistentes, criterios, comparaciones, preferencias, imágenes de alta resolución y NASA GIBS.
- `npm run typecheck` y `npm run build`: aprobados. Vite mantiene la advertencia existente de bundles JavaScript superiores a 500 kB.

#### Validación visual, ciclo de vida y datos

En el navegador integrado, el proyecto QA `Proyecto QA integración DSS-GIS 20261201` tenía cero elementos guardados. Se creó una `Área 1` sintética sin guardar, se ejecutó una división vertical de dos piezas, se ocultaron los cortes y se descartó la vista previa; la captura confirmó que el corte volvió a verse. Se añadió un corte horizontal sobre la misma fuente, el nuevo cálculo produjo cuatro piezas y las etiquetas 1–4 aparecieron dentro de sus polígonos actuales. Se comprobó encuadre y resaltado. **Añadir 4 áreas** insertó las cuatro piezas seleccionadas como elementos locales, cada una marcada **Sin guardar**; la fuente continuó en el mapa. No se pulsó **Guardar**. La sesión queda con cinco elementos QA locales sin guardar (fuente y cuatro piezas); no se retiró ninguno porque no se confirmó una acción de eliminación.

La revisión del código confirma que los cambios de contexto/proyecto/fuente, la salida a Capas, herramientas cartográficas incompatibles, 3D/visor aislado y desmontaje del mapa cierran la herramienta; el desmontaje aborta la petición y libera las interacciones. Las respuestas diferidas de proyecto, fuente, cortes, cierre y sesión se descartan en pruebas controladas. No se cambió de usuario ni se invalidó la sesión real. La interfaz se revisó en el viewport de escritorio del navegador (2.128 × 944); no se pudo aplicar un viewport estrecho mediante las herramientas del navegador disponibles. Los cambios de proyecto/sesión y MultiPolygon con huecos no se probaron visualmente para no alterar datos reales; quedan cubiertos por identidad/casos geométricos automatizados o revisión del código.

#### Coste residual de GEOS y SQLSTATE 42601

Las mediciones usaron contenedores desechables independientes, una CPU, 768 MiB, red desactivada y límite externo de 90 s. El RSS es el pico del proceso completo, no un presupuesto interno exclusivo de GEOS.

| Caso sintético | Preflight | Total | Pico RSS | Resultado |
| --- | ---: | ---: | ---: | --- |
| Polygon, 1.000 vértices, corte simple | 0,0071 s | 0,1041 s | 77,57 MiB | 2 piezas, 1.004 vértices de salida |
| Polygon, 10.000 vértices, corte simple | 0,0308 s | 0,4620 s | 99,14 MiB | 2 piezas, 10.004 vértices |
| Polygon, 25.000 vértices, corte simple | 0,0881 s | 1,2673 s | 130,36 MiB | 2 piezas, 25.004 vértices |
| Polygon regional, 45.000 vértices, corte simple | 0,1443 s | 5,0658 s | 182,65 MiB | 2 piezas, 45.005 vértices |
| Polygon amplio, 45.000 vértices, corte simple | 0,1482 s | 2,5024 s | 173,76 MiB | Rechazo por el presupuesto existente de 100.000 vértices intermedios en diferencia simétrica |
| Dos cortes cruzados, 10.000 vértices | 0,0291 s | 0,5946 s | 100,22 MiB | 4 piezas |
| Polygon con tres huecos y cortes cruzados | 0,0326 s | 0,7537 s | 99,79 MiB | Caso completado |
| MultiPolygon, 10.000 vértices combinados | 0,0331 s | 0,4750 s | 99,78 MiB | 3 piezas; componente no cortado conservado |
| Cuadrícula de cortes, hasta 81 piezas | 0,0073 s | 0,1889 s | 80,77 MiB | 81 piezas |
| Red de cortes rechazada por preflight | 0,0106 s | 0,0251 s | 75,10 MiB | 10.001 parejas candidatas; rechazo antes del noding |

El caso regional de 45.000 vértices y el caso de 81 piezas terminan bajo los recursos fijados. La geometría amplia de 45.000 vértices se rechaza limpiamente al rebasar el presupuesto existente de intermediarios, sin aumentar ese límite ni los de entrada/salida. Las mediciones no son una garantía absoluta de memoria o duración para cualquier entrada aceptada.

El aviso `SQLSTATE 42601` procede de `Backend/tests/test_projects_error_mapping.py::test_unrelated_sql_errors_remain_internal_errors`: el test construye intencionalmente `psycopg.errors.SyntaxError("invalid query")` y verifica que el mapper mantenga un HTTP 500. No ejecuta SQL ni toca PostGIS; el logger informa ese caso sintético. No se reprodujo una consulta mal formada ni se encontró un defecto de persistencia.

La validación visual, la API habitual y la integración temporal dejaron GIS y DSS operativos. No se reiniciaron los servicios habituales. El volumen `cretevalleygis_postgis_data` permaneció conectado e intacto; las pruebas integradas usaron únicamente tmpfs y una red interna desechable.

## Áreas compuestas

`Polygon` y `MultiPolygon` son geometrías de superficie bajo el mismo concepto funcional de área. La interfaz conserva el tipo GeoJSON real y representa una geometría compuesta con una sola identidad, nombre, selección, ficha y columna de criterios. Sus medidas geodésicas suman todos los componentes, descuentan los anillos interiores de la superficie y cuentan los vértices sin duplicar los cierres de anillo.

El análisis existente envía el `MultiPolygon` completo a `POST /api/analysis/jobs`. GDAL rasteriza la geometría completa con inclusión por centro de píxel; las zonas vacías entre componentes no participan en las estadísticas. La extensión conjunta sigue sujeta a los límites actuales de teselas y píxeles; si los componentes están demasiado separados, el backend rechaza la solicitud en vez de analizarlos como una superficie continua.

## Consulta GIS desde un Issue del DSS

Los Issues con alternativas geográficas muestran **View alternatives in GIS** en sus detalles activos, la evaluación y los detalles finalizados. GIS recibe únicamente el identificador del Issue en el parámetro dss_issue_id; la sesión se mantiene mediante la cookie HttpOnly del DSS y el backend valida acceso al Issue en cada consulta. El navegador no recibe JWT ni el token interno.

El endpoint GIS `/api/dss/issues/{issue_id}/alternatives` solicita al DSS el conjunto autorizado de referencias y recupera las geometrías de las publicaciones inmutables enlazadas por UUID de publicación y UUID de geometría. Solo devuelve las geometrías concretamente importadas al Issue, junto a sus valores objetivos congelados. En la pestaña **Alternativas** se pueden seleccionar, encuadrar y ocultar las geometrías; el mapa y el visor 3D permanecen en modo de solo lectura. Las alternativas manuales aparecen sin ubicación.

Cada alternativa geográfica ofrece **Ver detalles** para consultar la geometría publicada, cobertura, unidades, estadísticas zonales archivadas y procedencia, aunque el DSS no haya seleccionado esos criterios. **Ver modelo 3D** reutiliza un trabajo topográfico solo si el backend puede demostrar que su geometría y resultado coinciden con la publicación. Si no puede recuperarlo, el backend inicia el análisis bajo demanda exclusivamente sobre el GeoJSON inmutable vinculado al Issue. El visor reutiliza `IsolatedTerrainView`; su cabecera identifica el modelo recuperado del análisis publicado o la **visualización topográfica actual**, que no constituye evidencia histórica. Las capas ráster y las mallas no se archivan dentro de la publicación.

Los endpoints de detalle y modelo vuelven a comprobar el acceso al Issue mediante el DSS. No consultan el proyecto GIS privado original ni escriben sobre el Issue o los valores objetivos publicados. La preparación topográfica solo comienza cuando el usuario solicita el modelo 3D. Al volver se conserva la ventana DSS con el borrador de evaluación abierto. Este puente depende de la red privada local entre los backends y no está preparado para exposición pública.


## Catálogo de capas e imágenes satelitales

El panel **Capas** separa los seis mapas base mutuamente excluyentes de las capas visuales independientes (imágenes satelitales, observación NASA y topografía) y de la información geográfica vectorial. Cada capa compatible tiene control de visibilidad y opacidad; **Capas activas** permite cambiar el orden (de abajo arriba) con arrastre o flechas. Las geometrías del usuario y las alternativas permanecen por encima de las capas cartográficas. En modo 3D se mantienen los controles de imágenes compatibles con el visor de terreno.

NASA VIIRS y MODIS son capas de observación superpuestas, independientes del mapa base. El visor consulta los dominios temporales oficiales de GIBS mediante `DescribeDomains`, mantiene en caché las fechas disponibles y permite elegir una fecha, avanzar o retroceder entre fechas publicadas, o volver a la última disponible. La fecha se usa explícitamente en las peticiones; no se mezclan días ni se rellenan huecos. Nubosidad, cobertura orbital y procesamiento pendiente pueden dejar áreas sin imagen. Si el catálogo o las teselas fallan, el mapa base y las demás herramientas continúan disponibles.

En modo automático, **última publicada** y **fecha visualizada** son distintas: se comprueba la cobertura de la vista con la máscara Data/NoData oficial y, si la fecha más reciente no tiene observaciones, se retrocede como máximo siete fechas publicadas. El muestreo se limita al centro y hasta cuatro esquinas visibles (o del modelo aislado); los resultados se guardan en caché y las solicitudes antiguas se cancelan al cambiar producto, fecha o zona. La búsqueda distingue una zona sin observaciones de una respuesta temporalmente fallida. La máscara oficial solo está publicada para MODIS Terra y MODIS Aqua entre los productos GIBS integrados; VIIRS Suomi NPP y NOAA-20/21 se muestran como **cobertura sin verificar** y no se infiere su validez a partir de HTTP 200 ni de píxeles oscuros. Las máscaras eliminan únicamente los píxeles que NASA marca como NoData, incluidos huecos parciales, y dejan visible el mapa base inferior. En 2D, terreno 3D general y 3D aislado se aplica la misma máscara a cada tesela; la fecha manual permanece aunque no tenga cobertura. Véase el registro de [DEMO.02.FIX.NASA](DEMO.02.FIX.NASA.md).

| Producto | Cobertura y resolución nominal | Uso en este visor |
| --- | --- | --- |
| EOxCloudless Sentinel-2 2024 | Mundial; RGB nominal 10 m, zoom Web Mercator hasta 14 | Mosaico anual de referencia para acercamientos; solo visual; CC BY-NC-SA 4.0, uso no comercial |
| PNOA Máxima Actualidad | España; el servicio combina Sentinel-2 a escalas pequeñas y ortofoto aérea a escalas grandes, nivel WMTS 19 | Resolución, fecha y cobertura varían por zona y hoja; solo visual desde este servicio WMS |
| NASA VIIRS Suomi NPP Corrected Reflectance True Color | Mundial; banda I de aproximadamente 375 m al nadir | Color real diario para contexto visual, no análisis espectral |
| NASA MODIS Terra Corrected Reflectance True Color | Mundial; aproximadamente 250 m | Compuesto diario de resolución más generalizada, solo visual |

EOxCloudless ofrece visualización global RGB sin credenciales mediante WMTS/teselas, con 10 m nominales y zoom hasta 14. La capa integrada es el mosaico 2024, gratuito bajo CC BY-NC-SA 4.0 para educación, investigación académica y otros usos no comerciales, con atribución visible y cláusula ShareAlike; el endpoint público no ofrece SLA y aplica uso razonable. No se seleccionaron los mosaicos posteriores, ya que esa licencia no permite uso comercial sin licencia adicional. La fuente oficial detalla [resolución y niveles](https://cloudless.eox.at/products/viewing), [licencia 2024 y atribución](https://cloudless.eox.at/license-non-commercial), [servicio WMTS](https://cloudless.eox.at/documentation/usage) y [fiabilidad/condiciones del endpoint](https://cloudless.eox.at/documentation/faq). GIBS añade una vista diaria generalizada. No se emplean teselas de pago ni se añade un proxy abierto a URLs arbitrarias.

En modo automático, el visor usa PNOA cuando la vista está dentro de España y a una escala suficientemente cercana; en otras ubicaciones o escalas usa el mosaico EOx global. El usuario puede fijar manualmente una fuente. El servicio PNOA Máxima Actualidad ofrece Sentinel-2 a escalas menores de 1:70.000 y ortofotos PNOA más actuales a escalas mayores; la resolución y fecha cambian por zona y su catálogo publica mosaicos de 15 y 25 cm GSD donde están disponibles. El servicio de visualización es solo RGB: para análisis futuros hay que recuperar los productos georreferenciados originales y sus metadatos, no medir sobre la imagen renderizada. El visor muestra la fuente efectiva, la resolución declarada, el estado y el crédito. La atribución de PNOA se representa como **PNOA Máxima Actualidad · CC BY 4.0 scne.es**.

La capa de alta resolución puede activarse tanto en 2D como en el terreno 3D general. La fuente satelital mundial es un mosaico anual visual; las imágenes NASA son observaciones diarias visuales. No se han añadido composiciones multidiarias porque ocultarían cambios temporales y podrían disimular huecos. El catálogo y las capas sobreviven a errores de fuente de forma independiente.

No se integra la ortofotografía del Catastro griego: su página oficial ofrece cobertura de Grecia, con 20 cm en áreas urbanas y 50 cm en otras zonas, pero declara que la política de uso sigue pendiente y prohíbe mientras tanto el uso o explotación comercial. La Infraestructura de Datos Espaciales de Creta anuncia servicios WMS/WMTS/WCS/WFS/FIS y productos Sentinel; todavía no se integra porque la página no identifica un endpoint público de imágenes con condiciones y cobertura de producto suficientemente claras. Ambas se documentan como candidatas para evaluación posterior, no como fuentes disponibles en el visor.

El catálogo de código `CARTOGRAPHIC_SOURCE_CATALOG` diferencia mapas base, overlays y fuentes analíticas, y registra proveedor, cobertura, resolución, periodo, licencia, atribución, disponibilidad y capacidades. Incluye Sentinel-2 L2A como fuente analítica futura: la colección abierta de COG/STAC de AWS Earth Search proporciona bandas georreferenciadas; las bandas B02/B03/B04/B08 tienen 10 m, varias bandas red-edge y SWIR 20 m y otras 60 m. No se conecta ni se descarga esa colección desde esta aplicación todavía. Para cálculos como NDVI deben usarse bandas de reflectancia originales y metadatos de escena, nunca el mosaico RGB renderizado de GIBS. El catálogo puede incorporar gradualmente fuentes de radiación, viento, usos del suelo, vegetación, espacios protegidos, redes, demografía y riesgos sin convertirlo en un sistema de plugins.

Las imágenes satelitales, NASA y Natural Earth también se pueden activar como texturas actuales sobre el visor 3D aislado. La malla de textura reutiliza las variantes **Alternativa aislada** y **Con entorno** y se genera sobre sus triángulos ya recortados: sigue Polygon/MultiPolygon, huecos, componentes y NoData, y no cambia alturas, geometría, curvas ni estadísticas. Los UV se calculan transformando cada muestra de la cuadrícula desde el CRS UTM del modelo a EPSG:3857; solo se admiten CRS UTM EPSG:326xx, 327xx y 258xx en esta versión. Los mosaicos XYZ se limitan a 16 teselas y el caché del navegador a cuatro imágenes; las texturas no se descargan masivamente ni se archivan como evidencia. Si una fecha NASA tiene cobertura parcial, las teselas disponibles se conservan y los huecos quedan transparentes; si no responde ninguna, el visor conserva la textura anterior e indica el error, sin completar huecos ni mezclar fechas. La capa PNOA se obtiene como una solicitud WMS acotada; si el servicio impide lectura CORS desde el navegador, el visor conserva cualquier textura previa y comunica el error.

El control automático de imágenes escoge PNOA dentro de su cobertura aproximada en España desde zoom 13 y lo conserva hasta zoom 12,4; fuera de ella utiliza Sentinel-2 Cloudless. Al superar el máximo de zoom nativo se amplía la última tesela disponible, sin aumentar la resolución real. El cambio de proveedor mantiene la textura anterior hasta que la nueva carga y comunica fallos sin ocultar el mapa.

Esri World Imagery y MapTiler Satellite se evaluaron, pero no se habilitan: sus servicios oficiales requieren token/clave y contemplan cuotas o consumo sujeto a condiciones comerciales. OpenAerialMap ofrece escenas irregulares cuya cobertura, fecha y licencia deben verificarse por activo; no es una fuente mundial uniforme. Las ortofotos griegas y regionales se mantienen como candidatas, pendientes de términos de reutilización y endpoints por producto. Ver [TERCEROS.md](../TERCEROS.md) para fuentes y condiciones. La textura del visor es una visualización actual y nunca sustituye bandas Sentinel-2 L2A, productos PNOA descargables u otras fuentes georreferenciadas originales para futuros cálculos.

## GEO.4 — Consolidación y validación integral de operaciones geométricas

GEO.4 consolida los flujos existentes sin añadir operaciones ni cambiar límites. El punto de partida local de esta revisión fue feat/gis-dss-integration en 4a79dffdd5851c235c730877579330add3346a67. La matriz distingue la cobertura automatizada y visual de un flujo integral con persistencia.

### Matriz consolidada

| Operación | Entradas y semántica vigente | Contrato y límites relevantes | Estado GEO.4 |
| --- | --- | --- | --- |
| Unión, intersección y diferencia binarias | Dos Polygon/MultiPolygon; diferencia = A menos B. Operación vectorial en EPSG:3857. | POST /api/geometry/overlay requiere geometry_a y geometry_b; no aplica límites de buffer o raster. Se mantienen los presupuestos vectoriales, validación 2D finita, dominio Web Mercator y restricciones de antimeridiano. | **Aprobada**: tres previews visuales y respuesta binaria autenticada 200 cubierta por integración anterior. **No ejecutada**: repetir transporte y guardar/recargar el resultado en GEO.4. |
| Unión múltiple | Lista de superficies; se admiten entre 2 y 20. | POST /api/geometry/overlay/multiple; límites vectoriales y respuesta compatibles con persistencia. | **Aprobada**: pruebas existentes de selección/contrato. **No ejecutada**: HTTP inválido adicional, cadena visual y persistencia derivada. |
| Intersección múltiple | Intersección acumulada de 2–20 superficies. | Mismo endpoint múltiple; validación por operación, geometrías y cardinalidad. | **Aprobada**: pruebas existentes de contrato y lógica. **No ejecutada**: cadena visual/persistente en GEO.4. |
| Diferencia múltiple | Primera superficie menos la unión de las restantes. | Mismo endpoint múltiple; presupuestos intermedios existentes, sin heredar topes métricos de buffer ni de raster. | **Aprobada**: pruebas de selección y diferencia binaria visual. **No ejecutada**: cadena múltiple con persistencia. |
| Diferencia simétrica | Dos superficies; conserva las partes no compartidas. | Endpoint múltiple, exactamente 2 geometrías para symmetric_difference. | **Aprobada**: preview visual con dos superficies QA y cardinalidad incorrecta rechazada en integración previa. **No ejecutada**: test HTTP adicional. |
| Buffer exterior | Point, LineString, Polygon y MultiPolygon; CRS métrico local. | Máximo 10.000 posiciones de entrada, distancia de 50 km, extensión geográfica de 4° y extensión métrica de salida de 500 km; resultado sujeto al límite de persistencia. | **Aprobada**: 4 pruebas frontend. **No ejecutada**: cadena visual de buffers en esta revisión. |
| Buffer interior | Solo Polygon/MultiPolygon; puede reducir, separar o eliminar componentes. | Mismo CRS y presupuestos específicos de buffer; una desaparición se comunica sin inventar una superficie. | **Aprobada**: suite de buffer. **No ejecutada**: verificación visual de cada resultado topológico. |
| Envolvente convexa | Una o varias geometrías de punto, línea o superficie; resultados degenerados no se convierten artificialmente en áreas. | De 1 a 20 entradas y 100.000 vértices agregados; la superficie final respeta persistencia. | **Aprobada**: preview visual y suite automatizada de operaciones. **No ejecutada**: combinaciones degeneradas visuales. |
| Simplificación | Polygon y MultiPolygon, incluidos componentes simples y múltiples; tolerancia en metros proyectados de EPSG:3857. | Tolerancia máxima de 50.000 m; se preserva validez y topología según el motor existente. Sin reducción no se permite añadir un duplicado. | **Aprobada**: 5 pruebas automatizadas; preview de 5 vértices indicó «Sin reducción» y dejó Añadir deshabilitado. **No ejecutada**: inspección visual de huecos y ambos tipos MultiPolygon. |
| División de superficies | Polígonos, cortes simples, múltiples, cruzados/cerrados, huecos y MultiPolygon según el contrato vigente. | Se conservan máximos aprobados: 20 cortes, 10.000 vértices de corte, 100.000 vértices intermedios, 100 piezas, 50.000 posiciones y 6 MiB agregados entre todas las piezas; cada pieza también debe cumplir sus límites individuales de persistencia (50.000 posiciones y 6 MiB). No se relajaron tolerancias ni presupuestos. | **Aprobada**: pruebas 7/9/4 y regresión de inserción parcial; GEO.3D.4 documenta vistas previas y lotes. **No ejecutada**: cadena guardar/recargar en GEO.4. |

Para overlays, el contrato vectorial existente conserva los límites de entrada (50.000 vértices y 6 MiB por geometría; 100.000 vértices agregados/intermedios), cuerpo HTTP de 8 MiB y compatibilidad de salida con persistencia (50.000 vértices y 6 MiB). La división mantiene su propio presupuesto intermedio. Ninguno se amplió. Los presupuestos de buffer y los límites de teselas/píxeles raster siguen siendo independientes. Las salidas son geometrías nuevas; la operación no modifica operandos.

### Ciclo de vida y correcciones localizadas

- **Cierre del panel y cambio de pestaña — reproducido y corregido.** Una vista previa de overlay permanecía en el mapa después de cerrar y volver a abrir Capas. closeLayerPanel y el cambio a una pestaña incompatible ahora vacían el origen de vista previa y cierran el panel de operaciones. En el navegador se repitió el flujo después del cambio: el overlay ya no reapareció. Las vistas previas de buffer y operaciones sincronizan referencias de geometrías antes del siguiente pintado mediante useLayoutEffect.
- **Solicitud previa y selección inválida — endurecimiento preventivo, sin reproducción por el flujo normal.** Los controles ordinarios están deshabilitados durante una solicitud, por lo que no se obtuvo una reproducción visual. La nueva ruta de invalidación incrementa el token, aborta la petición activa y borra su referencia en las salidas inválidas; la regresión del helper confirma que una respuesta con token anterior deja de ser vigente. Esto es una prueba de helper, no una prueba integrada de React/OpenLayers.
- **Inserción parcial de piezas — fallo controlado reproducido y corregido.** Si VectorSource.addFeatures agrega parcialmente y falla, ahora se limpian features, resultado e identidad, se oculta la capa y no se publica el resultado; la geometría fuente y los cortes quedan disponibles para reintentar. La regresión fuerza ese fallo y verifica rollback y ausencia de publicación.
- La identidad de las operaciones incluye proyecto o espacio temporal, sesión/generación y contexto Issue. La revisión de rutas confirma invalidación ante operandos/parámetros cambiados, pestañas incompatibles y cierre. No se hizo un cambio real de usuario ni de proyecto durante una petición activa en la sesión habitual.

**Cierre explícito de pendientes GEO.2/GEO.2.2:** preview al cerrar el panel y al cambiar a pestaña incompatible, **Aprobado visualmente**; cambio de operación/operandos en selecciones ordinarias, **Aprobado por pruebas existentes de helper/selección**, sin cubrir todas las transiciones React/OpenLayers; edición o eliminación de operando con preview, **No ejecutado**; edición/eliminación mientras la solicitud está activa, **No ejecutado visualmente** (respuesta anterior protegida por prueba de helper, no integración de hook); cambio de proyecto con preview, **No ejecutado**; cambio de proyecto durante solicitud, **No ejecutado**; binario autenticado 200, **Aprobado en integración anterior**; operandos binarios ausentes, lista múltiple ausente/corta, simétrica con cardinalidad errónea y 401/403 de la ruta binaria, **No ejecutados** en el test nuevo. La sintaxis de dicho test sí quedó **Aprobada**. No hay un resultado fallido conocido; los escenarios pendientes se mantienen como no ejecutados, no como defectos.

### Pruebas y validación GEO.4

**Frontend GIS ejecutado:** test:geometry-operations 10/10; test:geometry-split-result 9/9; test:geometry-split 7/7; test:geometry-buffer 4/4; test:geometry-simplification 5/5; test:geometry-split-request 4/4; persistencia, sesión compartida, análisis persistentes, criterios, comparaciones, preferencias, modelo de terreno, curvas globales, proyección de coordenadas, imágenes de alta resolución y NASA GIBS aprobados. npm run typecheck y npm run build aprobados; Vite conserva su aviso habitual de chunks mayores de 500 kB.

El test nuevo de integración test_binary_overlay_http_contract_requires_named_operands_and_authentication cubre operandos binarios ausentes, lista múltiple ausente/corta, cardinalidad errónea de diferencia simétrica, autenticación y origen. Su sintaxis Python pasó el análisis AST; el test **no se ejecutó**. La suite backend y la integración HTTP/PostGIS no se repitieron en GEO.4: el acceso a /var/run/docker.sock fue denegado y el Python del host no tiene FastAPI. No se eludió esa restricción ni se instalaron dependencias. La integración desechable previa de GEO.3D.4 (19/19) y la suite backend previa (216 ejecutadas, 32 omitidas) son evidencia histórica, no resultado de este test añadido. Los errores 503 del motor, y el nuevo contrato 401/403 específico del endpoint binario, quedan **no ejecutados en esta sesión**.

**Validación visual real:** en el navegador GIS autenticado, dentro del proyecto sintético Proyecto QA integración DSS-GIS 20261201, se previsualizaron unión (≈9.006,54 km²), intersección (≈1.112,91 km²), diferencia (≈3.956,48 km²), diferencia simétrica (2 polígonos, ≈7.893,63 km²) y envolvente convexa (≈10.329,85 km²). La simplificación sin reducción dejó deshabilitado Añadir. Se validó que cerrar/reabrir Capas y cambiar a Capas/volver a Áreas retiraba la vista previa. No se guardó ni confirmó ninguna operación.

No se completaron los flujos A/B/C de GEO.4 hasta persistencia: no se modificó ni eliminó un operando mientras había una vista previa o solicitud activa, ni se cambió de proyecto durante una solicitud; no se ejecutó la cadena buffer–overlay–persistencia, la persistencia/recuperación de un resultado derivado, un análisis raster derivado o la conversión a alternativa DSS. El proyecto QA informado en el servidor continúa con 0 geometrías guardadas. Se dibujaron dos polígonos sintéticos locales (Área 1 y Área 2) que siguen **Sin guardar**; no se confirmó guardar ni eliminar. Las cinco geometrías locales sintéticas de la sesión GEO.3D.4 anterior dejaron de mostrarse al reiniciarse la vista por hot reload; no se guardaron ni se ejecutó una eliminación. No se tocó dato de trabajo.

### Seguridad, servicios y límites de validación

GIS y DSS permanecieron accesibles en sus pestañas habituales; DSS no tuvo cambios de código. No se reiniciaron servicios. La denegación de Docker impidió inspeccionar contenedores, backend/OpenAPI activos, hash desplegado o volumen PostGIS; por eso no se afirma correspondencia de despliegue. El navegador integrado no permitió cambiar el viewport: la comprobación visual se hizo a 2.128 × 944. MultiPolygon con huecos se encuentra cubierto por pruebas existentes, pero no se inspeccionó visualmente en GEO.4. Las transiciones reales de expiración/cambio de sesión no se hicieron sobre la sesión vigente. La regresión de transporte HTTP añadida queda pendiente de un runner de integración autorizado.

No se usaron bases, volúmenes, publicaciones, alternativas manuales ni credenciales habituales. DrawingToolbar.tsx permanece como cambio local ajeno y no forma parte de GEO.4. No se modificaron límites, motor GEOS, DSS ni Decision Plugins. El cambio queda preparado exclusivamente para revisión en feat/gis-dss-integration; no se fusiona con main ni se inicia 04C.

## GEO.4.1 — Cierre de validaciones pendientes del bloque geométrico

### Contratos y validación HTTP

La revisión del límite de división corrige la descripción de GEO.4: el resultado completo permite **50.000 posiciones agregadas entre todas las piezas y 6 MiB de JSON de respuesta agregado**. Además, cada pieza debe seguir cumpliendo individualmente el contrato de persistencia GIS de hasta 50.000 posiciones y 6 MiB de GeoJSON. No cambió ningún límite de código.

El acceso ordinario al socket de Docker estaba bloqueado. Se solicitó y obtuvo acceso mediante el mecanismo autorizado de Codex; `docker ps` permitió inspeccionar los servicios locales y levantar una red de prueba interna. Contra PostGIS en `tmpfs` se ejecutó `test_binary_overlay_http_contract_requires_named_operands_and_authentication` y toda `test_projects_api_integration.py`: **20/20 aprobadas**. La cobertura confirma overlay binario autenticado con 200; falta de cada operando nombrado; falta de la lista múltiple; cardinalidad inválida; diferencia simétrica con cardinalidad no válida; 401/403; y errores sanitizados. No se encontró un defecto del contrato ni una expectativa incorrecta del test.

### Cambios de contexto

En el navegador real, con polígonos sintéticos sin guardar en el proyecto QA:

- Al editar un operando durante una previsualización, desaparecieron el resultado y su tarjeta; el área del operando se actualizó de 5.050,06 a 5.412,56 km².
- Al eliminar un operando, desapareció la vista previa, se indicó que faltaban exclusiones y la generación quedó deshabilitada.
- Con una vista previa activa se cambió a `Issue 1`, sin geometrías guardadas. Se descartó la geometría local de prueba; el nuevo proyecto mostró 0 elementos y ninguna vista previa anterior. Después se volvió al proyecto QA vacío.
- Tras invalidar, la interfaz ya no ofrecía **Añadir área** ni una confirmación activa; no se envió ninguna geometría.

No se hizo una respuesta HTTP controlada durante una solicitud activa: el navegador integrado no ofrece interceptación de red. La prueba `test:geometry-operations` pasó **10/10**; comprueba identidad ante cambio de operación, orden, revisión, borrado y contexto, descarta respuestas tardías y verifica la cancelación/token de la solicitud. La revisión de `useGeometryOperations` y `GeometryOperationsPanel` confirma las mismas guardas antes de mostrar o confirmar. Esto es prueba de helper y revisión de código, no una prueba React con respuesta retenida.

### Geometría derivada e integración GIS–DSS

En un stack completamente desechable de PostGIS y Mongo (ambas bases en `tmpfs`, red interna, sin puertos publicados, secretos efímeros y sin correo saliente) pasaron la prueba `dssGisWorkflow.integration.test.js` y una variante de validación temporal: **2/2**. La variante intersectó dos superficies sintéticas mediante el endpoint binario, guardó la salida en el primer proyecto, la recuperó y comparó el GeoJSON; luego la incorporó como alternativa geográfica a un Issue sintético. Se verificaron el GeoJSON congelado, el `geometryId`, el nombre de origen, la publicación asociada y la alternativa proveniente del segundo proyecto. El criterio `geometry-area-ha` devolvió un área positiva disponible en las unidades declaradas.

No había rásteres de prueba (`.tif`, `.vrt` u otros) ni una región de terreno configurada en el stack efímero. Por tanto no se ejecutó análisis raster. La variante no seleccionó elevación ni otro criterio incompleto. La prueba oficial conserva su cobertura de que la elevación sin análisis se devuelve como `pending` y `null`, no como una métrica inventada.

### Entorno y datos

Se retiraron los contenedores, la red y la imagen temporal; el PostGIS de prueba y Mongo estaban respaldados solo por `tmpfs`. Al cerrar, los contenedores habituales de GIS backend y PostGIS figuraban saludables; frontend GIS, QGIS Server y backend/frontend DSS seguían activos. No se reinició ningún servicio. No se tocaron sus bases o volúmenes, datos de trabajo, publicaciones históricas, alternativas manuales, Decision Plugins, secretos ni `.env`. El proyecto QA habitual quedó activo y con 0 elementos guardados. `DrawingToolbar.tsx` permanece intacto y excluido.

Las únicas limitaciones son la falta de una prueba de transporte retenido durante una solicitud activa y de análisis raster sin datos de terreno de prueba. No se reprodujo ningún defecto de producto que requiera cambios de código. GEO.4.1 queda listo para revisión externa; no se fusiona con `main` ni se inicia 04C.

## 04C.1A — Adquisición verificable de productos solares

### Checkpoint y alcance

GIS continúa en `feat/gis-dss-integration` en `57453a5710a7ab40cf390a857774ec2f81c00a2d`; DSS, en `68c9e71e37d12a91689b8763ed1a18f62ac7a09e`. Ambos SHA se compararon con `origin` antes del trabajo. El único cambio local previo es `Frontend/src/components/DrawingToolbar.tsx`; quedó intacto y fuera de los commits de este hito.

Se adoptaron como fuentes iniciales los productos GeoTIFF estáticos de PVGIS 6. No se usa su API beta. Las distribuciones oficiales son [irradiación anual media 2014–2024](https://research-data.ec.europa.eu/records/ebmfe-9a666) y [rendimiento fotovoltaico anual medio 2014–2024](https://research-data.ec.europa.eu/records/cmh3g-1mt79), agrupadas bajo el [registro geoespacial PVGIS 6 del JRC](https://data.jrc.ec.europa.eu/dataset/131b88ed-74b7-4ceb-81da-b48b49a47ce1).

### Descargas y checksums

Los dos ZIP se descargaron desde HTTPS oficial y se compararon con tamaño y MD5 publicado por el repositorio. El SHA-256 indicado es una huella calculada localmente y fijada tras revisar el archivo; **no** es un checksum publicado por el JRC.

| Producto y archivo | Bytes | MD5 publicado por JRC | SHA-256 local revisado |
| --- | ---: | --- | --- |
| Irradiación: `PVGIS6_average_annual_irradiation_2014_2024.zip` | 24.572.126 | `436b639777be3672392216c7a2c20fd7` | `8e149e97d9f9277703d6a8b2f7cd9352b0c5fa44cada26fe11cb276cebda8e79` |
| Rendimiento: `PVGIS6_average_annual_energy_yield_2014_2024.zip` | 24.698.352 | `f61420d54a1d059174c59a4e262a6354` | `390464a3403b09834ba0a46c28b5b808075df27a95f93f54a8426e3177d0472f` |

Total descargado: **49.270.478 bytes** (46,99 MiB), frente al máximo de 100 MiB. Los registros identifican las distribuciones como versión 1.0.0 y CC BY 4.0, con acceso público y sin autenticación. La atribución indicada por PVGIS es `PVGIS © European Communities, 2001-2026`. La ficha de rendimiento describe kWh/kWp y especifica el modelo fotovoltaico de silicio cristalino PVGIS 2025 con pérdidas del sistema del 14 %.

Cada ZIP contiene exactamente cuatro GeoTIFF —plano horizontal y plano de inclinación óptima para ERA5 y SARAH3—, sin archivos adicionales. Los ocho TIFF se extrajeron y validaron mediante CRC. Su tamaño total extraído es **178.334.976 bytes**. Las copias COG preparadas ocupan **52.689.411 bytes**; extracción más preparación suma **231.024.387 bytes**, frente al máximo de 512 MiB. Se verificó espacio disponible antes del procesamiento. Los ZIP y rásteres no se añadieron a Git.

### Metadatos GDAL verificados

La inspección se ejecutó con GDAL 3.8.4 en la imagen QGIS existente. Los ocho archivos son GeoTIFF de banda única Float32, EPSG:4326, georreferenciación norte-arriba, `AREA_OR_POINT=Area`, NoData `-9999` y máscara derivada de NoData. No hay escala ni offset. La banda contiene valores numéricos originales; no es una imagen RGB.

| Fuente | Dimensiones | Resolución nativa comprobada | Extensión del archivo | Bloques originales | Compresión / overviews |
| --- | ---: | ---: | --- | ---: | --- |
| ERA5 | 3600 × 1325 | 0,1° × 0,1° | lon −180…180°, lat −57,5…75° | 3600 × 1 | sin compresión; 0 |
| SARAH3 | 2600 × 2450 | 0,05° × 0,05° | lon −65…65°, lat −57,5…65° | 2600 × 1 | sin compresión; 0 |

En todos los TIFF de irradiación, `UNIT` es `kWh/m²/year`; la ficha del JRC expresa el producto como kWh/m² y lo titula promedio anual 2014–2024. Las dos variantes de nombre `horizontal` tienen además `DESCRIPTION=Average annual global inclined irradiance (updated)`, que contradice su plano horizontal en la ficha y el nombre del archivo. Los productos de inclinación óptima comparten la misma descripción genérica. La identidad del plano del manifiesto se toma del subconjunto nombrado en la distribución, y ambas discrepancias se guardan como advertencias.

En los TIFF de rendimiento, `UNIT` es `kWh/year`; el registro oficial de la distribución dice kWh/kWp. También se conserva esta discrepancia en el manifiesto. El producto está descrito por el JRC como rendimiento fotovoltaico específico; las muestras no se multiplican por superficie, no se convierten y no alimentan criterios. Se debe resolver la diferencia entre unidad del catálogo y etiqueta TIFF antes de habilitar análisis DSS.

El registro general del dataset presenta cobertura temporal 2013–2024; el nombre y la descripción de ambas distribuciones descargables indican 2014–2024. Los manifiestos conservan el período de la distribución y esta diferencia de metadatos queda registrada para seguimiento.

### Cobertura observada y muestras

Se comprobó extensión, máscara y valor de píxel en Jaén, Creta, Marruecos, Chile, Australia, Indonesia, Canadá y un punto marítimo. Los mismos patrones se observaron en el plano horizontal y en la inclinación óptima de ambas variables:

| Puntos de prueba | ERA5 | SARAH3 |
| --- | --- | --- |
| Jaén, Creta y Marrakech | Dentro de extensión; píxel válido | Dentro de extensión; píxel válido |
| Santiago, Sídney, Yakarta y Ottawa | Dentro de extensión; píxel válido | Fuera de la extensión −65…65° lon / −57,5…65° lat |
| Mar Mediterráneo, 27°E 35°N | Dentro de extensión; NoData | Dentro de extensión; NoData |

La extensión ERA5 es global en longitud, con límites latitudinales 75°N y 57,5°S, y no contiene valores válidos en todos los puntos marinos. No se ha asumido cobertura efectiva por el nombre del producto ni por su caja envolvente. SARAH3 es la fuente de mayor resolución regional y no cubre los puntos fuera de su caja. No se rellena con ERA5 ningún NoData de SARAH3.

Valores Float32 de las variantes horizontales en puntos terrestres; se lee la celda que contiene cada coordenada:

| Lugar | Irradiación ERA5, etiqueta `kWh/m²/year` | Irradiación SARAH3, etiqueta `kWh/m²/year` | Rendimiento ERA5, catálogo `kWh/kWp` / etiqueta `kWh/year` | Rendimiento SARAH3, catálogo `kWh/kWp` / etiqueta `kWh/year` |
| --- | ---: | ---: | ---: | ---: |
| Jaén | 1833,9095 | 1892,6124 | 1446,5975 | 1496,0065 |
| Creta | 1894,6581 | 1730,8131 | 1516,5684 | 1394,6785 |
| Marrakech | 2048,2056 | 2094,0093 | 1599,0039 | 1637,6779 |
| Santiago | 2093,3809 | fuera de extensión | 1658,9042 | fuera de extensión |
| Sídney | 1690,5015 | fuera de extensión | 1350,9727 | fuera de extensión |
| Yakarta | 1906,5149 | fuera de extensión | 1496,1785 | fuera de extensión |
| Ottawa | 1347,0878 | fuera de extensión | 1094,6957 | fuera de extensión |

Todas las celdas del punto marítimo devuelven NoData `-9999`. Se probaron pares de coordenadas a ambos lados de los entornos fronterizos España–Francia y Ceuta–norte de Marruecos; ambos pares tuvieron valores válidos en las cuatro variantes examinadas. Son muestras de puntos y no una prueba exhaustiva de límites políticos ni de continuidad de todos los píxeles de frontera.

Para cada uno de los ocho TIFF se calcularon mínimo, máximo, media y desviación estándar poblacional en una ventana **64 × 64 cerca de Creta**, no sobre todo el planeta. Los manifiestos conservan el recuento válido y esas estadísticas acotadas junto con las ocho coordenadas de cobertura. Ninguna muestra es un criterio, ni se afirma representatividad parcelaria: las celdas ERA5 son de 0,1° y SARAH3 de 0,05°.

| Producto / fuente / plano | n válido | Mínimo | Media | Máximo | Desv. estándar poblacional |
| --- | ---: | ---: | ---: | ---: | ---: |
| Irradiación / ERA5 / horizontal | 1.930 | 1468,192 | 1860,655 | 2088,176 | 91,172 |
| Irradiación / SARAH3 / horizontal | 1.876 | 1284,750 | 1885,311 | 1989,899 | 59,462 |
| Irradiación / ERA5 / inclinación óptima | 1.930 | 1602,361 | 2121,842 | 2333,584 | 98,008 |
| Irradiación / SARAH3 / inclinación óptima | 1.876 | 1284,750 | 2099,995 | 2233,891 | 84,252 |
| Rendimiento / ERA5 / horizontal | 1.930 | 1180,998 | 1494,133 | 1663,571 | 76,535 |
| Rendimiento / SARAH3 / horizontal | 1.876 | 1040,085 | 1524,020 | 1601,473 | 48,351 |
| Rendimiento / ERA5 / inclinación óptima | 1.930 | 1281,318 | 1714,875 | 1870,875 | 84,699 |
| Rendimiento / SARAH3 / inclinación óptima | 1.876 | 1040,085 | 1702,665 | 1804,149 | 70,707 |

Los estadísticos de rendimiento son valores raster sin conversión; su lectura analítica conserva la discrepancia indicada entre la unidad de catálogo y la etiqueta GeoTIFF.

Las huellas de los TIFF originales y sus COG de prueba son:

| Archivo base / fuente / plano | Original bytes y SHA-256 | COG bytes y SHA-256 |
| --- | --- | --- |
| Irradiación / ERA5 / horizontal | 19.088.504 · `4782c7be5d037cc58a1dbd6af0aaae9b2588a6859bfc5426d621a8cea83ee3f7` | 5.653.767 · `6dc5df485f2a9fa58c5c8b6c4f0bee90e2715a52d3b697b27fda66aa62d2fa78` |
| Irradiación / SARAH3 / horizontal | 25.495.254 · `a9a17a528eb087fb907eb3025169e75b4d2a52b9ab72a8c8de986b4d387b2b7b` | 7.280.994 · `7e5d481da05830e4bd80be644083a2a0e3760d5fae96a4cd3fcf9be16e6a766a` |
| Irradiación / ERA5 / inclinación óptima | 19.088.504 · `a66685380d19003abf48e190c40f9285202870373fa64cfd0c6a56265f14a585` | 5.947.718 · `222d282590c5701609e6a510ee43d49e811513b3273be88ed5c3373eb5212ccc` |
| Irradiación / SARAH3 / inclinación óptima | 25.495.254 · `42d04bfa9326963650c3bbe24f0a1853f5a25e4f0139715d6e03d0e7b9534bcc` | 7.311.668 · `7728050771ee746f4bc597f38d8323cbfc30cf477233fb38fdfa1296e4182a2e` |
| Rendimiento / ERA5 / horizontal | 19.088.490 · `0a23b62021d4d4b7d3f47afd221c900ce9a833cc48c82653d55b82696c9d9d97` | 5.824.913 · `5663dd55d849f6f9cc64bedd2c3e19e5cb2659ee1786fbe8bab8e765b2f4cd43` |
| Rendimiento / SARAH3 / horizontal | 25.495.240 · `1ff36762fd3733d86a078527c99538cf09ffedbd5f8414d4f2ba0a79cd157571` | 7.306.652 · `dc05c6648ec3a69aa648f5ce6483835e48413e9c07e7327ac14632abde84e9d2` |
| Rendimiento / ERA5 / inclinación óptima | 19.088.490 · `0e1ff947a63fa26f30e2592de063b44b895ef1ccd706470bb4d8b43fb87a97dc` | 5.993.660 · `e4d6da6f7cb50649a2a26ffc07109ac14776f7c47451e797b829f5724d16c8ed` |
| Rendimiento / SARAH3 / inclinación óptima | 25.495.240 · `fb2d6476b26233391b8cbefbab10ba7e9254fe270743a8dd9b2e737a61bf0b9f` | 7.370.039 · `4af856f3b5a99f31e9d843006ba5c8a716e8352cce1f7c75ec22ec54114ec2f5` |

### Preparación y mecanismo reproducible

La fuente original no se modifica. En una prueba temporal se generaron COG locales con GDAL: DEFLATE, predictor Float32, bloques 512 × 512 y tres niveles de overviews. Las ocho salidas son reconocidas con `LAYOUT=COG`; se compararon **todos los valores nativos por bloques**, NoData, CRS, geotransformación, dimensiones y número de bandas. Los valores nativos resultaron exactamente iguales. Las overviews se destinan a representación cartográfica; las estadísticas zonales futuras deben leer los originales o la resolución nativa del COG.

El script [acquire_solar_products.py](../QGIS/scripts/acquire_solar_products.py) expone un catálogo fijo de los dos paquetes, usa solo HTTPS del repositorio oficial, limita la adquisición a 100 MiB y cada transferencia a 180 segundos, valida HTTP, Content-Length cuando existe, MD5 oficial, SHA-256 local y ZIP. Una descarga incompleta queda en `.part`; se reanuda con `Range` solo si el servidor confirma el `Content-Range`, y se reinicia desde cero si el servidor ignora ese encabezado. Los bytes de un `.part` previo cuentan para el presupuesto. El ZIP validado se renombra atómicamente; el directorio de producto se publica mediante el renombrado atómico de staging. Solo extrae los cuatro nombres esperados, rechaza traversal, enlaces simbólicos, duplicados y tamaños distintos, prepara COG, verifica equivalencia numérica y escribe manifiesto atómico. Una instalación versionada válida se reutiliza sin descargarla; una instalación con checksum o manifiesto incorrecto detiene el proceso para preservar datos. La identidad estable usa producto, versión de dataset, fuente, variable, plano y período; no el momento de descarga.

La estructura propuesta para el volumen, aún no creada allí, es:

```text
/io/data/solar/PVGIS6/1.0.0/
  irradiation/2014-2024/{source,original,prepared}/
  pv-energy-yield/2014-2024/{source,original,prepared}/
  <cada directorio de producto>/manifest.json
```

Los archivos temporales pertenecen al staging específico de la adquisición. El ejecutable no se invoca al arrancar GIS y no acepta URLs proporcionadas por usuario. El directorio CLI autorizado queda dentro de `/io/data`. Durante 04C.1A, los ZIP, TIFF, COG y manifiestos de prueba se mantuvieron en `/tmp`; **no se modificó ni reinició** `qgis_world_data`, PostGIS ni servicios habituales.

Las pruebas nuevas están en `QGIS/scripts/tests/test_solar_product_acquisition.py`: **18/18 aprobadas** en la imagen QGIS con red desactivada. Cubren catálogo/identidad, checksum oficial y local, corrupción, descarga incompleta, interrupción y reanudación HTTP simuladas con `Content-Range`, reinicio cuando el servidor ignora `Range`, contabilización de bytes parciales contra el presupuesto, timeout, presupuesto insuficiente, URLs/redirecciones no autorizadas, ZIP traversal y límite de extracción, metadatos GDAL, COG con equivalencia exacta, checksum de archivos existentes, manifiesto e idempotencia. La preparación completa de ambos archivos oficiales se ejecutó en una carpeta temporal con red desactivada, usando los ZIP ya descargados y con CRC validado. La versión final volvió a validar en solo lectura y sin red los bundles temporales completos: cuatro activos de irradiación y cuatro de rendimiento.

La transferencia real adicional usando el `urllib` del script no se repitió: la revisión automática de permisos rechazó una descarga redundante de 24.572.126 bytes por considerar consumido casi todo el límite agregado de 50 MiB. El encargo 04C.1A fija 100 MiB; no se intentó eludir el rechazo. Las transferencias iniciales de ambos recursos oficiales sí se completaron y se verificaron tamaño, HTTPS, MD5 y SHA-256. La función HTTP queda cubierta con respuestas controladas en las pruebas unitarias.

### GSA y siguiente hito

El estudio 04C.pre ya había descargado el ZIP regional de GSA Grecia (42.811.088 bytes) e inspeccionado GHI y PVOUT; ese archivo corresponde al producto regional 1994–2018 y no se reutilizó aquí. La [FAQ de GSA](https://globalsolaratlas.info/support/faq) presenta CC BY 4.0 y la atribución que nombra Solargis, World Bank Group y ESMAP. Las páginas regionales, como la [ficha oficial de Indonesia](https://globalsolaratlas.info/download/indonesia), dicen que existe una “mandatory and binding addition”; el [texto de términos](https://globalsolaratlas.info/support/terms-of-use) no fue legible en la revisión actual. Por tanto no se concluye una prohibición comercial ni se habilita redistribución, transformación o WMS sin revisar las condiciones completas. Los paquetes país/región representan datos hasta 2018; las capas globales fueron actualizadas en 2026 hasta 2025, según las páginas oficiales de país. GSA continúa como candidato de mayor resolución; no se incorpora al catálogo operativo en este hito.

04C.1B completó el catálogo y su integración de backend; las decisiones, verificaciones y pruebas constan en la sección siguiente. El futuro 04C.2 podrá integrar la visualización cartográfica, manteniendo las fuentes y planos separados, respetando NoData y leyendo valores nativos para análisis. WMS, componentes frontend y análisis zonal no forman parte de 04C.1B.

## 04C.1B — Catálogo de productos solares e integración con el backend GIS

### Arquitectura y contrato

La definición única de los dos paquetes y ocho activos vive en [solar_products.py](../QGIS/scripts/solar_products.py). La importan el proceso administrativo [acquire_solar_products.py](../QGIS/scripts/acquire_solar_products.py) y el catálogo [solar_catalog.py](../Backend/app/solar_catalog.py); así, IDs, edición, unidades, plano, período y nombres de archivo no se mantienen en dos listas independientes. Se conservaron los IDs de 04C.1A. No se creó una abstracción de proveedores ni un servicio separado.

GIS incorpora `GET /api/solar/products` en OpenAPI. Usa el middleware de sesión DSS y `current_principal`, como las demás rutas protegidas. Es de solo lectura y devuelve los ocho productos aunque falten los archivos. No acepta rutas ni URLs del cliente y no devuelve rutas absolutas, checksums ni datos de píxel. `resolve_solar_raster()` es una resolución interna por ID fijo: comprueba que el paquete esté verificado, confina la ruta en el directorio solar autorizado y exige aprobación semántica para lectura analítica.

Cada elemento incluye ID, proveedor y versiones, variable, fuente, plano, período, unidades de catálogo/TIFF/analítica, estado semántico, licencia y atribución, procedencia, CRS, resolución angular publicada, dimensiones, extensión, tipo de dato, NoData, supuestos, disponibilidad, advertencias y habilitación analítica. La resolución se denomina **cuadrícula publicada**; no se presenta como resolución de observaciones originales.

| Producto | Fuente y plano | ID estable |
| --- | --- | --- |
| Irradiación | ERA5, horizontal | `pvgis6.annual_irradiation.era5.horizontal.2014-2024` |
| Irradiación | SARAH3, horizontal | `pvgis6.annual_irradiation.sarah3.horizontal.2014-2024` |
| Irradiación | ERA5, inclinación óptima | `pvgis6.annual_irradiation.era5.optimal_surface_tilt.2014-2024` |
| Irradiación | SARAH3, inclinación óptima | `pvgis6.annual_irradiation.sarah3.optimal_surface_tilt.2014-2024` |
| Rendimiento | ERA5, horizontal | `pvgis6.pv_energy_yield.era5.horizontal.2014-2024` |
| Rendimiento | SARAH3, horizontal | `pvgis6.pv_energy_yield.sarah3.horizontal.2014-2024` |
| Rendimiento | ERA5, inclinación óptima | `pvgis6.pv_energy_yield.era5.optimal_surface_tilt.2014-2024` |
| Rendimiento | SARAH3, inclinación óptima | `pvgis6.pv_energy_yield.sarah3.optimal_surface_tilt.2014-2024` |

Los estados de disponibilidad son `not_installed`, `installation_incomplete`, `installed_unverified`, `installed_verified`, `corrupt_or_incompatible` y `storage_unavailable`. La semántica se expresa aparte como `approved` o `pending_review`; un producto puede estar correctamente instalado aunque su métrica aún no esté aprobada. Un directorio de staging huérfano se informa incompleto. La falta de datos no genera valores ni rellena SARAH3 con ERA5.

### Almacenamiento y comprobaciones ordinarias

El backend usa `SOLAR_PRODUCTS_ROOT=/io/data/solar`, dentro del volumen de datos ya montado. La ubicación estable es `/io/data/solar/PVGIS6/1.0.0/{irradiation|pv-energy-yield}/2014-2024/`, con `source/`, `original/`, `prepared/` y `manifest.json`. Compose solo declara la raíz de configuración; 04C.1B no instaló archivos en ese volumen, no cambió su definición, no modificó PostGIS y no ejecutó migraciones.

El endpoint comprueba rutas fijas y manifiestos pequeños; no abre los ocho rasters, no recorre directorios ni calcula hashes de COG/ZIP por petición. La verificación exhaustiva sigue siendo administrativa. `verification.json` registra versión del contrato, IDs, SHA-256 del manifiesto y firmas de tamaño, inode, `mtime` y `ctime` de los archivos esperados. Cada consulta compara las firmas actuales; si cambia o falta un archivo, el registro deja de validar. Este sidecar es una marca operativa local, no una firma criptográfica contra un actor con permisos de escritura al volumen. Las rutas pasan controles de confinamiento y rechazan symlinks.

Para revisar o volver a verificar un bundle ya instalado, el ejecutable ofrece `--verify-existing`, que nunca descarga y escribe el registro local tras validar. Antes de registrar, la validación comprueba SHA-256 fijado y MD5 oficial del ZIP; calcula por lectura incremental el hash de cada entrada, valida nombres y tamaños exactos, compara cada original TIFF tanto con su SHA del manifiesto como con los bytes de su miembro ZIP, vuelve a validar los metadatos GDAL y las muestras de cobertura, y contrasta el COG con el original, incluidos todos sus valores nativos. También coteja identidad de paquete y activos con el catálogo de código, exige IDs únicos y no usa rutas recibidas en el manifiesto.

### Unidades y discrepancias

La ficha del [catálogo oficial JRC](https://data.jrc.ec.europa.eu/dataset/131b88ed-74b7-4ceb-81da-b48b49a47ce1) describe la distribución de irradiación como media anual 2014–2024 y expresa kWh/m². La [documentación JRC de descargas geoespaciales](https://joint-research-centre.ec.europa.eu/photovoltaic-geographical-information-system-pvgis/general-information/geospatial-data-download_en) describe estos rasters como promedios anuales/mensuales de largo plazo basados en datos horarios. Junto con el `UNIT=kWh/m²/year` del GeoTIFF, esto permite **inferir y aprobar** `kWh/m²/year` como unidad analítica de la irradiación media de totales anuales. La unidad de catálogo y la etiqueta del TIFF permanecen separadas en el API y el manifiesto; no se alteran píxeles ni se aplica una conversión numérica.

El manifiesto nuevo distingue `unit_status=semantically_approved_difference` para la irradiación y `unit_status=pending_review` para rendimiento; `consistent` se usa si coinciden las etiquetas. La validación sigue aceptando los manifiestos anteriores de 04C.1A y verifica que su aviso histórico de discrepancia no haya cambiado.

El mismo registro JRC identifica el rendimiento como valor específico en kWh/kWp, calculado con el modelo fotovoltaico de silicio cristalino PVGIS 2025 y pérdidas del 14 %. Sin embargo, la etiqueta `kWh/year` de los TIFF no establece por sí sola la capacidad normalizada a la que corresponde. Como la documentación consultada no permite enlazar inequívocamente esa etiqueta con kWh/kWp, los cuatro productos siguen en `pending_review`, `analytical_unit=null` y `analytical_eligible=false`. Permanecen catalogados y verificables para inspección, pero el resolutor analítico los rechaza por defecto.

Los TIFF horizontales conservan el metadato original `DESCRIPTION` con la palabra `inclined`; la ficha JRC y los nombres de los subconjuntos indican horizontal. Se conserva el metadato y se emite advertencia. La identidad del plano usa el subconjunto oficial y el nombre de archivo, no una modificación del GeoTIFF.

### Verificación con los datos existentes y pruebas

Los bundles que ya estaban en `/tmp/04c1a-pvgis-acquired-final` se montaron **solo en lectura** y se validaron sin red ni descarga: cuatro activos de irradiación y cuatro de rendimiento; cada TIFF original coincidió con su miembro del ZIP fijado. Para comprobar disponibilidad del backend, se copió el material a un `tmpfs` de contenedor desechable y se escribieron allí los sidecars. El backend devolvió ocho `installed_verified`, cuatro de irradiación `analytical_eligible=true` y cuatro de rendimiento `false`. Las copias temporales desaparecieron al cerrar el contenedor. Los bundles fuente de `/tmp` no se modificaron.

Las pruebas de [test_solar_catalog.py](../Backend/tests/test_solar_catalog.py) aprobaron **20/20** en la imagen backend, sin red y con almacenamiento efímero. Cubren los ocho IDs, ausencia y staging parcial, paquete válido e incompleto, manifiestos ausentes/corruptos/incompatibles, IDs duplicados, discrepancia semántica, vínculo original–ZIP, symlinks, invalidación del sidecar, sanitización, OpenAPI y middleware de autenticación; la ruta HTTP se invoca mediante ASGI en proceso, no con un servidor desplegado. La suite existente [test_solar_product_acquisition.py](../QGIS/scripts/tests/test_solar_product_acquisition.py) aprobó **18/18** en la imagen QGIS sin red. Las consultas ordinarias se comprobaron sin ejecutar la rutina de verificación exhaustiva ni abrir ZIP o raster. No se ejecutó una suite DSS porque no cambió código DSS.

El entorno habitual no se reinició ni modificó. No se instalaron productos en `qgis_world_data`, no se tocaron bases, publicaciones, secretos o archivos `.env`, y no se añadieron datos raster a Git. El cambio local ajeno `Frontend/src/components/DrawingToolbar.tsx` se conservó sin incluirlo. El estado se publica en la rama `feat/gis-dss-integration`; los SHA están registrados en el seguimiento DSS.

### Preparación concreta para 04C.2

Crear ocho capas con el ID fijo del catálogo como identificador de capa; etiquetas compactas que indiquen variable, ERA5/SARAH3, plano y período; atribución JRC; extensión y resolución angular; estilo NoData transparente y leyenda en la unidad analítica/etiqueta que corresponda. Resolver COG por ID autorizado para representación y conservar los originales o lectura COG a resolución nativa para operaciones numéricas. No fusionar fuentes, inventar continuidad en áreas NoData ni usar overviews para estadísticas zonales. Una leyenda común solo procede entre activos con misma variable, unidad y semántica; SARAH3 y ERA5 se mantienen seleccionables por separado. La implementación de WMS, proyecto QGIS y UI queda pendiente de aprobación de 04C.1B.
## 04C.2A — Publicación WMS de irradiación PVGIS 6

### Instalación y proyecto independiente

Se reutilizaron los bundles ya existentes en <code>/tmp/04c1a-pvgis-acquired-final</code>; no hubo nuevas descargas. Se volvió a validar en solo lectura el ZIP fijado, sus cuatro TIFF originales, las entradas ZIP, los metadatos GDAL y la equivalencia nativa de los cuatro COG. La instalación habitual contiene solo irradiación, no rendimiento, en <code>/io/data/solar/PVGIS6/1.0.0/irradiation/2014-2024/</code>. Conserva <code>source/</code>, <code>original/</code>, <code>prepared/</code>, <code>manifest.json</code> y un <code>verification.json</code> regenerado en el destino y después de fijar sus permisos finales. No se alteró ningún raster.

La escritura se preparó en un directorio staging del volumen existente <code>qgis_world_data</code> y se publicó con un renombrado atómico de ese nuevo subdirectorio a <code>/io/data/solar</code>. El backend puede leerlo y QGIS Server monta el volumen como solo lectura. El proyecto independiente es <code>/io/data/solar/solar.qgs</code>; su adjunto requerido por QGIS, <code>solar_attachments.zip</code>, y el registro administrativo privado <code>solar-project.json</code> se publican junto al proyecto. El registro enlaza el hash del QGS y su adjunto con los manifiestos de los productos. <code>prepare-solar-project.py</code> verifica las identidades y sidecars fijados, utiliza rutas relativas confinadas al volumen, excluye bundles ausentes o sin verificar, rechaza reemplazar proyectos ajenos, es idempotente y escribe el proyecto y registro de publicación de forma atómica.

El proyecto usa EPSG:3857 para la vista; las cuatro fuentes originales mantienen EPSG:4326. QGIS Server resuelve el alias real <code>/ogc/solar</code> al proyecto <code>/io/data/solar/solar.qgs</code>, sin cambiar Nginx, el proxy Vite ni reiniciar QGIS Server. El GIS ya enruta <code>/qgis/*</code> a ese servidor. Los nombres cortos WMS son estables:

| ID de producto | Capa WMS |
| --- | --- |
| <code>pvgis6.annual_irradiation.era5.horizontal.2014-2024</code> | <code>solar_annual_irradiation_era5_horizontal_2014_2024</code> |
| <code>pvgis6.annual_irradiation.sarah3.horizontal.2014-2024</code> | <code>solar_annual_irradiation_sarah3_horizontal_2014_2024</code> |
| <code>pvgis6.annual_irradiation.era5.optimal_surface_tilt.2014-2024</code> | <code>solar_annual_irradiation_era5_optimal_surface_tilt_2014_2024</code> |
| <code>pvgis6.annual_irradiation.sarah3.optimal_surface_tilt.2014-2024</code> | <code>solar_annual_irradiation_sarah3_optimal_surface_tilt_2014_2024</code> |

Cada capa declara PVGIS/JRC, ERA5 o SARAH3, variable, plano, 2014–2024, <code>kWh/m²/year</code>, espaciado angular de cuadrícula, extensión, licencia CC BY 4.0, atribución y URL de procedencia. No se cambian valores ni unidades. Los cuatro productos de rendimiento permanecen en catálogo como <code>not_installed</code> y <code>not_authorized</code> para cartografía; ninguno se publica ni se trata como irradiación.

### Estilo y disponibilidad del catálogo

Los cuatro productos de irradiación comparten una escala absoluta: un valor tiene el mismo color entre ERA5, SARAH3, plano horizontal y plano óptimo. La rampa secuencial YlOrBr va de amarillo claro a marrón intenso; no se recalcula por extensión de vista. Sus siete paradas son los percentiles 2, 10, 25, 50, 75, 90 y 98 de los **7.350.590** píxeles válidos combinados de los cuatro COG:

| Percentil / valor <code>kWh/m²/year</code> | Color |
| ---: | --- |
| 2 / 865,344 | <code>#ffffe5</code> |
| 10 / 1114,241 | <code>#fff7bc</code> |
| 25 / 1510,495 | <code>#fee391</code> |
| 50 / 1960,619 | <code>#fec44f</code> |
| 75 / 2250,072 | <code>#fe9929</code> |
| 90 / 2451,546 | <code>#d95f0e</code> |
| 98 / 2606,178 | <code>#993404</code> |

Los valores fuera del intervalo se limitan al color del extremo, sin recortar datos. NoData <code>-9999</code> es completamente transparente; no equivale a cero. QGIS no añade remuestreo bilineal ni otro alisado espacial. Cada COG conserva sus tres overviews internos para renderizar escalas pequeñas; el análisis numérico futuro debe leer la resolución nativa.

<code>GET /api/solar/products</code> conserva separado <code>availability</code> del raster, <code>analytical_eligible</code> y el objeto <code>cartographic</code>. Este último distingue <code>eligible</code>, <code>available</code> y los estados <code>not_authorized</code>, <code>raster_not_verified</code>, <code>publication_missing</code> y <code>published</code>, e incluye nombre WMS, URL relativa, ID de estilo y leyenda numérica. Se marca disponible solo cuando el bundle está verificado y coinciden el registro del proyecto, el hash del QGS y su adjunto, el nombre de capa y el manifiesto del bundle. La respuesta no expone rutas internas ni hashes. Las firmas de verificación invalidan el catálogo si cambian los ficheros esperados; al administrar cambios hay que regenerar el proyecto para retirar capas que hayan perdido validez.

### Ejemplos y validación geográfica

URL de capacidades del servicio local:

    http://localhost:5177/qgis/ogc/solar?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetCapabilities

Ejemplo real de mapa SARAH3 horizontal, 512 × 512, sobre el Mediterráneo occidental:

    http://localhost:5177/qgis/ogc/solar?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=solar_annual_irradiation_sarah3_horizontal_2014_2024&STYLES=&CRS=EPSG:4326&BBOX=30,-15,42,35&WIDTH=512&HEIGHT=512&FORMAT=image/png&TRANSPARENT=TRUE

En WMS 1.3.0 con EPSG:4326 el BBOX se ordena latitud/longitud. Las capacidades reales anunciaron las cuatro capas con <code>EPSG:4326</code>, <code>EPSG:3857</code> y <code>CRS:84</code>. GetMap devolvió PNG para ambos CRS; GetLegendGraphic generó leyenda para las cuatro capas. Una capa inexistente devolvió HTTP 400 XML sin rutas, scripts ni trazas internas.

Las imágenes 256 × 256 sobre los siete lugares se solicitaron para los cuatro productos, con estos resultados de celdas no transparentes:

| Lugar | Productos con cobertura efectiva | Interpretación |
| --- | ---: | --- |
| Jaén | 4/4 | ERA5 y SARAH3, ambos planos |
| Creta | 4/4 | ERA5 y SARAH3, ambos planos |
| Marrakech | 4/4 | ERA5 y SARAH3, ambos planos |
| Santiago de Chile | 2/4 | ERA5 solamente; SARAH3 fuera de extensión |
| Sídney | 2/4 | ERA5 solamente; SARAH3 fuera de extensión |
| Yakarta | 2/4 | ERA5 solamente; SARAH3 fuera de extensión |
| Ottawa | 2/4 | ERA5 solamente; SARAH3 fuera de extensión |

Un BBOX que cruza la frontera España–Francia tuvo celdas válidas. El punto marítimo del Mediterráneo tuvo fracción alfa 0; una zona al norte del límite ERA5 también tuvo alfa 0. En Santiago SARAH3 fue transparente y ERA5 tuvo cobertura. No se completa SARAH3 con ERA5 ni se interpreta la extensión rectangular como cobertura real. La verificación visual con una solicitud WMS auténtica se hizo en el navegador GIS sobre el Mediterráneo; se percibe la cuadrícula original, el recorte terrestre y NoData marino.

### Pruebas y rendimiento

| Validación | Resultado |
| --- | --- |
| <code>test_solar_product_acquisition.py</code> | 18/18 aprobadas; sin red |
| <code>test_solar_project.py</code> | 4/4 aprobadas; fixtures sintéticos para verificación, idempotencia, exclusión, rutas relativas, metadatos, estilo y NoData |
| <code>test_solar_catalog.py</code> | 21/21 aprobadas; incluye autenticación ASGI, publicación compatible, manifiesto/QGS/adjunto stale y ausencia de filtración de rutas |
| Integración QGIS Server desechable | GetCapabilities, 4 productos × 7 lugares, frontera, mar, fuera de ambas coberturas, 4 leyendas, CRS 3857 y 4326, capa desconocida y 256/512 mundial/regional/local aprobados |
| QGIS Server habitual | GetCapabilities anuncia 4 capas; cuatro GetMap 4326 y un GetMap 3857 devuelven 200 PNG; GetLegendGraphic, NoData alfa 0 y error sanitizado aprobados |

La validación de rendimiento se hizo en un QGIS Server desechable de 1 CPU/1 GiB, red desconectada y volumen en tmpfs. Tiempos de una solicitud:

| Extensión | 256 × 256 | 512 × 512 |
| --- | ---: | ---: |
| Mundial | 0,097 s | 0,284 s |
| Regional | 0,045 s | 0,116 s |
| Local | 0,032 s | 0,128 s |

El RSS del proceso QGIS Server empezó en 219 MiB y alcanzó 287 MiB en el mayor valor observado entre solicitudes; no es una medición de memoria total del host. Los cuatro COG mostraron tres overviews cada uno. No se cambiaron límites de recursos ni se inició otro worker.

### Servicios, datos y preparación de 04C.2B

Se reconstruyó y recreó **solo** <code>cretevalleygis-backend-1</code> para cargar el objeto cartográfico nuevo. QGIS Server detectó el proyecto por su ruta dinámica, devolvió WMS real y no se reinició. GIS frontend, PostGIS, DSS y sus volúmenes continuaron con los mismos contenedores. El hash del inventario de los 649 archivos de <code>/io/data/world</code> y <code>/io/data/terrain</code> antes y después fue idéntico. No hubo escrituras en PostGIS, bases de trabajo, publicaciones, secretos o <code>DrawingToolbar.tsx</code>; ningún raster se agregó a Git. La vista GIS, DSS y la vista de imagen WMS permanecen abiertas en el navegador.

La interfaz descrita aquí quedó integrada en 04C.2B. El consumo del catálogo, el grupo **Energía solar**, el orden 2D, la cobertura y las validaciones están detallados a continuación.

## 04C.2B — Integración de capas solares en la interfaz GIS

### Arquitectura e interfaz

GIS continúa en `feat/gis-dss-integration`, sobre `e14ba69b81ef6851f37e5efa0eae2bcb0ef4cb7b`. El único cambio previo ajeno sigue siendo `Frontend/src/components/DrawingToolbar.tsx`; se preservó exactamente y quedó excluido del commit. DSS no recibió cambios de producto, análisis, criterios ni Decision Plugins.

El grupo compacto **Energía solar** de `CartographicLayerPanel.tsx` ofrece una capa estable con selector ERA5/SARAH3, plano horizontal/inclinación óptima, opacidad 0–100 %, leyenda, período, resolución angular, cobertura, licencia, atribución y procedencia. Solo habilita los cuatro productos de irradiación cuyo `cartographic.available` sea verdadero; los productos de rendimiento permanecen no autorizados. ERA5 es el estado inicial por su cobertura geográfica más extensa, no como afirmación de superioridad de precisión. El cambio de zona no sustituye automáticamente la fuente.

`solar-products.ts` valida en tiempo de ejecución el contrato completo, los IDs y la identidad de fuente/plano, estados, leyenda, CRS y URL. La URL WMS debe ser exactamente el proxy local `/qgis/ogc/solar`; no se aceptan endpoints arbitrarios recibidos del API. `useSolarProducts.ts` consulta una vez con `protectedFetch`, distingue sesión inválida, error de red y respuesta incompatible, permite actualización explícita y usa `AbortController` más identidad de solicitud para descartar respuestas obsoletas. No inicia descargas ni presenta los productos fotovoltaicos pendientes como opciones.

La leyenda deriva del catálogo: emplea los colores y posiciones numéricas reales de los siete stops, etiqueta `kWh/m²/año` y muestra cifras redondeadas legibles con formato español. Los stops conservan sus posiciones no uniformes; la visualización declara que los extremos usan el color límite, NoData es transparente y la escala cromática no son límites físicos absolutos. El periodo mostrado es el promedio anual fijo 2014–2024. Las explicaciones adicionales están en tooltips compactos.

### OpenLayers, orden y preferencias

`MapView.tsx` crea una sola fuente WMS `ImageWMS` estable e independiente de las capas de terreno y satélite. La capa solo se activa en vista 2D cuando se selecciona un producto publicado; desactivada o fuera de la extensión conocida no genera una petición. La sustitución de producto y el reintento renuevan la solicitud y limpian listeners anteriores; la navegación y el redimensionamiento actualizan el mapa. El estado distingue inactiva, cargando, respuesta recibida, fuera de extensión, error y publicación no disponible. “Imagen recibida” no se presenta como verificación del contenido de cada píxel: la cobertura efectiva puede ser menor que la extensión rectangular y NoData debe permanecer transparente.

El ID cartográfico solar es estable e independiente del producto. `cartographic-layers.ts` normaliza órdenes anteriores sin perder las capas conocidas y mueve la capa entre capas visibles aunque haya capas ocultas intermedias. El orden se conserva al alternar fuentes; contornos, geometrías, marcadores, mediciones, previews y resultados permanecen por encima de las capas cartográficas. Las vistas que no admiten esta capa filtran su ID: la vista global 3D no la muestra y el visor aislado mantiene solo sus capas compatibles. El visor aislado conserva sus herramientas propias del modelo.

`solar-map-preferences.ts` persiste visibilidad, fuente, plano, opacidad y orden con validación y fallback. Los valores iniciales son capa oculta, ERA5, horizontal y 65 %; valores inválidos recuperan un estado seguro. La preferencia sobrevive a recargar el GIS. En 3D no se altera la selección solar global ni se confunde irradiación con elevación.

### Validación visual real

La comprobación se realizó en las aplicaciones locales y con el WMS publicado, no en un mockup. Se empleó el proyecto QA vacío para comprobar la interfaz sin crear datos y el proyecto sintético ya existente `Hito 03C.2 E2E 20261130` (dos superficies guardadas) para comprobar el orden de dibujo. En esta última vista, con ERA5 superpuesto, los bordes azules de las áreas siguieron visibles por encima de la imagen solar. No se dibujó, guardó, editó ni eliminó ninguna geometría.

| Zona y modo | Comprobación visual |
| --- | --- |
| Jaén | ERA5 y SARAH3 visibles; la capa responde al cambio de fuente y plano. |
| Creta | Se mostraron ERA5 horizontal y SARAH3 con inclinación óptima, con la leyenda del catálogo; la vista final volvió a Creta con la capa desactivada. |
| Marrakech | ERA5 y SARAH3 dentro de su cobertura; no se cambia de producto automáticamente. |
| Santiago de Chile y Sídney | SARAH3 indica fuera de extensión y queda sin imagen solar; ERA5 conserva su cobertura. No se utiliza ERA5 como relleno de SARAH3. |
| Punto marítimo (0°, −15°) | NoData permanece transparente sobre el mapa base; no se colorea como irradiación cero. La respuesta del servidor puede recibirse aunque todos los píxeles solicitados sean NoData. |
| Superficies sintéticas existentes | Los contornos de las dos áreas del proyecto E2E se mantienen sobre el WMS solar. No se persistieron nuevas geometrías. |
| Mapa global 2D → 3D | El terreno 3D se cargó; el panel 3D conserva Satélite y omite la capa solar. Al regresar a 2D el catálogo y su preferencia siguen disponibles. |
| Issue histórico → visor 3D aislado | En solo lectura se abrió `DSS-GIS per-cell demo 20261130`, alternativa `Jaén Oeste (prueba 03C.3)`. La cuadrícula Copernicus DEM GLO-30 se cargó completa (15.488/15.488 muestras); el panel conservó mapas base, capas visuales/geográficas y herramientas del modelo, sin Energía solar. Se cerró el visor y se volvió al gestor sin alterar el Issue. |
| Opacidad y concurrencia | Se comprobaron 0, 50, 100 y restauración a 65 %. Un cambio rápido ERA5 → SARAH3 → ERA5 acabó con ERA5 seleccionado y una imagen recibida; las regresiones prueban cancelación y descarte de respuestas obsoletas. |
| Recarga | Tras recargar el GIS, se recuperaron ERA5, horizontal, 65 %, solar oculta y curvas ocultas. La solicitud autenticada del catálogo produjo cuatro productos cartográficos publicados. |

La comprobación de WMS de 04C.2A añadió muestreo de alfa cero para mar, celdas NoData, límites y regiones fuera de SARAH3/ERA5; la validación visual 04C.2B coincide con ese contrato. La UI muestra explícitamente que la cobertura efectiva por píxel no se deduce únicamente de la extensión de producto.

### Pruebas y servicios

| Prueba | Resultado |
| --- | --- |
| `npm run test:solar-map` | Aprobada: contrato/IDs, selección, no autorizado, estados, leyenda y posiciones, URL, cobertura, preferencias, orden, compatibilidad de visores, cancelación y respuestas obsoletas. |
| `npm run typecheck` / `npm run build` | Aprobados. Vite mantiene un aviso informativo por chunks mayores de 500 kB. |
| Preferencias, imágenes de alta resolución y NASA GIBS | Las tres regresiones frontend aprobadas. |
| Curvas de nivel, proyección de terreno y malla 3D | Aprobadas; curvas continuas entre teselas y benchmark de 36 teselas montañosas: 111.330 segmentos reales en 1.374 ms (límite 120.000). Malla 3D: 56 comprobaciones aprobadas. |
| `test_solar_catalog.py` | 22/22 aprobadas en contenedor desechable sin red; incluye JSON raíz `null`, lista, cadena y número, autenticación y publicación no disponible. |
| `test_solar_product_acquisition.py` + `test_solar_project.py` | 23/23 aprobadas en la imagen QGIS desechable sin red; incluye protección frente a reemplazar el registro malformado. |
| Backend GIS habitual | `/health` 200, `/health/database` 200 y catálogo sin sesión 401. La interfaz autenticada mostró los cuatro productos publicados y la respuesta WMS real. |

La corrección defensiva localizada de `_published_products()` exige que `solar-project.json` tenga una raíz de objeto antes de usar `.get()`. Para `null`, lista, cadena o número el catálogo mantiene su contrato y reporta la publicación no disponible; no produce HTTP 500. `prepare-solar-project.py` aplica la misma protección administrativa para no sobrescribir un registro malformado o no gestionado. Las pruebas pasaron antes de desplegar.

Tras las pruebas se reconstruyó y recreó únicamente `cretevalleygis-backend-1`, que quedó saludable con ID `37f76706ea2b`. `/health` y `/health/database` respondieron 200. No se reinició QGIS Server (`c7a1a9559d36`), PostGIS (`bea5344747a1`), frontends GIS/DSS ni servicios DSS; QGIS Server atendió la capa WMS real y PostGIS permaneció saludable. No se modificaron bases, volúmenes, datos de trabajo, publicaciones históricas, secretos o archivos `.env`. No se añadieron dependencias ni archivos raster a Git.

La compilación advierte que algunos chunks minificados exceden 500 kB; no bloquea la build ni impidió cargar la aplicación. La prueba visual usó modelos y áreas sintéticas ya existentes. No se hicieron operaciones de edición/persistencia para crear superficies de prueba, análisis zonales ni criterios DSS, que están fuera del hito. No se cambió código DSS.

La implementación de 04C.2B queda preparada para revisión externa. No iniciar 04C.3 ni fusionar con `main` hasta recibir revisión.

## 04C.3A — Motor interno de estadísticas zonales de irradiación

### Alcance y fuentes

El módulo [solar_zonal_statistics.py](../Backend/app/solar_zonal_statistics.py) ofrece `calculate_solar_zonal_statistics(geometry_geojson, product_id)` como función interna, sin router ni endpoint. Acepta únicamente Polygon y MultiPolygon válidos en WGS84, en 2D; aplica el límite existente de 6 MiB y 50.000 posiciones y mantiene sin soporte los segmentos que cruzan el antimeridiano. No repara geometrías.

La función resuelve exclusivamente los cuatro IDs aprobados de irradiación PVGIS 6 2014–2024 en el catálogo, exige que el bundle local esté verificado y abre `original/` en solo lectura. Los activos de rendimiento fotovoltaico, las rutas aportadas por cliente, los COG, los overviews, WMS, RGB, remuestreo y otras fuentes quedan fuera del cálculo. Cada resultado identifica el archivo con nombre, tamaño, SHA-256 aprobado en el manifiesto y SHA-256 del manifiesto; no contiene una ruta de almacenamiento.

### Ponderación y área física

El motor transforma la geometría y cada celda a una proyección cilíndrica equivalente sobre el elipsoide WGS84, `+proj=cea +lat_ts=0`. Se eligió una CEA global para medir también la parte de una geometría que queda fuera de la cobertura del producto, incluidas latitudes para las que EPSG:6933 no ofrece el mismo dominio. Sus coordenadas se calculan con `x = a·λ` y la ordenada CEA elipsoidal; los límites de longitud y latitud de cada celda PVGIS se convierten en un rectángulo. La altura CEA de la celda varía con la latitud, por lo que su superficie física no se supone constante.

Las aristas rectas de GeoJSON en longitud/latitud se densifican adaptativamente antes de proyectarse. Cada tramo se subdivide hasta que las desviaciones observadas en los puntos ¼, ½ y ¾ son ≤0,10 m respecto a la cuerda proyectada. Es una tolerancia de muestreo numérico, no una cota matemática certificada para todo punto del tramo. OGR/GEOS calcula la intersección real de la geometría proyectada con cada celda candidata. Los huecos se respetan y cada celda se cuenta una sola vez para MultiPolygon. Los bordes compartidos no suman superficie; una intersección inferior a `max(10⁻⁶ m², 10⁻¹² × superficie de celda)` se considera cero para eliminar slivers de redondeo.

Las áreas se reconcilian con tolerancia `max(0,000001 m² (1 mm²), 5×10⁻⁹ × superficie de referencia)`. La diferencia válida + NoData + fuera de extensión debe reconstruir el área total dentro de esa tolerancia; cualquier inconsistencia mayor es un error de procesamiento. Las estadísticas ponderadas y áreas se acumulan en Float64 con `math.fsum`; la media usa una referencia centrada y la varianza es poblacional. El mínimo y máximo solo consideran valores con superficie positiva válida. Cero raster es un valor válido; NoData, máscara inválida, NaN e infinito quedan excluidos.

### Contrato interno, cobertura y representatividad

El contrato `schema_version=1.0`, `algorithm_version=1.0.0` devuelve identidad de producto y fuente, CRS y resolución nativa, métodos, media/mínimo/máximo/varianza/desviación ponderadas, cobertura, recuentos, estado, calidad, representatividad y advertencias. Registra por separado la unidad analítica aprobada por el catálogo, la unidad esperada de catálogo y la etiqueta que GDAL observa en la banda original; en la instalación comprobada, esa etiqueta observada está vacía. La interpretación analítica se basa en los metadatos JRC aprobados del producto, no se infiere de una etiqueta ausente ni se convierte el valor. Los cinco valores estadísticos son `null` si no existe superficie válida.

La cobertura separa área total de geometría, área dentro de extensión, superficie válida, superficie NoData y superficie exterior, con porcentajes respecto al total y al área dentro de extensión. Los estados son `available` cuando toda el área está cubierta por valores válidos dentro de la tolerancia, `partial_data` si hay superficie válida y quedan huecos o zona exterior, y `no_data` cuando no queda ninguna celda válida. No se convierte NoData en irradiación cero ni se completa SARAH3 con ERA5.

La representatividad es independiente de cobertura: se informa `none`, `single_cell` o `multiple_cells`, número de celdas, resolución angular y dimensiones físicas aproximadas de la celda en el centroide de la intersección. Una sola celda puede cubrir el 100 % del área y producir desviación descriptiva cero; se advierte expresamente que no mide variación dentro de esa celda.

### Presupuestos

| Recurso | Límite y control |
| --- | --- |
| Entrada | Validación común: 6 MiB, 50.000 posiciones, solo Polygon/MultiPolygon 2D válidos. |
| Ventana raster | 100.000 celdas candidatas. Se estima desde el envelope antes de proyectar o ejecutar overlays. |
| Geometría proyectada | 250.000 vértices densificados. Rechazo explícito si no alcanza la tolerancia dentro del límite. |
| Memoria | Tope estimado interno de 256 MiB; el preflight reserva 96 MiB de runtime y cuenta hasta 160 bytes/vértice densificado, 128 bytes/celda candidata y 128 bytes/vértice de entrada (≈151 MiB en los máximos configurados). No es un medidor de RSS del kernel. |
| Tiempo | 15 s cooperativos durante densificación y recorrido de celdas; se comprueba entre tramos/operaciones. GDAL u OGR/GEOS no permiten interrumpir una única llamada nativa, por lo que no se promete un timeout absoluto. |
| Backend | Una CPU y límite de 768 MiB; no se crea worker, cola ni servicio adicional. Una solicitud que supera el presupuesto falla sin resultado parcial. |

### Validación y mediciones

La suite sintética [`test_solar_zonal_statistics.py`](../Backend/tests/test_solar_zonal_statistics.py) contiene **27 casos**: celda completa y subcelda, pesos iguales y distintos, cambio de área por latitud, huecos, componentes MultiPolygon y conteos únicos, contacto de borde y sliver numérico, NoData parcial/completo, cero, máscara, NaN/infinito, geometrías parciales o externas, entrada/producto inválido, producto de rendimiento no autorizado, fuente no disponible, presupuesto, invariantes, estabilidad numérica, antimeridiano y latitudes polares. Las áreas esperadas de los rectángulos se calculan con una fórmula analítica WGS84 CEA independiente del motor.

Las comprobaciones de datos reales se ejecutaron en un contenedor desechable sin red, con 1 CPU/768 MiB y el volumen instalado montado en solo lectura. Se analizaron los cuatro originales (ERA5/SARAH3 × horizontal/óptimo) en Jaén, Creta, Marrakech, Santiago, Sídney, Atlántico y el entorno de la frontera España–Francia: **28 combinaciones**. Una referencia independiente lee valores nativos con GDAL y calcula el área rectangular de cada celda mediante la fórmula CEA, sin usar el motor de intersección; coincidieron recuentos, mínimo, máximo, media, varianza y superficies dentro de tolerancia. SARAH3 en Santiago y Sídney dio `no_data` por estar fuera de extensión, sin fallback. El punto marítimo dio `no_data`. Un polígono que atraviesa el borde occidental de SARAH3 obtuvo 75 % de cobertura de extensión y `partial_data`, contrastado con las áreas analíticas.

Una intersección sintética generada mediante `create_overlay("intersection", ...)` se pasó directamente al motor SARAH3: devolvió `available`, dos celdas válidas y coincidencia con el cálculo independiente; no se persistió la geometría.

Mediciones acotadas (segundos de pared; máximo RSS del proceso 113,1 MiB): parcela 1 candidata, 0,0054 s; región de 100 celdas, 0,0082 s; polígono con hueco, 64 candidatas, 0,0081 s; anillo de 1.000 posiciones, 36 candidatas, 0,0174 s; región extensa de 6.400 candidatas, 0,3432 s; ventana de 160.000 celdas rechazada por presupuesto, 0,0035 s. Son mediciones de una pasada bajo el límite local, no una prueba de carga.

### Regresiones y entorno

La suite solar sintética aprobó 27/27. La pasada combinada de zonales solares y topográficas, catálogo solar, operaciones geométricas y validación GeoJSON aprobó **146/146** (`test_solar_zonal_statistics`, `test_zonal_statistics`, `test_zonal_statistics_validation`, `test_geometry_operations`, `test_geometry_operation_errors`, `test_geojson_validation`, `test_solar_catalog`). No se cambió `zonal_statistics.py`, no se añadió dependencia, ruta HTTP, frontend, migración, persistencia, criterio DSS ni Decision Plugin. No se alteró ningún GeoTIFF, volumen, base de datos, secreto, publicación o dato de trabajo. `DrawingToolbar.tsx` se conservó intacto y excluido.

### Propuesta para 04C.3B (no implementada)

Propuesta de `POST /api/solar/zonal-statistics`, autenticado con la sesión GIS existente. El cuerpo contiene solo `{ "geometry": <Polygon|MultiPolygon>, "product_id": <ID fijo> }`; el cliente no envía ruta raster. La respuesta envuelve el contrato interno anterior y admite `available`, `partial_data` y `no_data`, sin guardar resultados. El adaptador HTTP debería mapear entrada inválida a 422, ID desconocido a 404, producto no disponible/no autorizado a 409, presupuesto a 413 y fallo de procesamiento a error 500 sanitizado; los detalles internos de rutas nunca se exponen. Persistencia solar, criterios DSS y decisiones de elegibilidad quedan para revisión y diseño posteriores.

## 04C.3B.1 — API de estadísticas zonales solares

### Contrato y seguridad

`POST /api/solar/zonal-statistics` acepta únicamente `{ "geometry": <Polygon|MultiPolygon>, "product_id": <ID fijo> }`. Exige la sesión DSS compartida y el origen canónico del GIS. Un ID desconocido responde 404; los productos conocidos pero no aprobados, instalados o verificados responden 409; una entrada inválida responde 422; los límites de cuerpo o cálculo responden 413; una operación solar ya activa en el mismo proceso responde 503 con `Retry-After`. No se aceptan rutas, URLs, unidades, límites, valores raster ni identidad del usuario. La ruta usa el resolver de catálogo existente, no duplica la política de aprobación y nunca cambia de fuente ni completa SARAH3 con ERA5.

La respuesta Pydantic tipada conserva el contrato interno 1.0, permite estadísticas nulas para `no_data` y rechaza valores no finitos. Devuelve identidad verificada mediante SHA-256, sin rutas del servidor. Los errores HTTP son mensajes públicos fijos y no repiten geometría, coordenadas, detalles de GDAL, rutas, cookies ni secretos. La validación común mantiene 6 MiB por GeoJSON, 50.000 posiciones y 8 MiB por cuerpo API.

### Robustez del cálculo y concurrencia

El piso de área por celda conserva el filtro de slivers `max(10⁻⁶ m², 10⁻¹² × área de celda)`, pero queda limitado además a `10⁻¹² × área total de geometría`. Así una parcela positiva pequeña no se descarta por ser menor que una celda. La tolerancia de cobertura y reconciliación es `max(8 × ulp(área de referencia), min(10⁻⁶ m², 5 × 10⁻⁹ × área de referencia))`; su término absoluto se reduce a escala de la superficie pequeña, por lo que las coberturas fraccionarias permanecen visibles. Un contacto de borde sigue aportando cero área.

El control cooperativo de 15 s comprueba el plazo tras las llamadas nativas de OGR/GEOS, la lectura raster, la intersección por celda, las rutas de retorno sin cobertura y antes de devolver resultados. Una única llamada nativa no se puede interrumpir. El endpoint síncrono se ejecuta en el pool de hilos administrado por FastAPI para no bloquear el event loop. Un `threading.Lock` no bloqueante permite una sola solicitud solar activa por proceso y rechaza la siguiente; se libera en `finally` al terminar de verdad el worker, incluso si hay error. No hay cola, worker dedicado, persistencia, servicio nuevo ni gestor global de concurrencia; el control no se comparte entre procesos.

### Validación de 04C.3B.1

| Comprobación | Resultado |
| --- | --- |
| `test_solar_zonal_statistics.py` | 30/30 aprobados en contenedor desechable sin red. Incluye dos regresiones de superficies minúsculas (totalmente válida y con cobertura parcial), sliver de borde, llamada nativa posterior al plazo, NoData y presupuestos. |
| `test_solar_zonal_api.py` | 7/7 aprobados contra `app.main.app` por ASGI. Incluye esquema exacto de dos campos, autenticación/origen, 401/403/404/409/413/422/500/503, errores sanitizados, estadísticas nulas, concurrencia real entre solicitudes y lecturas de los productos instalados. |
| Solicitudes autenticadas con rásteres instalados | Jaén con SARAH3, Creta con ERA5, Santiago con ERA5, Santiago fuera de SARAH3 (`no_data` y estadísticas `null`), cruce parcial del borde oeste de SARAH3 y geometría derivada de `create_overlay("intersection", ...)` (`available`). No se guardó ni persistió geometría. |
| Regresiones existentes | Se repitieron zonales topográficas, catálogo solar, GeoJSON, operaciones geométricas y errores, límite de cuerpo y autenticación compartida. Las 20 pruebas de `test_projects_api_integration.py` quedaron omitidas por requerir `API_TEST_BASE_URL` y una base PostGIS desechable; el nuevo endpoint se cubrió por ASGI con los servicios de datos instalados en solo lectura. |

Las pruebas aisladas usaron un contenedor sin red, 1 CPU/768 MiB, código montado en solo lectura, almacenamiento temporal y el volumen GIS existente en solo lectura. No se modificaron rásteres, bases, volúmenes, sesiones, secretos, `.env`, publicaciones ni datos de trabajo. El endpoint no crea análisis ni criterios DSS, no modifica Decision Plugins y no añade migraciones o dependencias. El siguiente paso es 04C.3B.2; no se implementa en este hito.

## 04C.3B.2 — Interfaz de análisis zonal solar

### Estado y alcance

Continuación en `feat/gis-dss-integration`: GIS partió de `d8c0a0c962a8d4a2e4ec31391ac31d1faffb5ed4` y DSS de `594eb0ac2c9e4048b9c8d38ca973d828af6b9936`. El cambio local previo de `Frontend/src/components/DrawingToolbar.tsx` se conservó y quedó excluido. El trabajo no añade persistencia solar, migraciones, criterios DSS, Decision Plugins, productos de rendimiento fotovoltaico ni dependencias.

### Correcciones y contrato backend

El motor conserva `SolarZonalStatisticsError` cuando el plazo vence inmediatamente después de `Intersects`, `Intersection` o `GetArea`; errores nativos OGR/GEOS siguen devolviendo `processing_error`. El endpoint transforma `budget_exceeded` en HTTP 413 y libera el lock solar en `finally`, sin publicar estadísticas parciales.

La tolerancia de cobertura/reconciliación queda en `max(64 × ulp(área), min(10⁻⁶ m², 5×10⁻⁹ × área))`. El incremento a 64 ULP se limita a superficies de escala regional donde 8 ULP reproducía residuos de redondeo en el overlay; el término absoluto mantiene la protección para geometrías diminutas. La fórmula, `area_tolerance_ulp_multiplier=64` y `ALGORITHM_VERSION=1.0.1` aparecen en el contrato y sus metadatos. `schema_version=1.0` no cambia.

### Arquitectura y ciclo temporal

`solar-zonal-analysis.ts` valida en tiempo de ejecución el contrato solar completo: versión, producto/catalogación, procedencia y hashes, algoritmo y método, valores finitos, relaciones entre estadísticas y estados, partición de coberturas, calidad, representatividad y advertencias. El cliente envía por `protectedFetch` únicamente GeoJSON Polygon/MultiPolygon y `product_id` a `POST /api/solar/zonal-statistics`; las estadísticas se calculan solo en el backend.

`useSolarAnalysis.ts` aloja un controlador de solicitudes autenticadas, cancelables y de vuelo único. La caché permanece en memoria, limitada a 128 resultados, con una clave que incluye contexto, superficie, tipo/revisión geométrica, identidad persistente cuando existe y producto. Cambiar de proyecto, sesión o Issue cancela la petición activa y limpia resultados; editar o eliminar la superficie invalida su revisión. Los resultados se conservan al cambiar de producto dentro del mismo contexto y no se escriben en el proyecto.

`SolarAnalysisPanel.tsx`, integrado en `GeometryDetails.tsx`, usa el catálogo solar existente y ofrece los cuatro productos analíticos elegibles sin exigir publicación WMS. Presenta carga, error/reintento, caché temporal, media/desviación/mínimo/máximo, porcentaje de cobertura, áreas válida/NoData/exterior, procedencia y método. Diferencia `no_data`, cobertura parcial y cobertura completa; advierte cuando el polígono solo intersecta una celda nativa y aclara que la resolución publicada no representa variación interna del píxel. El panel topográfico sigue separado. `App.tsx` conecta identidad y contexto; `index.css` aporta los estilos locales. `solar-products.ts`, `solar-map-preferences.ts` y `CartographicLayerPanel.tsx` corrigen la elegibilidad analítica independiente del WMS, recuperación de preferencias y actualización de catálogo separada del reintento WMS.

### Validación

| Área | Resultado |
| --- | --- |
| Motor/API/catálogo | `test_solar_zonal_statistics.py`: 36/36; `test_solar_zonal_api.py`: 7/7; `test_solar_catalog.py`: 22/22. Incluyen vencimiento tras las tres etapas OGR, clasificación de excepciones nativas, rectángulos regionales, oblicuos, huecos, MultiPolygon, área pequeña, cobertura parcial y contacto de borde. Las referencias de superficie son analíticas CEA independientes; para aristas densificadas se contrastó el error frente a la cota de perímetro y desviación de cuerda declarada. |
| HTTP/PostGIS | `test_projects_api_integration.py`: 20/20 en stack aislado con PostGIS desechable y el código actual. La primera preparación falló antes de arrancar la suite por agotamiento de los pools Docker; se eligió una subred libre y la pasada posterior aprobó completa. |
| Frontend | `npm run test:solar-analysis`, `test:solar-map`, `test:display-preferences`, pruebas pertinentes de operaciones geométricas y topografía, `typecheck` y `build` aprobados. Vite conserva el aviso informativo de chunks superiores a 500 kB. |
| Sesión GIS real | Se usó el navegador autenticado habitual, sin copiar credenciales. Los registros del backend muestran `POST /api/solar/zonal-statistics` con HTTP 200 para solicitudes hechas desde los controles de la ficha. Catálogo y productos se eligieron en la interfaz; no se simularon respuestas. |
| Resultados visibles | Jaén SARAH3 horizontal: 1.892,6 kWh/m²/año y 100 %; ERA5 horizontal: 1.833,9; SARAH3 óptimo: 2.187,7. Volver a SARAH3 recuperó su resultado temporal. Creta ERA5: 1.881,1; una intersección GEO de dos superficies produjo otra área temporal de 2,34 km² y ERA5 devolvió 1.879,8 con 100 % de cobertura. |
| Ausencia y parcialidad | Santiago SARAH3 devolvió `no_data`, sin estadísticas ni fallback; elegir ERA5 explícitamente devolvió 2.093,4 con cobertura completa. En el borde oeste de SARAH3, la respuesta fue `partial_data` con 50 % válido, superficie NoData cero y superficie exterior separada. Una parcela de Jaén dentro de una sola celda mostró desviación cero junto con la advertencia de representatividad. |
| Ciclo y visualización | Editar la geometría ocultó el resultado y habilitó un nuevo análisis; borrar el elemento retiró su resultado. El resultado siguió visible al cambiar 2D→3D→2D. Cambiar a otro proyecto descartó solo geometrías sintéticas locales no guardadas, ocultó el resultado anterior y al volver al proyecto QA quedaron 0 elementos; la pestaña anterior también se limpió sin guardar. Captura visual de la ficha con resultado real inspeccionada a ancho de panel habitual. |
| Servicios GIS | Backend reconstruido/recreado únicamente. `/health`, `/health/database` y OpenAPI solar verificados; frontend GIS actualizado por su servicio de desarrollo. PostGIS y QGIS Server no se reiniciaron; no se descargaron ni escribieron rásteres. |

El análisis topográfico real desde el navegador no se lanzó: una ejecución completada puede crear rásteres de elevación/derivados y escribir el manifiesto JSON bajo el volumen GIS habitual, lo que entraría en conflicto con la restricción de no tocar volúmenes ni escribir rásteres/datos. Sí se ejecutaron sus suites de regresión; el panel permanece independiente y visible para superficies sin guardar. Una prueba end-to-end topográfica requerirá un almacenamiento desechable explícito. No se pudo variar el viewport del navegador conectado para comprobar una ventana más estrecha; no se observó desbordamiento horizontal en el ancho habitual.

Estado registrado al cerrar el hito anterior: la implementación quedó preparada para revisión externa. El trabajo posterior aprobado se documenta en 04C.4A y 04C.4B.

## 04C.4A — Persistencia segura y versionada de análisis solares

### Alcance y decisión de modelo

La persistencia se añade en backend para geometrías guardadas. Se mantiene una tabla solar separada, `gis.geometry_solar_analyses`, porque `gis.geometry_analyses` representa trabajos topográficos con resolución métrica, procedencia de terreno y vínculos a jobs. La nueva tabla no participa en las consultas de elevación, comparaciones ni publicaciones topográficas. El proyecto se identifica mediante la FK de `geometry_id` a `gis.geometries` y desde esta a `gis.projects`.

La revisión vigente al inicio fue `0005_shared_dss_auth`; la migración incremental `0006_geometry_solar_analyses` crea únicamente la tabla e índices nuevos. Cada instantánea tiene UUID, revisión y nombre de geometría, CRS explícito `EPSG:4326`, GeoJSON, fingerprint exacto, producto y campos de consulta para fuente/plano/período/unidad/resolución angular, versiones de persistencia/resultado/algoritmo, estado, JSONB completo, formato y valor del fingerprint de ejecución, fingerprint de contenido y fechas de cálculo/guardado. El JSONB conserva el resultado sin redondeo de presentación, incluidos proveedor PVGIS 6, edición 1.0.0, variable, CRS, licencia, atribución, advertencias, nombre y SHA-256 del archivo original y del manifiesto. No se guardan rutas privadas ni píxeles/archivos raster.

La FK a `gis.geometries` usa `ON DELETE CASCADE`, coherente con los análisis de trabajo asociados a una geometría. La eliminación de proyectos sigue bloqueada mientras tengan geometrías. Las publicaciones DSS continúan como snapshots independientes y no referencian esta tabla, de modo que no cambió su garantía de supervivencia. El rol runtime `cretevalleygis_app` solo tiene `SELECT` e `INSERT` sobre la tabla solar; no tiene `UPDATE`, `DELETE` ni `TRUNCATE`. La unicidad es `(geometry_id, geometry_revision, product_id, content_fingerprint)` y el índice de historial agrupa revisión y producto, con orden por cálculo, guardado e ID.

### Fingerprints y correspondencia temporal

El endpoint temporal `POST /api/solar/zonal-statistics` conserva el cuerpo y añade `X-Solar-Execution-Fingerprint` más `Cache-Control: no-store`. El fingerprint SHA-256 usa el formato `solar-execution-v1`, que también queda en una columna explícita de la instantánea, y cubre: fingerprint de geometría, ID de producto, `schema_version=1.0`, `algorithm_version=1.0.1` y resultado validado completo, incluida identidad SHA-256 del raster y del manifiesto. No contiene timestamp.

La geometría canónica se obtiene con `ST_AsGeoJSON(geometry, 17, 0)` para recuperar todas las cifras que distinguen el valor IEEE-754. La canonicalización valida Polygon/MultiPolygon, conserva el orden de componentes, anillos y coordenadas, convierte cada número a `float.hex()`, normaliza `-0` a `+0`, y calcula SHA-256 sobre JSON UTF-8 compacto con claves ordenadas. Por eso `1` y `1.0` coinciden tras conversión binaria, el orden de claves no afecta, un ULP sí cambia la identidad, y reordenar un anillo no se interpreta como igualdad espacial. No se usa tolerancia geométrica ni se normalizan anillos.

El cliente entrega ese fingerprint solo como condición de comparación. Al guardar, el servidor lee de PostGIS la geometría y revisión, vuelve a ejecutar el motor actual con el producto fijo y el raster verificado, genera la misma huella y la compara. Si la geometría o resultado difiere, responde 409 y no guarda un resultado distinto en silencio. El fingerprint de contenido combina versión de persistencia, UUID de geometría, revisión, fingerprint geométrico, producto y fingerprint de ejecución; excluye los timestamps de guardado y cálculo. `ON CONFLICT DO NOTHING` hace que resultados idénticos concurrentes converjan en el UUID ya guardado.

### Contrato HTTP

Guardar exige sesión DSS y acceso al proyecto:

```http
POST /api/projects/{project_id}/geometries/{geometry_id}/solar-analyses
Content-Type: application/json
```

```json
{
  "geometry_revision": 3,
  "product_id": "pvgis6.annual_irradiation.sarah3.horizontal.2014-2024",
  "execution_fingerprint": "<64 caracteres hexadecimales emitidos por el servidor>"
}
```

El cuerpo estricto no acepta campos extra, estadísticas, hashes del cliente, rutas, URL de proveedor ni unidades. El servidor obtiene la geometría guardada, exige producto existente y recálculo elegible/verificado. Devuelve 201 para una instantánea nueva y 200 para una repetición idéntica. Un producto desconocido o recurso inaccesible se oculta con 404; producto conocido no elegible/no disponible o fingerprint distinto: 409; revisión obsoleta: 412; entrada inválida: 422; presupuesto: 413; lock solar ocupado: 503 con reintento; fallos internos y DB son sanitizados.

El historial se obtiene en `GET /api/projects/{project_id}/geometries/{geometry_id}/solar-analyses`, con `limit` 1–100, `offset`, `product_id`, `geometry_revision` y `current_only`. La respuesta marca revisión actual, análisis más reciente por revisión y producto y disponibilidad actual de la fuente. `GET .../solar-analyses/{analysis_uuid}` devuelve la instantánea GeoJSON y el resultado completo. La disponibilidad raster es un campo separado: un snapshot se puede leer aunque el producto ya no esté instalado. No existe eliminación individual en este hito.

### Concurrencia, autorización e historial

Los endpoints temporal y persistente llaman a `calculate_solar_result`, que adquiere el mismo lock no bloqueante por proceso y ejecuta el motor en un hilo, fuera del event loop. Una operación activa adicional recibe 503. El flujo de guardado cierra la transacción inicial antes del cálculo y abre otra corta al finalizar; en ella vuelve a comprobar propietario/administrador, pertenencia exacta proyecto–geometría, revisión y fingerprint, y bloquea brevemente las filas antes del `INSERT`. Si la geometría se edita o elimina durante el cálculo, no se asocia el resultado a la revisión nueva. El permiso también se vuelve a revisar antes de escribir.

Cada registro conserva `available`, `partial_data` o `no_data`, los valores nulos originales, cobertura, áreas, porcentajes, recuentos, representatividad y advertencias. NoData no se convierte en cero, no se mezclan fuentes y una instantánea no se vuelve elegible para DSS por guardarse. La lectura no recalcula snapshots antiguos con una versión nueva del motor. El baseline es contrato de resultado 1.0, algoritmo 1.0.1 y contrato de persistencia 1.0; las evoluciones futuras deben preservar el JSON antiguo y expresar versiones nuevas sin mutaciones destructivas.

### Validación en entornos desechables

Se usó PostGIS en tmpfs dentro de una red interna aislada. El volumen solar PVGIS existente se montó en solo lectura y los productos no se modificaron. Se ejecutó upgrade desde cero, downgrade a `0005_shared_dss_auth` y nuevo upgrade a `0006`; durante el downgrade se comprobó que la tabla nueva desaparecía, las tablas topográficas/comparaciones/publicaciones seguían y filas centinela de proyecto/geometría se conservaban. El rol app se comprobó con SELECT/INSERT permitidos y UPDATE/DELETE/TRUNCATE denegados.

`test_solar_analysis_persistence_api_integration.py` pasó sus tres casos activos: análisis real, guardado/recuperación exacta, dos productos en una revisión, idempotencia/concurrencia, paginación/filtros, rechazo de campos arbitrarios y hashes, stale revision, edición concurrente, `partial_data` real en el borde occidental SARAH3, `no_data` en Santiago y una intersección GEO guardada. Un fixture de restart también pasó antes y después de recrear el backend contra la misma DB; la segunda lectura se hizo sin montar el raster y devolvió el resultado idéntico con fuente marcada `not_installed`. La suite ASGI solar y fingerprints pasó 12/12. Las regresiones de motor, catálogo, geometría, validación, persistencia topográfica, proyectos, preparación GIS–DSS y autorización pasaron 206/206. No se ejecutó el flujo de análisis topográfico real: necesita raster y almacenamiento específicos; el test de comparación que espera ese job se omitió tras detectar que el root temporal estaba vacío. No se cambió su código.

### Estado al cierre de 04C.4A

En ese hito la migración local y el frontend seguían pendientes. El despliegue local autorizado y realizado, junto con la persistencia frontend, queda registrado en 04C.4B. En 04C.4A no se modificaron criterios DSS, publicaciones solares ni el flujo GIS de solo lectura desde Issues.


## 04C.4B — Persistencia frontend, recuperación e historial solares

### Arquitectura y flujo

El cliente localizado en `solar-analysis-persistence.ts` valida en tiempo de ejecución los contratos de listado y detalle, y al guardar envía únicamente `geometry_revision`, `product_id` y el `execution_fingerprint` recibido por `X-Solar-Execution-Fingerprint`. No envía estadísticas, cobertura ni procedencia. Acepta 201 (snapshot nuevo) y 200 (idempotente); el servidor devuelve la identidad autoritativa. Los errores HTTP y de transporte se convierten en estados localizados, incluidos conflicto de revisión, resultado incierto y reintento idempotente.

`SolarAnalysisController` conserva el fingerprint junto al resultado temporal y limita su caché en memoria por contexto y producto. `SolarAnalysisPersistenceController` separa resultados temporales, snapshots actuales recuperados, operaciones de guardado y detalle histórico; limita la caché por superficies, pagina el historial, usa `AbortController` y tokens de operación, y comprueba identidad antes y después de cada respuesta. `updateSnapshot()` reactiva la instancia después de la limpieza de efectos de React, evitando que el ciclo de efectos de desarrollo deje inoperante el controlador reutilizado.

`App.tsx` construye la identidad persistente y entrega al motor la geometría canónica de PostGIS si la superficie está guardada, elegible y sin cambios pendientes. Una geometría temporal o modificada usa la geometría local y su resultado no puede guardarse. Al abrir una ficha persistida se hidrata perezosamente el último snapshot de cada producto para la revisión actual. Cambiar de producto recupera el correspondiente sin recalcular. El historial se carga al desplegarse, pagina en el servidor y obtiene cada detalle bajo demanda; su selección no cambia la geometría ni reemplaza la recuperación actual. Los snapshots previos se conservan al editar una nueva revisión.

El panel solar incluye **Analizar superficie/Recalcular**, **Guardar análisis** cuando la identidad actual lo permite, cobertura y representatividad, estado de recuperación, historial filtrable por producto/revisión/actualidad y regreso a la revisión actual. La etiqueta de disponibilidad describe el catálogo presente; no afirma que el raster instalado hoy coincida con el hash histórico. El análisis solar continúa separado del topográfico y del WMS. No se añadieron criterios solares DSS ni publicaciones.

### Migración y servicios locales

La base local estaba en `0005_shared_dss_auth`; antes de aplicar el cambio se verificaron el contenedor y volumen PostGIS activos, salud, cadena de revisiones y un dump privado restaurable. En una base desechable se probó la cadena hasta `0006_geometry_solar_analyses`, sus índices y restricciones y los permisos del rol de aplicación. Se aplicó exclusivamente `0006_geometry_solar_analyses` mediante el servicio Compose `db-migrate`, sin `upgrade head`, downgrade habitual ni recreación de PostGIS. La revisión final es `0006_geometry_solar_analyses`; la tabla solar existe con índices de clave primaria, historial y unicidad de contenido. `cretevalleygis_app` tiene SELECT/INSERT y no UPDATE/DELETE/TRUNCATE.

En el control de conservación inmediatamente posterior a la migración se mantuvieron los conteos existentes: 5 proyectos, 6 geometrías, 2 análisis topográficos, 2 comparaciones objetivas, 9 filas de publicación y 0 lectores de publicación. Después se creó exclusivamente para la validación un proyecto GIS sintético con una geometría guardada, editada de revisión 1 a 2, y tres snapshots solares; no se alteraron los proyectos previos. Se reconstruyó y recreó solo el backend GIS, y se reinició solo el frontend GIS. `/health`, `/health/database`, OpenAPI y las rutas de persistencia respondieron correctamente. PostGIS conservó el volumen y QGIS Server, DSS y los demás servicios permanecieron activos.

### Validación

| Área | Evidencia |
| --- | --- |
| Frontend | `npm run typecheck`, `test:solar-analysis`, `test:solar-persistence`, `test:solar-map`, `test:display-preferences`, `test:projects-api`, `test:persistent-analyses`, `test:shared-session`, regresiones de operaciones geométricas y `npm run build` aprobados. La build mantiene el aviso de Vite sobre chunks mayores de 500 kB. El controlador incluye regresión para limpieza/reactivación del efecto y para invalidar una página de historial después de guardar. |
| Backend solar | Sobre el código final, `test_solar_*.py`: 81 pruebas, 75 aprobadas y 6 omitidas al repetir dentro del contenedor sin `API_TEST_BASE_URL` ni el fixture de reinicio. La suite nueva de carreras pasó 5/5. En la ejecución HTTP/PostGIS desechable configurada, `test_solar_analysis_persistence_api_integration.py` ejecutó 6 casos: 4 aprobados y 2 omitidos por el fixture de reinicio independiente. |
| Regresiones | Suite agrupada de persistencia solar/topográfica, autorización compartida, GIS–DSS, geometrías, proyectos y modelos: 170 aprobadas, 9 omitidas. Integración de proyectos: 20/20. Integración topográfica real en el stack desechable: 2/2 tras montar el directorio de manifiestos en almacenamiento efímero. El descubrimiento completo no se completó; se interrumpió al atascarse en una prueba de job topográfico cuyo primer intento tenía su directorio de salida de solo lectura. No se declara aprobada la suite completa ni la comparación objetiva real. |
| Navegador GIS autenticado | En el proyecto sintético, `SARAH3 · horizontal` y `ERA5 · horizontal` devolvieron 201 al guardarse. Tras recargar y reabrir, ambos se recuperaron sin recalcular. Editar y guardar la geometría creó la revisión 2; las entradas de la revisión 1 aparecieron como históricas. Se guardó además SARAH3 para la revisión 2. La selección histórica y el regreso a la actual se comprobaron en pantalla. El análisis permaneció disponible al cambiar 2D→3D→2D y al activar/desactivar la capa visual solar. |
| Estados especiales | Santiago/SARAH3 mostró `no_data` sin fallback en la interfaz, como resultado temporal no guardable mientras la geometría estaba sin guardar. Una intersección GEO creada con las operaciones habituales produjo una geometría temporal que se analizó con SARAH3, 100 % de cobertura. El intento del polígono parcial en el borde occidental desde la interfaz mostró un error genérico de procesamiento; por tanto, el estado `partial_data` se acredita con la integración HTTP/PostGIS desechable, no con esa sesión de navegador. |
| Coexistencia topográfica | En PostGIS desechable, una instantánea topográfica real y snapshots solares coexistieron para la misma geometría sintética. El raster topográfico se montó de solo lectura y los manifiestos se escribieron en tmpfs; no hubo escrituras raster en el volumen habitual. |
| Interfaz estrecha | Se probó un viewport móvil temporal de 640×800 y se restauró el tamaño normal. El panel se pudo desplazar internamente y no hubo desbordamiento horizontal del documento; los controles del mapa quedaron parcialmente ocultos por el panel abierto, como corresponde al diseño móvil. |

No se leyó `.env`, ni se copiaron cookies, tokens o cabeceras. No se descargaron ni modificaron productos PVGIS, no se escribieron rásteres en volúmenes habituales y no se recreó ni eliminó ningún volumen. El proyecto persistido de validación queda como evidencia sintética; las geometrías temporales y la intersección se mantuvieron sin guardar.

### Estado de revisión

La persistencia solar frontend queda preparada para revisión externa en `feat/gis-dss-integration`. DSS no recibe criterios solares, rendimiento fotovoltaico ni publicaciones. La preparación de 04C.5 se limita a que el backend exponga snapshots completos, versionados y recuperables; cualquier elegibilidad DSS requiere un hito posterior y aprobación externa. La cobertura parcial desde navegador y las dos pruebas de reinicio omitidas deben quedar explícitas en la revisión.


## 04C.4B.1 — Estabilización de persistencia solar antes de DSS

### Checkpoint y alcance

Microhito en `feat/gis-dss-integration`, con GIS en `ba05da00773d48cf9d38b7e001f10c40a76208fd` y DSS en `0640244f45df55831a3f9d67cc61ba51165b5fc9` al comenzar. Se mantuvo aparte y sin cambios el ajuste local previo de `Frontend/src/components/DrawingToolbar.tsx`. DSS solo recibe este seguimiento; no se inició 04C.5 ni se tocó una migración.

### Ciclo de vida y geometrías

El controlador solar ahora deja terminar lecturas que pertenecen a una identidad de geometría aún válida aunque se seleccione otra superficie; las respuestas tardías siguen sujetas a contexto, sesión, revisión y geometría. Las escrituras confirmadas sobre otra superficie completan su estado; una respuesta perdida queda incierta y se resuelve al consultar historial. Edición, borrado y cambio de contexto invalidan las operaciones afectadas. Hidratación e historial ya no borran snapshots recibidos por guardados más recientes: generaciones por producto y orden `(calculated_at, saved_at, id)` reconcilian ambos órdenes de llegada. Cada detalle recuperado verifica proyecto, geometría, revisión local y del servidor, producto, identidad y condición de último snapshot. Los históricos pueden leerse sin marcarlos actuales.

Sin catálogo activo, los productos de snapshots recuperados se pueden seleccionar para leerlos; esa recuperación no autoriza nuevos cálculos. La creación de geometría dibujada compara la respuesta con una equivalencia espacial acotada (`1e-7°`) y concilia una creación incierta con el registro confirmado, en vez de comparar de forma binaria cifras alteradas por la serialización Web Mercator/WGS84/PostGIS. PATCH conserva la comparación más estricta.

### Diagnóstico reproducible de `partial_data`

La geometría de QA se recuperó del proyecto sintético, no de coordenadas privadas. El producto era `pvgis6.annual_irradiation.sarah3.horizontal.2014-2024`; el anillo WGS84 guardado fue `(-65.05389401812786,-0.0021897741175394)`, `(-64.94707704526185,-0.0021897741175394)`, `(-64.94707704526185,0.05121870549326957)`, `(-65.05389401812786,0.05121870549326957)`, cierre al primer punto. El POST de navegador `POST /api/solar/zonal-statistics` devolvió inicialmente HTTP 500 y la ficha mostró el error genérico. El error interno fue `processing_error: Raster cell areas do not reconcile with the geometry inside the product extent.`

El área ya recortada era `34,792,013.1740036 m²`; seis intersecciones de celdas reconstruían `34,792,013.17401159 m²`, una diferencia de `7.9870224 × 10⁻⁶ m²`. La tolerancia vigente es `1 × 10⁻⁶ m²` para esa escala. No era una ventana raster incompleta, NoData ni respuesta HTTP 200 rechazada por el cliente: la pérdida de precisión venía de operaciones GEOS con coordenadas CEA globales a millones de metros del origen.

El motor traduce geometría, extensión y celdas a coordenadas locales centradas en el sobre CEA de la geometría antes del overlay; restaura el desplazamiento del centroide antes de convertirlo a WGS84. La reconciliación, el área mínima, el estado `partial_data` y los porcentajes no se relajaron. Como cambió el cálculo numérico, el algoritmo pasa de `1.0.1` a `1.0.2`; el esquema permanece `1.0`. Snapshots `1.0.1` siguen visibles en el historial y no se migraron ni recalcularon.

La reproducción corregida devuelve `partial_data`, seis celdas válidas y `49.545454545440414 %`: total `70,222,411.91086274 m²`, dentro de extensión y válido `34,792,013.17400844 m²`, NoData `0 m²` y exterior `35,430,398.73685431 m²`. El contrato frontend mantiene límites de tolerancia (absoluto `1e-6 m²`, relativo `5e-9`, 64 ULP, desviación de borde `0.1 m`, límites de superficie celular), pero no exige coincidencia literal del texto descriptivo de la fórmula. El fixture nuevo contiene esta respuesta real y sintética de algoritmo `1.0.2`; se conserva el fixture real `1.0.1` para compatibilidad histórica.

### Validación final

| Área | Evidencia |
| --- | --- |
| Backend zonal/API/fingerprints/carreras | 56 pruebas unitarias aprobadas en el backend actualizado; incluye la reproducción oeste exacta y conserva `partial_data`. |
| Persistencia HTTP/PostGIS | Clase de integración: 4 aprobadas y 1 omitida, la comprobación de reinicio ya validada en 04C.4A. Incluye lectura/escritura reales, concurrencia de revisión, `no_data`, parcial y coexistencia con snapshot topográfico para una geometría. Raster de solo lectura, manifiestos temporales y PostGIS en tmpfs independiente. |
| Comparación objetiva | `ObjectiveComparisonApiIntegrationTests`: 2/2 aprobadas en el mismo stack aislado, con datos topográficos locales en solo lectura y sin añadir criterios solares. |
| Frontend | `test:solar-analysis`, `test:solar-persistence`, `test:solar-map`, `test:projects-api`, `test:persistent-analyses`, `test:shared-session`, `test:objective-criteria`, `test:geometry-operations` (10/10), `test:geometry-buffer` (4/4), `typecheck` y `build` aprobados. Vite mantiene el aviso de chunks >500 kB. |
| Navegador GIS autenticado | Tras corregir y recrear solo el backend GIS, `POST /api/solar/zonal-statistics` respondió HTTP 200; el parcial se mostró, `POST .../solar-analyses` respondió 201 y tras recargar se recuperó desde `GET .../solar-analyses` y su detalle. La interfaz mostró 49.5 %, seis celdas, 34.79 km² válidos, 35.43 km² fuera de extensión y 0 m² NoData. Un `GET` posterior abrió como histórico una revisión 1 `1.0.1` mientras la actual era la 2. |
| Otros estados en navegador | ERA5 analizado explícitamente sobre la geometría parcial resultó `available`, 100 % y cuatro celdas. Un polígono sintético dibujado en la zona sin cobertura SARAH3 devolvió `no_data`, 0 celdas, 0 % y 74.28 km² fuera de extensión; elegir ERA5 de forma explícita devolvió `available`, 100 % y cuatro celdas. Una segunda geometría dibujada se guardó con respuesta de creación confirmada. La selección de producto no activa fallback automático. |

El proyecto de QA preexistente se conservó y ahora contiene tres geometrías sintéticas; Area 5 conserva el snapshot parcial, Area 4 conserva las revisiones anteriores y la geometría de la prueba sin cobertura no tiene snapshot solar. No se borraron snapshots, fuentes raster, publicaciones, proyectos ni volúmenes. PostGIS habitual y QGIS Server, DSS backend/frontend y servicios de modelos permanecieron activos; se recreó solo el backend GIS y el frontend de desarrollo ya montaba el código local. WMS y capas base no se modificaron.

Limitación: no se lanzó un análisis topográfico real desde el navegador habitual porque escribiría derivados/manifiestos en el volumen GIS persistente. Sí pasaron comparación objetiva y coexistencia solar/topográfica sobre infraestructura efímera. No se hizo la prueba del fixture de reinicio de nuevo por no cambiar el almacenamiento backend.

### Propuesta 04C.5A (sin implementación)

Identificar cada criterio solar por ID estable del producto PVGIS y plano (`horizontal` u `optimal_surface_tilt`), no por etiqueta visible. Mantener unidad `kWh/m²/year` y maximizar el valor. Exigir política de cobertura explícita y umbral acordado; marcar representatividad `single_cell` como advertencia/posible inelegibilidad según política aprobada. Solo comparar alternativas de igual producto, plano, unidad, esquema y versión de algoritmo, usando snapshots del último cálculo de la revisión actual. `no_data` y superficies ausentes son “no comparable” por defecto, sin imputación ni fallback. Preservar proveedor/edición, periodo, hashes del archivo y manifiesto, método, cobertura y revisión como procedencia; congelar el snapshot seleccionado y su identidad al publicar. Esperar revisión externa antes de iniciar este trabajo.

## 04C.5A — Contrato interno y elegibilidad solar para DSS

### Alcance y arquitectura

El backend GIS define cuatro criterios solares internos y un resolvedor de snapshots en `Backend/app/solar_objective_criteria.py`. El catálogo se construye a partir de `solar_products.PRODUCTS`, `IRRADIATION_ARCHIVE` y la edición PVGIS existentes; no replica manualmente el catálogo de productos. El módulo no añade rutas, no agrega criterios a `objective_criteria.py` y no cambia `objective_comparisons.py`, `issue_preparation.py`, matrices publicadas, frontend, Decision Plugins ni código de producto DSS. Por tanto, las definiciones no están seleccionables en endpoints o publicaciones existentes.

Catálogo interno `solar-objective-criteria-1.0.0`; versión de definición `1.0.0`; método de extracción `result.statistics.weighted_mean`; política inicial `solar-objective-eligibility-1.0`. Los identificadores son ASCII minúsculo separado por guiones y caben en el límite interno adoptado de 128 caracteres; el más largo tiene 57. El producto y plano siguen siendo campos propios, con el ID oficial como identidad:

| Criterio | ID | Producto PVGIS exacto | Fuente / plano | Longitud |
| --- | --- | --- | --- | ---: |
| Irradiación media anual ERA5 horizontal | `solar-irradiation-mean-pvgis6-era5-horizontal-2014-2024` | `pvgis6.annual_irradiation.era5.horizontal.2014-2024` | ERA5 / `horizontal` | 55 |
| Irradiación media anual ERA5 inclinación óptima | `solar-irradiation-mean-pvgis6-era5-optimal-2014-2024` | `pvgis6.annual_irradiation.era5.optimal_surface_tilt.2014-2024` | ERA5 / `optimal_surface_tilt` | 52 |
| Irradiación media anual SARAH3 horizontal | `solar-irradiation-mean-pvgis6-sarah3-horizontal-2014-2024` | `pvgis6.annual_irradiation.sarah3.horizontal.2014-2024` | SARAH3 / `horizontal` | 57 |
| Irradiación media anual SARAH3 inclinación óptima | `solar-irradiation-mean-pvgis6-sarah3-optimal-2014-2024` | `pvgis6.annual_irradiation.sarah3.optimal_surface_tilt.2014-2024` | SARAH3 / `optimal_surface_tilt` | 54 |

Los cuatro tienen categoría `solar`, nombre visible `Energía solar`, unidad `kWh/m²/year`, periodo `2014-2024`, geometrías `Polygon`/`MultiPolygon` y recomendación de maximizar, sin imponerla al modelo de preferencias. El valor es irradiación media anual ponderada por el área de intersección geográfica con celdas válidas. No es generación eléctrica, potencia, rendimiento de una instalación, viabilidad económica ni suma acumulada de once años. `optimal_surface_tilt` identifica el raster PVGIS inclinado óptimamente; no una optimización de instalación individual. No se convierte ni redondea el valor.

### Resolución, identidad y autorización

`resolve_solar_objective_criteria(connection, principal, alternatives, criterion_ids)` consume referencias de proyecto, geometría y revisión; no recibe números ni procedencia desde el cliente. Ejecuta una consulta PostgreSQL acotada para leer permisos, revisión geométrica actual, último snapshot actual por geometría/producto y existencia de historial obsoleto. Una búsqueda `LATERAL ... LIMIT 1` usa el orden `calculated_at DESC, saved_at DESC, id DESC` y el índice histórico existente; solo carga el JSONB del producto pedido. No recorre el historial completo, no recalcula y no abre el raster. El límite es 200 alternativas, 100 criterios y 20.000 celdas; la consulta obtiene como máximo los productos PVGIS distintos solicitados (cuatro en el catálogo actual) por alternativa.

Se verifica proyecto–geometría, propietario conforme a `can_access_owned_resource`, revisión y producto. Los recursos inaccesibles se ocultan como no encontrados. Un snapshot de otra revisión nunca sustituye al actual. Si el snapshot actual más reciente falla el contrato, se devuelve el motivo de incompatibilidad y no se retrocede silenciosamente a otro snapshot anterior. La disponibilidad actual del raster, QGIS Server, WMS o catálogo no invalida una instantánea histórica: la procedencia registrada se usa sin afirmar que el archivo se volvió a leer.

La huella topográfica continúa siendo SHA-256 de EWKB PostGIS, igual que en comparación/preparación. La huella solar se valida por separado con el fingerprint canónico solar de GeoJSON y binary64, tanto para la geometría persistida actual como para `geometry_snapshot`. Ambas deben identificar la misma geometría exacta; no se comparan como hashes intercambiables ni se usa tolerancia espacial. También se vuelven a verificar el fingerprint de ejecución `solar-execution-v1` y el fingerprint de contenido persistido.

### Elegibilidad y compatibilidad

La celda conserva separadamente `value`/`reference_value`, `evaluation_value`, estado del dato, elegibilidad individual, compatibilidad del conjunto y motivo estable. Solo queda evaluable si el producto exacto, contrato, identidad geométrica, procedencia, método y estadísticas son válidos; el snapshot pertenece a la revisión actual; el estado es `available`; hay cobertura completa según la reconciliación numérica aprobada; existe al menos una celda válida y `weighted_mean` es finito y no negativo. El cero es válido. `null`, NaN, Infinity, superficie incoherente o ausencia no se convierten en cero.

`partial_data` puede conservar su media como referencia informativa, pero `evaluation_value` permanece nulo. `no_data` conserva cero celdas y medias nulas. No se aplica umbral porcentual inventado, imputación, promedio entre alternativas ni fallback entre ERA5 y SARAH3. `single_cell` es individualmente elegible conforme a la política inicial, pero conserva la advertencia obligatoria sobre variabilidad intrapíxel; `multiple_cells` también puede ser elegible; `none` no. Cobertura completa no implica idoneidad técnica de una instalación.

La compatibilidad tiene una firma SHA-256 determinista por criterio, definición, política, producto, proveedor, versión/edición, fuente, variable, plano, periodo, unidad, CRS/resolución angular, semántica de píxel, metadatos de raster, hash del raster original, hash del manifiesto, esquema, algoritmo y método (incluidas tolerancias numéricas). La prosa `formula` explicativa no forma parte de la firma. No se incluyen geometría, UUID de snapshot, fechas, estadísticas, extensión, celdas o dimensiones locales, que pueden variar legítimamente. La diferencia de raster o manifiesto permanece incompatible aunque parezca administrativa, hasta demostrar su significado y aprobarlo.

El estado de cada alternativa se evalúa individualmente y luego se compara en todo el conjunto, sin agrupar solo por proyecto. Así, dos proyectos autorizados del mismo usuario pueden ser comparables; una definición 1.0.1 en un proyecto y 1.0.2 en otro resulta incompatible. Las versiones 1.0.1 y 1.0.2 siguen resolubles individualmente y no se reescriben, pero no se mezclan bajo esta política. Un conjunto con snapshot ausente, inválido, parcial o sin datos no habilita automáticamente el valor de las otras alternativas.

### Procedencia conservada

Cada celda incluye ID/versión/política de criterio; proyecto, geometría y revisión; hashes topográfico y solar con formatos separados; snapshot, fingerprint de ejecución y contenido; tiempos de cálculo y guardado; producto PVGIS, proveedor, edición, fuente, variable, plano, periodo y unidad; resolución angular, CRS, semántica de píxel; SHA-256 del raster y manifiesto; esquema, algoritmo y método; áreas/porcentajes de cobertura, recuentos, calidad, representatividad y advertencias; y firma de compatibilidad. No se emiten rutas privadas, credenciales ni campos topográficos ficticios. El estado operativo de la fuente se informa como no reconsultado.

### Integración posterior, no implementada

04C.5B deberá añadir el catálogo a selección GIS, mostrar disponibilidad/cobertura/representatividad por alternativa, consultar snapshots guardados y validar compatibilidad multiproyecto. No deberá habilitar finalización solar hasta que el freeze de publicación esté listo. 04C.5C deberá extender las publicaciones ya existentes para congelar snapshots y fingerprints, validar la firma global y conservar valores/procedencia aunque se edite o elimine la geometría de trabajo. En DSS, los puntos a revisar serán `resolveGisIssueSources.js` (compatibilidad actual por unidad, `definition_version` y `method`, más la procedencia predominantemente topográfica), `gisPublicationClient.js` (normalización de definición/celdas) y `issueDrafts/generate.js` (definiciones compartidas entre publicaciones). La futura integración verificará también `compatibility_sha256` del conjunto; no se cambia ahora el cliente, preparación, publicación ni finalización.

### Validación y estado de cierre

Las pruebas nuevas viven en `test_solar_objective_criteria.py` y `test_solar_objective_criteria_postgres.py`. En el contenedor desechable, las pruebas focalizadas de motor solar/API, catálogo, fingerprints, carreras, criterios, preparación GIS–DSS, geometrías, autorización y el nuevo contrato aprobaron **207/207**. La suite PostgreSQL del resolvedor aprobó **2/2** con proyectos/snapshots temporales: multiproyecto autorizado, selección por producto y orden temporal, snapshot más reciente parcial sin fallback a un anterior elegible, intersección GEO, ausencia/no-data, single-cell y propietario distinto. La integración HTTP de persistencia solar aprobó **3/3** (ronda de productos, historial/overlay y carrera de revisión); el contrato existente de comparación de más de ocho alternativas aprobó **1/1**. Todo corrió con PostgreSQL 18/PostGIS 3.7 en almacenamiento tmpfs y los rásteres montados en solo lectura.

Ejemplos observados durante las llamadas HTTP reales y luego guardados como snapshots en esa pila, sin redondear `weighted_mean`:

| Caso | Producto | Estado y cobertura válida | Celdas válidas | Media `kWh/m²/year` | Resolución solar |
|---|---|---:|---:|---:|---|
| Jaén, horizontal | SARAH3 | `available`, 100 % | 1 | `1892.6124267578125` | Elegible con advertencia `single_cell` |
| Jaén, horizontal, seleccionado explícitamente | ERA5 | `available`, 100 % | 1 | `1833.9095458984375` | Elegible con advertencia `single_cell` |
| Borde de cobertura SARAH3 | SARAH3 | `partial_data`, 49.9999999999944 % | 1 | `1767.864013671875` | Solo referencia; sin valor evaluable |
| Santiago, fuera de SARAH3 | SARAH3 | `no_data`, 0 % | 0 | `null` | No elegible; sin sustitución por cero |
| Polígono pequeño en Creta | SARAH3 | `available`, 100 % | 1 | `1964.00146484375` | Elegible con advertencia `single_cell` |

Se omitieron los escenarios de reinicio de backend y la integración topográfica real de comparación: no cambió su código y la comparación topográfica real quedó validada en 04C.4B.1. No se repitió el caso de coexistencia solar/topográfica. No se ejecutaron pruebas frontend ni DSS porque este hito no modifica sus productos. No se registra una suite completa de todos los módulos de integración.

04C.5A no añadió migración, endpoint, índice ni dependencia. La ampliación de preparación GIS descrita a continuación pertenece exclusivamente a 04C.5B; no se ha iniciado 04C.5C ni se han incorporado valores solares a publicaciones o matrices DSS.

## 04C.5B — Preview solar en preparación GIS–DSS

### Alcance y contratos

La preparación utiliza un catálogo aislado en `GET /api/issue-preparation/catalog`. Combina las definiciones tradicionales sin alterar `/api/objective-criteria` con las cuatro definiciones generadas por `solar_objective_criteria.py`. El contrato `issue-preparation-catalog-1.0.0` marca todos los criterios con capacidad de preview y, para los cuatro solares, `publication_available: false`, producto, fuente, plano, periodo, método, política de elegibilidad, geometrías y dirección recomendada.

`POST /api/issue-preparation/preview` conserva su forma de selección y acepta IDs tradicionales y solares. `IssuePreviewSelection` tiene una allowlist propia y aplica el presupuesto global de 20.000 celdas. La publicación continúa validándose con `IssuePublicationSelection`, que solo admite `CRITERION_BY_ID`; una petición HTTP del servicio DSS con cualquier ID solar falla con 422 antes de insertar publicaciones. La ruta general de comparación objetiva tampoco incorpora los criterios solares.

El contrato `issue-preparation-preview-1.0.0` conserva el orden pedido y devuelve proyecto, geometría, revisión actual y matriz compacta. Cada celda solar separa `reference_value`/`value` de `evaluation_value`, incluye elegibilidad individual, compatibilidad del conjunto, cobertura, recuentos, representatividad, avisos y procedencia compacta. `compatibility` resume por criterio los recuentos individuales, completos, parciales, sin datos, pendientes, incompatibles y evaluables. Las geometrías, rutas privadas y detalles repetidos del raster no se devuelven. La preparación normaliza `dependencies` solares ausentes a `[]` y conserva el `product_id` canónico de la definición incluso cuando falta un snapshot.

### Consistencia, autorización y costes

El endpoint abre una única transacción `REPEATABLE READ READ ONLY`, valida propiedad y versión geométrica y resuelve las comparaciones tradicionales existentes. Si hay criterios solares, llama una sola vez a `resolve_solar_objective_criteria()` con todas las alternativas de todos los proyectos. El resolvedor lee el snapshot más reciente de cada producto para la revisión actual; no usa GDAL, descarga datos, calcula análisis ni crea snapshots. Una versión de geometría obsoleta mantiene el conflicto HTTP 412. El backend aplica el límite matricial global y el tamaño de respuesta existente.

La interfaz valida catálogo y preview en tiempo de ejecución. Distingue la disponibilidad de una celda de la elegibilidad global, presenta valores parciales como informativos, conserva `null`, enseña cobertura efectiva, celdas válidas, representatividad y la advertencia `single_cell`. No calcula valores ni lee cachés temporales de análisis. El preview se cancela al cambiar alternativas, contexto o draft; hay actualización explícita para snapshots guardados durante la sesión.

Los criterios solares seleccionados se conservan temporalmente en GIS y no se escriben en el draft DSS. La interfaz informa esa limitación y bloquea “Generar y abrir DSS” si queda algún criterio solar. Si un draft ya contiene un ID solar por otra vía, no se elimina en guardados ordinarios: la generación queda bloqueada y retirar el criterio es una acción explícita. Los criterios tradicionales y alternativas mantienen su flujo. El backend sigue siendo la barrera efectiva frente a publicación solar directa.

### Validación ejecutada

- Backend unitario/HTTP: `test_issue_preparation.py`, **10/10** tras el ajuste de contrato; incluye catálogo, allowlists distintas, autenticación, preview multiproyecto, orden mixto, referencia frente a evaluación, cero tradicional, identidad de producto cuando falta un snapshot, transacción de lectura y rechazo HTTP de publicación.
- Elegibilidad del resolvedor: `test_solar_objective_criteria.py`, **19/19**, incluidos algoritmos históricos, incompatibilidad global, parcial, producto incorrecto, sin datos y single-cell.
- PostgreSQL/API de QA: `test_solar_objective_criteria_postgres.py`, **2/2** en PostGIS 18/PostGIS 3.7 efímero. Con datos PVGIS reales se consultaron dos proyectos, cuatro criterios solares y uno tradicional; se verificaron cobertura parcial, `no_data`, snapshot ausente, `single_cell`, versión geométrica obsoleta (412) y publicación directa solar rechazada (422). El número de snapshots solares y publicaciones antes y después fue idéntico.
- El preview multiproyecto de dos alternativas y cinco criterios tardó **95,4 ms** en esa instancia local de QA. Esta medición es puntual, no un objetivo de latencia ni una prueba de carga.
- Suite backend completa: **326 aprobadas, 42 omitidas** por requerir servicios externos.
- Frontend: `npm run test:issue-preparation` **4/4**, `npm run typecheck` aprobado y `npm run build` aprobado. Vite avisó de chunks ya superiores a 500 kB.

El PostGIS usado por QA vivió en tmpfs dentro de una red Docker interna. El volumen local de productos raster se montó en solo lectura; el workspace también se montó en solo lectura en las ejecuciones de prueba. No se aplicaron migraciones a la base GIS habitual ni se alteraron snapshots solares. El backend GIS local actualizado respondió 200 en `/health` y `/health/database`; PostGIS, QGIS Server, QWC2, frontend GIS y los servicios DSS se mantuvieron activos.

La comprobación visual autenticada se hizo el 6 de diciembre sobre el borrador sintético existente de QA. Aparecieron los cuatro criterios PVGIS y su nota de periodo/unidad/recomendación; la matriz real mostró `0 de 3` snapshots disponibles y los motivos por alternativa. En el resumen se comprobó el aviso de selección temporal y que “Generar y abrir DSS” permanecía deshabilitado. Tras recargar y recuperar el borrador, el criterio solar ya no estaba seleccionado, confirmando que no se escribió en el draft DSS. La selección tradicional y las tres alternativas originales quedaron restauradas. No se generó ni publicó ningún Issue.

### Preparación de 04C.5C

04C.5C deberá congelar el snapshot solar y su `solar_content_fingerprint` al publicar; volver a validar la firma global de compatibilidad sin consultar el último snapshot de forma silenciosa; extender `gisPublicationClient.js` y `resolveGisIssueSources.js` para producto, algoritmo, elegibilidad y procedencia solar; y probar `issueDrafts/generate.js` frente a versiones incompatibles y ediciones/eliminaciones de geometrías. También deberá conservar publicaciones históricas y permitir la lectura de valores congelados. Hasta completar y revisar ese trabajo, no se publicarán ni finalizarán Issues solares.

## 04C.5C.1 — Publicaciones solares inmutables (backend GIS; DSS aún no consume v1.2)

### Contrato de preparación

Se amplía exclusivamente `/api/issue-preparation/preview` y la publicación de selecciones de drafts. No cambia `/api/objective-comparisons`, el catálogo objetivo general ni la generación DSS. El preview conserva el orden recibido y añade `preparation_format_version: "issue-preparation-sha256-v1"`, `preparation_fingerprint` y `solar_publication_eligibility` (`not_requested`, `eligible` o `blocked`, con motivos). Una consulta de solo criterios tradicionales también devuelve el formato y fingerprint versionados.

El fingerprint es `SHA-256(canonical_json_bytes(identity))`. La canonicalización usa JSON UTF-8, claves ordenadas, separadores compactos y `allow_nan=false`. La identidad vincula el ID del actor autenticado; alternativas ordenadas con proyecto/geometría, `version` recibido, `geometry_revision`, SHA-256 de EWKB PostGIS (`sha256-postgis-ewkb-v1`) y, para polígonos, SHA-256 de GeoJSON coordenada-binary64 solar (`sha256-solar-canonical-geojson-binary64-v1`); criterios ordenados y campos científicos de sus definiciones/versiones; versiones de catálogo; política solar; firmas/estado de elegibilidad global; y por celda solar, UUID exacto, producto, revisión, fingerprint de ejecución/formato, fingerprint de contenido/formato, valor de referencia, valor evaluable, elegibilidad individual/global y estado. Los valores y procedencia tradicionales se enlazan mediante el SHA-256 de su matriz canónica ordenada (`traditional_reviewed_cells_identity`).

No se incluyen nombres traducidos, campos de presentación ni valores redondeados. No se crean timestamps por la petición; los `calculated_at`/`saved_at` históricos que ya son parte de la procedencia tradicional se mantienen en la celda revisada. El fingerprint identifica contenido revisado; no autentica al cliente ni concede acceso. GIS vuelve a validar actor, proyectos, geometrías, snapshots y selección antes de aceptar la publicación.

La interfaz habitual sigue teniendo `publication_available: false` para los cuatro productos solares. El preview sigue siendo solo lectura y no escribe snapshots. Para publicación futura, DSS debe solicitar un preview exacto con sus alternativas y criterios finales, conservar el fingerprint junto a la revisión del draft y enviarlo al servicio GIS. IDs, estadísticas, valores y procedencia suministrados por el cliente no forman parte del contrato de publicación.

### Publicación solar y conflicto

`POST /api/issue-preparation/publications` conserva `draftId`, `draftVersion`, `alternatives` y `criteria`; acepta `preparationFingerprint` solo como SHA-256 minúsculo de 64 hexadecimales. Es obligatorio si hay cualquier criterio solar y no hace falta para selecciones tradicionales. El modelo estricto prohíbe campos extra: una petición no puede introducir `solar_snapshot_id`, `statistics`, valores ni procedencia. Solo se permite el origen de autenticación `dss_service` con su token interno y actor. No se añade ruta pública.

Dentro de una transacción, GIS bloquea proyecto y geometrías seleccionadas con el mecanismo existente, recalcula las celdas tradicionales y resuelve una sola vez todos los criterios solares sobre todas las alternativas de todos los proyectos. La fila `geometry_solar_analyses` es append-only para el rol de aplicación (`SELECT`/`INSERT`, sin `UPDATE`/`DELETE`); por ello el resolvedor no necesita privilegios de bloqueo de filas que exigirían permisos de escritura adicionales. Lee los UUID elegidos en una sola sentencia y el archivador vuelve a leer exclusivamente esos UUID, nunca el “último” análisis. GIS canonicaliza la misma identidad que el preview y compara con `preparationFingerprint` antes de comprobar que cada criterio seleccionado sea completamente evaluable. Cambio desde el preview: HTTP 409 `preparation_changed`, sin escritura; geometría con `version` desactualizada: HTTP 412; criterio solar parcial, sin datos, ausente, incompatible o no evaluable: HTTP 422 `solar_criteria_not_publishable` con criterio/geometría/motivos.

El punto de consistencia es la sentencia del resolvedor dentro de la transacción, después del bloqueo de geometrías. Si un nuevo snapshot se confirma antes de esa sentencia, el resolvedor lo elige y el fingerprint anterior entra en conflicto. Si se guarda después, la publicación mantiene el UUID ya resuelto: no bloquea la inserción de cálculos, no vuelve a elegir “el último” durante el archivado y no afirma que el snapshot siga siendo el más reciente tras el commit. El archivador consulta por esos UUID concretos, comprueba proyecto/geometría/revisión/producto y fingerprints, recalcula el fingerprint de GeoJSON congelado y verifica igualdad exacta entre `cell.value`, `cell.evaluation_value` y `result.statistics.weighted_mean`.

La compatibilidad se evalúa globalmente antes de separar documentos por proyecto. Cada documento conserva la misma identidad conjunta, firmas globales por criterio y la lista ordenada de celdas solares revisadas; no se crea publicación parcial si una alternativa de cualquier proyecto falla. Algoritmos 1.0.1 y 1.0.2 siguen resolviéndose individualmente; una mezcla no produce firma global compatible.

### Documento congelado y recuperación

Las publicaciones tradicionales siguen en `objective-comparison-publication-1.1` y sus IDs UUIDv5 conservan exactamente la identidad previa. Si hay criterios solares, la misma fila JSONB usa `objective-comparison-publication-1.2`, con `solar_analyses`, `solar_compatibility` y `preparation_identity`. El `comparison` mixto usa `issue-preparation-comparison-1.0`; cada celda solar contiene `product_id`, unidad, `value` autorizado, `reference_value` informativo, `evaluation_value`, política, versión, elegibilidad, firma global y `provenance.source_kind: "solar_analysis_snapshot"`.

`solar_analyses` conserva el UUID original, proyecto/geometría/revisión, producto, fuente/edición/plano/periodo/unidad/resolución, esquema/algoritmo, hashes de ejecución/contenido, `calculated_at`/`saved_at` originales y el resultado JSONB completo. Ese resultado mantiene estadísticas binarias sin redondeo, cobertura, calidad, representatividad, avisos, identidad/hash del GeoTIFF y manifiesto, licencia y atribución. No copia rutas privadas ni bytes de raster. `geometry_snapshot_reference` enlaza inequívocamente con la geometría GeoJSON congelada en `comparison.alternatives`; archiva por separado ambos formatos de hash y nunca los compara directamente. Se evita duplicar la geometría completa dentro de cada snapshot.

En `completeness`, `analysis_count` y sus contadores siguen significando únicamente trabajos topográficos de `analyses`. Los documentos 1.2 añaden `solar_cell_count`, `solar_snapshot_count`, `solar_evaluation_eligible_count` y `solar_single_cell_warning_count`; `cell_count` incluye todas las celdas. La cobertura, representatividad y advertencias permanecen dentro de la celda y resultado solares. Un resultado `single_cell` es publicable si satisface la política y conserva su aviso; `partial_data` y `no_data` no se convierten en valores de evaluación.

Las publicaciones se insertan en la tabla existente, todas dentro de la misma transacción; se verifican tamaños para todos los documentos antes del primer `INSERT`. Se conservan 200 alternativas, 100 criterios, 20.000 celdas, 512 KiB por geometría, 2 MiB de geometrías seleccionadas, 6 MiB por publicación/respuesta y máximo combinado de 8 MiB menos margen. No se trunca información. No hay migración nueva. El documento es autónomo para lectura: modificar o borrar la geometría elimina sus snapshots de trabajo por la FK existente, pero no cambia la publicación JSONB; el endpoint de lectura no consulta geometría actual, fila solar, producto PVGIS ni raster.

La identidad de publicaciones tradicionales sigue calculándose con el payload heredado sin el nuevo campo nulo. Para solar, `preparationFingerprint` entra en la identidad determinista. Reintentar el mismo `draftId`/versión y fingerprint devuelve los mismos documentos antes de volver a leer geometrías. Un mismo draft/versión con otra preparación o conjunto de proyectos da 409; una respuesta perdida no crea documentos duplicados. Si falta una parte del conjunto multiproyecto, se informa conflicto. Lectura histórica mantiene autorización por propietario y el servicio sigue verificando su token y actor; no se usan fingerprints como credenciales.

Fragmento de una publicación 1.2 capturada en la integración HTTP/PostGIS desechable con productos PVGIS instalados. Incluye una alternativa de Jaén dentro de una selección de dos proyectos, cuatro criterios solares y uno tradicional. Se muestran los valores y hashes reales de esa ejecución; la base temporal se elimina al terminar QA y no se crea un Issue DSS.

```json
{
  "publication_schema_version": "objective-comparison-publication-1.2",
  "preparation_identity": {
    "format_version": "issue-preparation-sha256-v1",
    "fingerprint": "7771f7f307b11939d32977c32b9f1407a7bba0f4db114b3c4e6856be131f7d50"
  },
  "solar_compatibility": {
    "solar-irradiation-mean-pvgis6-sarah3-horizontal-2014-2024": {
      "state": "compatible",
      "evaluation_eligible": true,
      "alternative_count": 2,
      "snapshot_count": 2,
      "compatibility_sha256": "bcf86ea2caf2df8aaa1ae629e5ada0a6cc62209714874b9ed30136d235edf019"
    }
  },
  "comparison": {
    "alternatives": [{
      "geometry_revision": 1,
      "cells": [{
        "criterion_id": "solar-irradiation-mean-pvgis6-sarah3-horizontal-2014-2024",
        "product_id": "pvgis6.annual_irradiation.sarah3.horizontal.2014-2024",
        "unit": "kWh/m²/year",
        "value": 1892.6124267578125,
        "reference_value": 1892.6124267578125,
        "evaluation_value": 1892.6124267578125,
        "evaluation_eligible": true,
        "provenance": {
          "source_kind": "solar_analysis_snapshot",
          "solar_snapshot_id": "4f877d90-448b-4bad-8180-acf5a9873960",
          "solar_geometry_fingerprint_format": "sha256-solar-canonical-geojson-binary64-v1",
          "solar_geometry_fingerprint": "cff0bc1dc9e2cd7e33f5f24cc6c7f471d6e512b51f014121efd59611dad1c65f",
          "solar_execution_fingerprint": "0bf58087a3a354d57738aa6fd0c502553e4524e640889334e92142cfa8c92e61",
          "solar_content_fingerprint": "dc705c5b278f4fe730c4a6be9fb8ed4c8d94010b9e8a17a631dbe35764549c7b"
        }
      }]
    }]
  },
  "solar_analyses": [{
    "snapshot_id": "4f877d90-448b-4bad-8180-acf5a9873960",
    "geometry_revision": 1,
    "product_id": "pvgis6.annual_irradiation.sarah3.horizontal.2014-2024",
    "algorithm_version": "1.0.2",
    "geometry_identity": {
      "postgis_ewkb_fingerprint_format": "sha256-postgis-ewkb-v1",
      "postgis_ewkb_fingerprint": "fc5d5350ca5a440a4e9724bfef55c2f586f1a3a420f2af4c1151d9c35840c66c",
      "solar_geojson_fingerprint_format": "sha256-solar-canonical-geojson-binary64-v1",
      "solar_geojson_fingerprint": "cff0bc1dc9e2cd7e33f5f24cc6c7f471d6e512b51f014121efd59611dad1c65f"
    },
    "result": {"statistics": {"weighted_mean": 1892.6124267578125}}
  }]
}
```

La prueba comprueba que la celda, el UUID de procedencia y el snapshot archivado corresponden entre sí y que `value == evaluation_value == result.statistics.weighted_mean`. Las dos publicaciones del conjunto multiproyecto comparten el fingerprint de preparación y la firma global; cada una conserva la alternativa de su proyecto y su propio snapshot.

### Pruebas, mediciones y estado de 04C.5C.2

En el contenedor GIS desechable, **74/74 pruebas unitarias** aprobaron en `test_issue_preparation.py`, `test_solar_objective_criteria.py`, `test_solar_zonal_fingerprints.py`, `test_solar_analysis_persistence_races.py`, `test_solar_catalog.py` y `test_shared_auth.py`. La integración `test_solar_objective_criteria_postgres.py` aprobó **3/3** en PostgreSQL 18/PostGIS 3.7 desechable: selección global entre proyectos, cuatro productos PVGIS reales, elegibilidad parcial/sin datos/ausente/single-cell, reintento idempotente, conflicto al cambiar el snapshot, archivado del UUID exacto ante una inserción concurrente, edición/eliminación geométrica, lectura histórica/autorización y compatibilidad tradicional 1.1 con la identidad UUIDv5 heredada.

El preview de dos alternativas y cinco criterios tardó **46,5 ms** en una ejecución y **110,3 ms** en otra. No es una prueba de carga. Las publicaciones 1.2 multiproyecto con cinco celdas (cuatro solares y una geométrica) ocuparon **78.325 y 80.854 bytes** cada una en la canonicalización JSON usada por el límite HTTP (**159.179 bytes** combinados), frente al máximo combinado de 8 MiB. En PostgreSQL, el almacenamiento JSONB comprimido fue 33.834 y 34.653 bytes.

Se omitieron las suites tradicionales `test_objective_comparison_api_integration.py` y `test_projects_api_integration.py`: una ejecutó una ruta que inició sondeos de análisis topográfico; el contenedor intentó escribir en el directorio raster montado deliberadamente en solo lectura y fue detenido. Ese runner terminó con código 137 y no se cuenta como aprobado. No se repitió porque analiza topografía ajena al contrato solar. La regresión directa de publicación tradicional 1.1 e identidad UUIDv5 sí pasó dentro de la integración PostgreSQL. No se ejecutaron suites frontend ni DSS; no cambió código de esos productos.

Todo QA corrió contra API y PostGIS temporales; los productos PVGIS se montaron en solo lectura. No se aplicaron migraciones, no se escribieron bases, geometrías, snapshots o publicaciones habituales y no se generó ningún Issue DSS. No se reconstruyó ni reinició el backend/frontend habitual.

**Límites:** DSS todavía reconoce y genera con el contrato tradicional. `gisPublicationClient.js` no envía fingerprint ni valida publicación 1.2; `resolveGisIssueSources.js` considera `status/value` y puede buscar una publicación alternativa; `issueDrafts/generate.js` valida definiciones y geometrías tradicionales, no el conjunto solar combinado. La interfaz mantiene criterios solares efímeros y bloquea generar. No se inició 04C.5C.2.

Para 04C.5C.2: (1) guardar selección exacta y fingerprint junto a `IssueDraft.version`; invalidarlo en cualquier cambio de alternativas/criterios/draft y pedir preview exacto en la revisión final; (2) enviar el fingerprint con el `draftId`/versión, tratar 409 actualizando y revisando valores explícitamente y reintentar solo el mismo payload; (3) validar publicación 1.2, `preparation_identity`, firmas conjuntas, UUID/fingerprints y `cell.value == result.statistics.weighted_mean`; exigir `evaluation_eligible === true` y consumir solo `evaluation_value`; (4) en append y replace comprobar compatibilidad en el conjunto final de publicaciones retenidas y nuevas, no solo en el grupo nuevo; nunca sustituir una publicación anterior por otra que casualmente tenga una celda disponible; (5) mantener alternativas manuales sin valores GIS fabricados ni completar estados pendientes; conservar el modo manual de los modelos incompatibles, sin tocar Decision Plugins ni TOPSIS; (6) ampliar «Ver en GIS» para leer `solar_analyses.result` congelado, distinguiendo ese resultado de la cartografía actual.

Este hito no habilita publicación desde la experiencia habitual, no modifica DSS, no reinicia ni reconstruye servicios, no toca migraciones/datos habituales y no fusiona a `main`. Esperar la revisión externa antes de iniciar 04C.5C.2.

## 04C.5C.2 — Integración definitiva GIS–DSS de preparación solar

### Preparación exacta y exclusión de publicaciones

DSS conserva en `IssueDraft` los IDs ordenados de alternativas, proyectos y criterios solares aprobados. En la revisión final solicita a GIS un preview con esa selección exacta; el preview del catálogo continúa siendo informativo y no se reutiliza como revisión. GIS calcula `issue-preparation-sha256-v1` y es la autoridad del fingerprint. La interfaz transmite el valor y formato recibidos, invalida respuestas atrasadas al cambiar borrador, sesión o selección y exige una revisión vigente antes de generar. El token de servicio obtiene únicamente el permiso adicional `POST /api/issue-preparation/preview`; los demás permisos y las rutas de publicación siguen acotados.

La generación solar envía `draftId`, `draftVersion`, alternativas, criterios y `preparationFingerprint`. GIS vuelve a validar actor, permisos, geometrías, revisiones y snapshots dentro de la transacción. Un cambio de preparación produce 409; una geometría obsoleta, 412; selección no evaluable/incompatible, 422. Los reintentos idénticos recuperan el resultado publicado. La publicación tradicional sigue sin exigir fingerprint solar.

Los dos modos de publicación usan ahora el mismo advisory lock derivado de propietario + draft + versión. Esto evita que solicitudes tradicionales y solares concurrentes publiquen conjuntos incompatibles. Las identidades UUIDv5 tradicionales no cambian: se conservan recuperación e idempotencia históricas. Las regresiones cubren ambos órdenes, reintentos y una carrera HTTP sincronizada con `Barrier`, no con sleeps.

La comparación solar añade `solar_catalog_version` antes de calcular `content_fingerprint`; el hash cubre el contenido final salvo su propio campo. Una regresión reconstruye el hash de la publicación 1.2. No se recalculan publicaciones antiguas.

### Contrato 1.2, persistencia y lectura histórica

El validador DSS admite estrictamente las publicaciones tradicionales 1.1 y solares 1.2, rechaza versiones desconocidas y comprueba identidad del proyecto/publicación, selección y preparación comunes, geometrías congeladas, criterios y productos, elegibilidad/cobertura, algoritmo, unidades, procedencia y relaciones exactas entre celda y snapshot. Recupera los documentos completos mediante la API autorizada; el resumen de la operación de publicación no se trata como documento íntegro. La validación interoperable compara las identidades y relaciones emitidas por GIS; no reconstruye en JavaScript los fingerprints canónicos Python. La explicación textual de tolerancia geométrica se excluye de la identidad de compatibilidad que GIS calcula con sus campos numéricos.

La fuente de cada celda solar es inequívoca y queda enlazada al UUID exacto del snapshot, geometría/revisión, producto y fingerprints. Solo un `evaluation_value` finito con `evaluation_eligible: true` se incorpora como dato objetivo. Los valores solares nuevos y retenidos se validan sobre el conjunto final de `append`/`replace`; si hay incompatibilidad se detiene la operación. Las alternativas manuales permanecen y no reciben una medición GIS inventada. El catálogo marca publicables los cuatro criterios autorizados porque la ruta completa ya está protegida por revisión y validación backend.

La lectura histórica devuelve por alternativa `solarAnalysisSnapshots` desde el JSON de publicación inmutable 1.2. No consulta la geometría de trabajo, snapshots vivos, raster ni catálogo PVGIS; alterar o eliminar la geometría de origen no modifica el resultado archivado. El panel existente conserva un solo acceso «Ver en GIS» y distingue el resultado publicado de la cartografía actual.

### Validación y límites visuales

| Área | Evidencia |
| --- | --- |
| GIS Python | 80 pruebas focalizadas aprobadas, incluidas las regresiones HTTP/PostGIS de exclusión mixta, fingerprints y publicación 1.2. |
| Regresiones HTTP/PostGIS previas bloqueadas | `test_projects_api_integration.py`: 20/20; `test_objective_comparison_api_integration.py`: 2/2, ambas con PostGIS desechable y salidas topográficas escribibles efímeras. |
| GIS frontend | Prueba del cliente de preparación 4/4, `npm run typecheck` y `npm run build` aprobados; la build mantiene su aviso de chunks grandes. |
| DSS | Suite backend completa: 116 archivos aprobados, 1 omitido; 1.145 pruebas aprobadas, 1 omitida. |
| Integración HTTP integral | 1/1 aprobada contra GIS/PostGIS y DSS/MongoDB desechables: snapshots PVGIS reales, revisión y publicación, generación, Issue sintético idempotente, persistencia de procedencia, lectura histórica tras eliminar geometría y controles de owner/expert/stranger. Correo desactivado; la alternativa manual quedó sin valor solar. |
| Navegador | Se inspeccionó el panel solar GIS en un proyecto QA sintético autenticado. No se ejecutó en navegador la secuencia completa de revisión/publicación: no había snapshot guardado en esa revisión y la sesión local apunta al almacén normal. No se cambió ese proyecto ni se simuló la evidencia. La integración HTTP anterior cubre esa secuencia en datos desechables. |

El escenario HTTP finaliza el Issue sintético en MongoDB efímero con un modelo TOPSIS configurado para `numericContinuous`; verifica la matriz y la procedencia persistidas. No ejecuta la evaluación matemática normal. No se toca TOPSIS ni Decision Plugins. Ningún correo sale del entorno de prueba.

El código GIS parte del HEAD `1d65cfca86f11facb417b7b7cf9ffbeeb8c53ca4` en `feat/gis-dss-integration`; DSS parte de `e7cd57345481d34d1898e67c934f94282efd152b`. Se mantiene sin cambios el trabajo previo ajeno en `Frontend/src/components/DrawingToolbar.tsx`. Las pruebas e integración se ejecutaron con bases temporales; no hubo migraciones PostgreSQL, conversiones MongoDB, modificaciones de Issues habituales, cambios de `.env` o secretos, ni operaciones sobre volúmenes raster.

### Despliegue local coordinado

Se reconstruyeron y recrearon DSS `backend`/`frontend` desde `docker-compose.dev.yml`; después, GIS `backend`/`frontend` desde `compose.yaml`. Ambos despliegues usaron `--no-deps`; DSS se reinició primero, cuando ya validaba el contrato GIS 1.2. PostGIS, QGIS Server, QWC2, MongoDB, servicios de modelos y volúmenes permanecieron activos. No se aplicaron migraciones. Verificación posterior: GIS `/health` 200, `/health/database` 200 y frontend 5177 200; DSS `/api/health` 200 y frontend 5173 200. Las dos bases de datos habituales quedaron fuera de las pruebas.

Al cerrar QA se detuvieron y retiraron únicamente los contenedores `gis-api` y `postgis` del proyecto temporal `cvsolarqa`; su PostGIS era `tmpfs`. No se ejecutó `down -v`, no se borró ningún volumen y el volumen externo de productos PVGIS se conservó.

04C.5C.2 queda preparado para revisión externa. 04C.6 no se inicia hasta recibirla.


## 04C.6 — Estabilización final del bloque solar GIS–DSS

### Consistencia de preparación, geometría e historial

DSS exige que la generación solar incluya el `preparationFingerprint` de la revisión exacta que presenta la interfaz. Comprueba el formato SHA-256, la igualdad con la revisión guardada y el vínculo con selección, versión del draft y sesión; la misma huella viaja a la publicación GIS. Un CAS final vuelve a comprobar esos valores antes de confirmar el wizard. Una revisión de otra pestaña produce 409 `GIS_PREPARATION_CHANGED`, y una geometría obsoleta mantiene el 412 existente. Las publicaciones GIS que ya se hayan archivado siguen inmutables: no se presupone atomicidad distribuida y el reintento solo recupera el resultado de la misma preparación.

El resolvedor GIS de los Issues comprueba por separado la geometría principal congelada y la identidad geométrica propia del análisis solar. La referencia solar debe coincidir con proyecto, UUID de geometría, revisión y formato/fingerprint EWKB de la alternativa archivada. El fingerprint solar sigue siendo distinto del EWKB. Con ello, dos publicaciones autorizadas de revisiones distintas no se pueden combinar para formar un Issue científicamente incoherente.

La vista histórica pide únicamente los UUID de publicación que las celdas del Issue congelado referencian. Resuelve varios UUID —incluidos análisis añadidos por `append` después de la publicación geométrica original— con acceso del DSS y devuelve sus snapshots exactos; no busca publicaciones «latest» ni recorre el conjunto del propietario. El identificador de publicación relacional se incorpora a la respuesta porque no forma parte del JSONB guardado en PostgreSQL. La procedencia incluye el UUID de proyecto GIS para comprobar la identidad de origen.

El validador 1.2 comprueba la reconciliación de las áreas de cobertura, el porcentaje, la representatividad y la compatibilidad del conjunto final. Los resultados parciales, incompatibles o no representativos no se vuelven elegibles mediante una publicación. `append` valida los valores retenidos y los nuevos; `replace` elimina únicamente las fuentes GIS administradas, conservando las alternativas y criterios manuales. Las cuatro definiciones autorizadas siguen siendo irradiación anual media de PVGIS 6 con ERA5 horizontal, ERA5 inclinación óptima, SARAH3 horizontal y SARAH3 inclinación óptima. No se incorpora rendimiento fotovoltaico.

### QA final y evidencia

La integración HTTP real creó proyectos y geometrías sintéticos en PostGIS desechable, calculó y guardó snapshots desde el catálogo local de productos en solo lectura, revisó la preparación, publicó 1.2, generó y finalizó un Issue sintético, y leyó el resultado archivado después de modificar/eliminar datos de trabajo. Verificó el rechazo de revisión obsoleta entre pestañas, las rutas de `append` y `replace`, criterios pendientes, alternativa manual, acceso del propietario/experto/desconocido y revocación del experto. El Issue sintético se persistió en MongoDB de prueba efímero; el correo estuvo desactivado.

| Área | Resultado de 04C.6 |
| --- | --- |
| GIS Python | 124/124 pruebas `unittest` aprobadas en ocho módulos focalizados: preparación, elegibilidad/cobertura, fingerprints, estadísticas, catálogo, carreras de persistencia, sesión compartida y vista histórica DSS. GDAL emitió avisos de área sobre geometrías no superficiales en pruebas que incluyen puntos; la suite terminó en OK. |
| DSS backend | 66/66 regresiones unitarias en ocho módulos; integración HTTP GIS–DSS 1/1 aprobada después de añadir lecturas autenticadas de ambos catálogos. |
| Modelo incompatible | El manifiesto real incluye ARAS listo con endpoint `/aras` y estructura `alternativeCriteriaMatrix`. El flujo HTTP autenticado del Issue ARAS real y su evaluación manual se completaron en 04C.6.1; ARAS conserva referencias y procedencia solares con `autoEvaluation=false`. |
| DSS frontend | 37/37 pruebas focalizadas en cinco archivos relevantes durante el corte 04C.6. La suite completa y la regresión del fingerprint se ejecutaron después y constan en 04C.6.1. |
| Builds | GIS `npm run build` (incluye TypeScript) y DSS `npm run build -- --outDir /tmp/cv-dss-frontend-c6-build` aprobadas. Ambas conservan avisos existentes de chunks grandes. |
| Operación local | GET de DSS `/api/health`, GIS `/health` y `/health/database`, los frontends 5173/5177, OpenAPI y QGIS respondieron 200. WMS solar `GetCapabilities` respondió 200. Los catálogos requieren sesión; ambos dieron 200 en la integración autenticada y el catálogo de preparación expuso exactamente cuatro criterios solares. |
| Navegador | En un stack local desechable, una cuenta sintética creó un proyecto y área, eligió SARAH3 horizontal y calculó/guardó el resultado: 48 celdas, 100 % de cobertura efectiva, media anual ponderada 1899,9 kWh/m²/año, desviación 6,66 y rango 1880,3–1913,5. El panel advirtió que la cantidad de celdas no garantiza detalle suficiente para evaluar una instalación. |

En el corte de 04C.6 quedaban pendientes el recorrido visual de retorno a DSS, el Issue ARAS completo y los viewports estrechos. 04C.6.1 cierra esas validaciones mediante un Issue TOPSIS visual completo, una integración HTTP ARAS independiente y mediciones de 390/768 px. El detalle se registra a continuación.

Las mediciones de una ejecución sintética de tres alternativas GIS, una alternativa manual y cuatro criterios fueron: revisión exacta 30,3 ms; publicación y transferencia completas 53,4 ms; lectura de las dos publicaciones 11,0 ms y 68.271 bytes JSON; finalización del Issue 83,0 ms; resolución de fuentes congeladas 13,4 ms; lectura histórica de tres snapshots 22,3 ms. Son tiempos de una ejecución local, no una prueba de carga. Se mantuvieron los límites existentes de 200 alternativas, 100 criterios, presupuesto de celdas y cuerpos acotados.

El TOPSIS real, los pesos, la matriz y la referencia independiente se documentan en `CreteValleyDSS/docs/dss-gis-ux-seguimiento.md`, sección 04C.6. Los resultados matemáticos coinciden a la precisión comprobada y el Issue conserva la celda solar manual como no automática; no se modificó TOPSIS ni Decision Plugins.

Todo el QA HTTP y visual usó MongoDB efímero y PostGIS `tmpfs`; el bundle PVGIS se montó solo en lectura. El navegador escribió únicamente el proyecto sintético temporal. No se aplicaron migraciones al PostGIS habitual, no se editaron Issues habituales, `.env`, secretos o volúmenes; QGIS y los servicios GIS/DSS habituales se consultaron mediante GET. Se detuvieron los procesos de QA sin eliminar volúmenes.

### 04C.6.1 — Validaciones pendientes y cierre definitivo del bloque solar GIS–DSS

#### Flujo visual GIS–DSS autenticado

En un entorno sintético, el selector mostró cinco alternativas solares: tres completas, una parcela parcial de borde (49,545 % y seis celdas válidas) y una sin snapshot. La selección de criterios indicó tres de cinco evaluables, una parcial y una pendiente; mantuvo deshabilitada la generación mientras quedaban criterios no publicables. Tras retirar esas dos alternativas, la selección quedó en 3/3 evaluables. El preview exacto sobrevivió a una recarga de GIS y «Generar y abrir DSS» regresó al wizard real con las alternativas y criterios importados.

Desde la interfaz DSS se configuró y finalizó el Issue TOPSIS sintético «QA solar round trip 04C.6.1», se introdujo la matriz experta por el flujo normal y se ejecutó la evaluación. Ranking observado: Saved parcel · West (0,9634), Saved parcel · East (0,9479), Manual solar alternative (0,4719) y Small parcel · representativity check (0,0611). La revisión final TOPSIS del endpoint real también compara cada celda de la matriz colectiva y efectiva con su valor GIS congelado autorizado, y conserva las entradas enviadas para celdas manuales; véase el detalle matemático en `CreteValleyDSS/docs/dss-gis-ux-seguimiento.md`.

El botón único «View in GIS» abrió la vista histórica de solo lectura del Issue. Para Saved parcel · West mostró snapshot PVGIS 6 SARAH3 horizontal 2014–2024, media ponderada 1791,29 kWh/m²/año, cobertura 100 %, cuatro celdas válidas, representatividad «Varias celdas» y estado «Completo». La UI identificó el resultado como publicación inmutable y lo mantuvo después de la evaluación.

#### Issue ARAS y referencia independiente

La integración HTTP creó dos parcelas guardadas en proyectos sintéticos, obtuvo y publicó snapshots SARAH3 compatibles, revisó la preparación exacta, generó el draft y completó el Issue usando el servicio real Decision Models Service (`apiModelKey=aras`, POST `/aras`, `alternativeCriteriaMatrix`). Se usaron tres alternativas (dos GIS y una manual), dominios admitidos `numericContinuous`/`numericDiscrete`, y estos criterios: Permitting readiness (beneficio, peso 0,2), SARAH3 horizontal (beneficio, 0,5) y Superficie (coste, 0,3).

Con filas en el orden Manual alternative, ARAS parcel 1 y ARAS parcel 2, la matriz enviada por el experto fue `[[3, 2300, 400], [5, 2500, 300], [7, 2700, 200]]`. Las referencias PVGIS congeladas de las dos alternativas GIS fueron 1791,2922382363006 (snapshot `fe8e502a-d54a-4658-bd2b-13c91e7d7f1f`) y 1765,3894118501253 kWh/m²/año (snapshot `e2433351-775b-461d-8ae1-70f78dc6d1bf`). Permanecieron como referencias (`autoEvaluation=false`), sin convertirse en la evaluación del experto; la alternativa manual quedó sin referencia solar ni procedencia GIS. La matriz sometida se envió por el endpoint normal de evaluación y se verificó en la entrada efectiva de ARAS.

ARAS produjo scores `[0,6445455572228407; 0,7951175436048856; 1]`, con orden ARAS parcel 2 → ARAS parcel 1 → Manual alternative. La implementación independiente siguió la variante instalada: invierte valores positivos de criterios de coste, combina el ideal con la suma transformada en los denominadores, normaliza y pondera filas e ideal, y divide la suma ponderada de cada alternativa por la del ideal. Los tres valores coincidieron exactamente con el resultado real. La consulta de snapshots antes y después de evaluar devolvió las mismas referencias y los mismos identificadores publicados.

#### Regresión de fingerprint, viewports y pruebas

La prueba `test:issue-draft-generation` comprueba que la petición solar envía el fingerprint exacto del preview; la selección tradicional mantiene su cuerpo anterior; fingerprints ausentes o inválidos no generan HTTP; un preview antiguo no sustituye la identidad nueva; y el 409 preserva el draft para reintentar tras actualizar el preview. La secuencia visual verificó recarga, revisión exacta y recuperación al retirar estados no publicables. No se añadió framework de pruebas.

Se revisaron selector, criterios, preview y avisos en 768 px y 390 px. El panel histórico se revisó a 390 px. Todos conservaron el ancho del documento sin desplazamiento horizontal. La cabecera de solo lectura tenía solapamiento a 390 px; se corrigió localmente para esa vista compactando «Volver al DSS» a un icono accesible y ocultando allí el rótulo del workspace y la búsqueda. La medición posterior no mostró solapamiento (marca 10–131 px; acciones 158–380 px) y el panel histórico siguió legible.

| Área | Validación de cierre 04C.6.1 |
| --- | --- |
| GIS frontend | Pruebas de preparación, generación con fingerprint exacto, persistencia solar, análisis solar, criterios/comparaciones objetivas; `typecheck` y build aprobados. Preparación: 6/6 después de añadir la regresión de respuesta tardía. |
| DSS backend | Suite focalizada: 8 archivos aprobados, 1 omitido; 55 pruebas aprobadas y 2 omitidas. Integración HTTP real TOPSIS reforzada y ARAS: 2/2 casos aprobados en el stack efímero. |
| DSS frontend | Suite completa: 151 archivos y 1064 pruebas aprobadas; build aprobado en un directorio temporal para evitar escribir sobre un `dist` preexistente propiedad de root. |
| GIS backend | `test_solar_objective_criteria`: 19/19 aprobadas en el contenedor QA aislado. |
| Viewports | Preview a 768 y 390 px; consulta histórica a 390 px. Documento sin overflow horizontal; cabecera histórica corregida y revalidada. |
| Operación | DSS health, GIS health y health de PostGIS, OpenAPI GIS, ambos frontends, WMS solar, DMS health y manifiesto: HTTP 200. Catálogos autenticados: HTTP 200 en la integración. |

Las capturas reales de QA y los JSON de evidencia se guardaron fuera de Git en `/tmp/cvsolarqa61`. El entorno usó MongoDB separado y efímero, PostGIS `tmpfs`, correo desactivado y productos PVGIS montados de solo lectura. No se migró la base habitual ni se alteraron publicaciones, Issues reales, secretos, `.env`, Decision Plugins o volúmenes habituales. El cambio preexistente de `Frontend/src/components/DrawingToolbar.tsx` permanece intacto y excluido. La ejecución comprobó el flujo manual de ARAS por HTTP, no una selección ARAS visual; la ruta visual completa se validó con TOPSIS.

04C queda **propuesto para cierre y revisión externa** en `feat/gis-dss-integration`. No se inicia 04D; la evaluación automática de ARAS, energía eólica, visualización solar 3D y rendimiento fotovoltaico siguen fuera de alcance.

### Propuesta de 04D — Energía eólica, sin implementación

1. Acordar qué variable representa el criterio: velocidad del viento, densidad de potencia u otra magnitud, además de altura de referencia, periodo y agregación temporal.
2. Elegir fuente, licencia, procedencia, cobertura espacial/temporal, resolución y política de actualización antes de descargar o instalar datos.
3. Definir cuatro contratos antes de codificar: catálogo y verificación del producto; estadística zonal con cobertura/representatividad; snapshot persistente e inmutable; y elegibilidad/compatibilidad DSS con unidades y direcciones.
4. Probar primero el pipeline con datos sintéticos y una fuente aprobada, incluidas autorización, concurrencia, publicación y lectura histórica; no inferir rendimiento de turbinas ni producción eléctrica sin un modelo y supuestos aprobados.
5. Planificar integración visual y matemática en una revisión separada. 04D no está iniciado y esta sección no instala datos, servicios ni criterios eólicos.

## UX.01–UX.06 — Revisión de experiencia de usuario

La revisión se ejecutó en seis hitos conservando la identidad visual y las funcionalidades existentes: UX.01 ordenó jerarquía, tipografía, controles y ruido informativo; UX.02 simplificó el análisis de superficies; UX.03 reorganizó la ficha de superficie y sus resultados; UX.04 cohesionó proyectos, geometrías, operaciones y comparaciones; UX.05 alineó los tres visores GIS; UX.06 simplificó la preparación GIS–DSS y la consulta histórica. Se mantuvieron los flujos funcionales, la persistencia y las garantías técnicas existentes.

UX.06 conserva el asistente de tres pasos —Alternativas, Criterios y Revisión— y la recuperación del borrador. La selección mantiene nombre, proyecto, tipo y estado; las categorías de criterios muestran unidades y disponibilidad, y la información metodológica PVGIS permanece bajo ayuda contextual. En la matriz los valores tienen prioridad visual, las estadísticas solares se despliegan bajo demanda y los estados «sin análisis guardado», «datos insuficientes» e «incompatible» se distinguen con una acción de recuperación comprensible. La revisión exacta continúa ligada a la versión del borrador y su fingerprint. `append` conserva entradas manuales y `replace` sustituye solo la selección GIS administrada. La generación solar sigue bloqueada hasta que la revisión exacta y la elegibilidad global sean válidas; las publicaciones históricas son de solo lectura y distinguen la geometría archivada de la cartografía actual.

La revisión visual final comprobó temas claro y oscuro, selección y criterios, navegación y recuperación del borrador, y la matriz con datos sintéticos. En una prueba reversible, seleccionar PVGIS ERA5 horizontal sin snapshots dejó deshabilitada la generación, pero la consulta de cobertura respondió «Una geometría o publicación GIS ya no está disponible» y no devolvió matriz solar; se restauraron los criterios originales y no se generó un Issue. Los dos Issues sintéticos consultados desde «Ver en GIS» tampoco contenían análisis zonales archivados, así que no permitieron comprobar estadísticas históricas ni modelo 3D. Las capas coloreadas de elevación, pendiente y orientación del globo global siguen pendientes como ampliación independiente. No se inició 04D.

## DEMO.02.FIX.05.2 — Cierre de estabilidad solar y GIS–DSS

**Estado: causa del 500 corregida y regresión aprobada; escenarios principales de recuperación probados en FIX04A.** La revisión reutilizó exclusivamente el stack sintético cretevalley-fix04a; no se iniciaron DEMO.03 ni 04D.

### Error solar ERA5 de Alpha

El error reproducido fue “Raster cell areas do not reconcile with the geometry inside the product extent.” La excepción ocurre durante la reconciliación de área de las intersecciones zonales, después de leer y proyectar el ráster; no es un error de geometría inválida, producto ausente, serialización ni persistencia.

No se recuperaron las coordenadas exactas del stack FIX05.1 ya eliminado. Se usaron rectángulos sintéticos reconstruidos en el proyecto **FIX05.2 Solar Alpha/Beta reproduction**: Alpha (24,60–24,61 E; 35,195–35,205 N) y Beta (24,63–24,64 E; 35,195–35,205 N), de aproximadamente 101,03 ha. No se afirma que coincidan bit a bit con los originales.

La causa técnica sí quedó reproducida con la geometría conocida de Alpha y la cuadrícula global ERA5: dos celdas principales aportan aproximadamente 505.144 y 505.175 m²; dos slivers de borde aportan cada uno aproximadamente 8,45×10⁻⁷ m². El filtro por celda descartaba ambos slivers al ser individualmente menores que su piso numérico, aunque juntos sumaban 1,6906×10⁻⁶ m² y excedían la tolerancia estricta de reconciliación de 1×10⁻⁶ m². El descarte provocaba la excepción observada.

GIS sube el algoritmo solar a **1.0.3**: conserva los cruces individualmente subumbral solo cuando la suma del grupo excede la tolerancia de reconciliación existente. No aumenta esa tolerancia, no presenta una excepción como dato parcial y mantiene separados cobertura, NoData y fallos internos. DSS acepta explícitamente los contratos históricos **1.0.1**, **1.0.2** y el nuevo **1.0.3**; las versiones de procesamiento distintas siguen siendo incompatibles para comparar.

La regresión test_accumulated_subthreshold_era5_edge_overlaps_reconcile conserva la geometría de borde y verifica cuatro celdas, cobertura completa, suma de áreas dentro de la tolerancia y versión 1.0.3. La clase zonal solar pasó 40/40; elegibilidad solar 15/15; el contrato DSS de publicaciones solares 14/14. Los fixtures retienen compatibilidad histórica 1.0.1/1.0.2 y rechazan la comparación entre 1.0.2 y 1.0.3.

### Alpha y Beta, productos y persistencia

Las ocho solicitudes secuenciales al endpoint HTTP real POST /api/solar/zonal-statistics respondieron 200 con available, versión 1.0.3 y 100 % de cobertura. El rango observado por llamada fue 30,7–784,2 ms en el host QA, sin valor de SLO.

| Producto (2014–2024) | Alpha: media; celdas | Beta: media; celdas |
| --- | ---: | ---: |
| ERA5 horizontal | 1886,5223 kWh/m²/año; 4 | 1886,5223 kWh/m²/año; 2 |
| ERA5 inclinación óptima | 2125,1642 kWh/m²/año; 4 | 2125,1642 kWh/m²/año; 2 |
| SARAH3 horizontal | 1828,5756 kWh/m²/año; 2 | 1828,5756 kWh/m²/año; 2 |
| SARAH3 inclinación óptima | 1987,8333 kWh/m²/año; 2 | 1987,8333 kWh/m²/año; 2 |

La consulta de snapshots corrientes recuperó los cuatro productos por geometría en 1.0.3. Alpha conserva además sus dos snapshots previos 1.0.2; no se borraron ni reinterpretaron. La UI recuperó los resultados tras recarga. Una muestra concurrente Alpha/Beta para ERA5 horizontal produjo 200 y el 503 temporal previsto por el guardarraíl de proceso; reintentar la solicitud 503 dio 200. No apareció un 500 nuevo.

### Recuperación GIS–DSS

- **DSS caído antes de transferir:** se detuvo solo el backend DSS E2E. GIS mostró error y mantuvo la revisión 8/8; tras restaurarlo, recuperar el borrador y reintentar abrió el mismo borrador DSS. No hubo éxito falso.
- **Contrato previo a publicación:** GIS publicó una instantánea 1.0.3, pero el validador DSS anterior devolvió 502 porque desconocía esa versión. Tras añadir 1.0.3 al contrato, repetir la misma preparación funcionó. La base E2E conserva una publicación para el borrador/versión que creó el Issue.
- **Respuesta perdida después de publicar:** se interceptó el navegador después de que el servidor respondiera HTTP 200 y se descartó esa respuesta. La UI mantuvo GIS, ofreció recuperar y volvió a abrir el borrador. El recuento en PostGIS subió una vez con la nueva versión revisada y permaneció igual después de recuperar y reintentar; el reintento no duplicó la publicación. Se reemplazó el “Failed to fetch” inglés por una indicación española de confirmación perdida y “Recuperar borrador”.
- **Conflicto de revisión:** una geometría QA nueva pasó de revisión 1 a 2 después del preview. GIS respondió 412 a la preparación anterior, mantuvo el borrador y no creó publicación (0 antes y después).
- **Sesión revocada:** logout del backend devolvió 200 y la comprobación de sesión posterior 401. DSS volvió a /login; reautenticarse recuperó el borrador persistido, sin errores de página.
- **Respuesta lenta:** no se completó una inyección visual independiente que cambie proyecto/selección mientras el preview exacto está pendiente. La UI bloquea la edición durante la revisión exacta y el componente cancela/descarta respuestas cuyo identificador dejó de ser actual; este escenario queda como límite de validación manual.

### Recorrido visual enlazado y visores

El Issue sintético **FIX05.2 QA — Alpha y Beta solar** se creó desde la selección GIS revisada. La base de DSS lo enlaza a la publicación GIS cf9f0899-a539-5bf7-9f00-a71e4e06590c, con Alpha y Beta, y criterios superficie, elevación media, pendiente media e irradiación ERA5. Desde el Issue se usó “Ver en GIS”: aparecieron las dos alternativas con los snapshots archivados; se abrió el modelo 3D de ambas y, tras recargar, la consulta histórica persistió. Las capturas del mismo recorrido están en /tmp/cretevalley-fix052/captures/: dss-fix052-linked-issue.png, gis-fix052-linked-alternatives.png, gis-fix052-alpha-3d.png, gis-fix052-beta-3d.png y gis-fix052-linked-after-reload.png. No se evaluó el modelo DSS; el fixture se utilizó solo para crear el Issue sintético.

La pérdida de WMS se comprobó deteniendo y restaurando solo el QGIS Server E2E: GetCapabilities pasó de no disponible a HTTP 200; geometrías, snapshots y controles GIS independientes siguieron disponibles durante la caída. Se revisó el visor general frente al aislado, Elevación obligatoria, 2D–3D, persistencia independiente de Satélite y reordenamiento por arrastre. La comprobación posterior de preferencias aisladas se completó en una sesión autenticada: ausentes, JSON inválido, IDs obsoletos, válidas incompletas e incoherencia entre capas visibles y seleccionadas. Elevación obligatoria permaneció activa y las preferencias válidas se conservaron.

### Tiempos y límites

Cinco ciclos previos de apertura/cierre de 3D para Beta midieron 1.490, 1.437, 1.273, 1.471 y 1.338 ms. No se midieron recuentos de contextos WebGL ni crecimiento de memoria. El recorrido actual midió las solicitudes solares indicadas; no se instrumentaron carga GIS/DSS, cambio de proyecto, análisis topográfico, hidratación de snapshots, preview exacto o publicación en un cronómetro común.

En CreteValleyDSS/Frontend/dist, el propietario actual es Mario para el directorio, pero assets e index.html figuran como nobody:nobody desde el 1 de diciembre. El proceso histórico que los creó ya no existe y no se puede atribuir con certeza. El frontend DSS habitual monta el checkout y usa Bun dev; FIX04A se ejecuta como 0:0 y tampoco había un proceso de build presente. El build a un directorio temporal sigue siendo la alternativa verificada. Si se necesita reparar el build convencional, el cambio administrativo mínimo es sudo chown -R mario:mario /home/mario/Documents/Trabalo/Proyectos/CreteValley/CreteValleyDSS/Frontend/dist; afecta solo a ese directorio. No se aplicó.

El cambio local de `Frontend/src/components/DrawingToolbar.tsx` conserva su SHA previo `07ab76ef6bf04429895a652cefc07a6fecd27f075d6a0bb36422acd8ab930e50` y queda fuera del commit. La geometría original de FIX05.1 sigue sin recuperarse; su identidad no se inventa. Las comprobaciones de preferencias antiguas y de respuesta lenta que figuraban pendientes quedaron completadas el 11 de diciembre en FIX04A. No se midieron latencias generales ni se presenta esta revisión como certificación universal.

### Cierre final de comprobaciones — 11 de diciembre de 2026

La regresión focalizada `test_accumulated_subthreshold_era5_edge_reconciles_with_valid_and_nodata_pixels` añade el caso de slivers subumbral acumulados junto con píxeles válidos y NoData. Verifica estado parcial, media ponderada, conteos y conservación de áreas sin cambiar tolerancias. Esta prueba y la regresión previa del borde pasaron 2/2 en el backend FIX04A con algoritmo 1.0.3.

Playwright retrasó la recuperación HTTP 200 de snapshots solares de Alpha. Mientras la respuesta permanecía pendiente se volvió a Áreas y se seleccionó `FIX05.2 stale review probe`; al liberar la respuesta tardía, la geometría elegida permaneció activa, no aparecieron valores de Alpha ni indicadores de carga persistentes y no hubo excepciones de página. Una lectura posterior de Alpha volvió a responder 200 y conservó cuatro snapshots 1.0.3 y dos históricos 1.0.2 para los cuatro productos. Captura y resumen: `/tmp/cretevalley-fix052/captures/gis-fix052-stale-response-after-geometry-switch.png` y `/tmp/cretevalley-fix052/evidence/delayed-solar-response.json`.

En una sesión E2E autenticada se verificaron preferencias aisladas ausentes, JSON inválido, IDs obsoletos, válidas incompletas e incoherencia entre capas visibles y seleccionadas. El visor quedó en estado utilizable, Elevación obligatoria permaneció activa, las preferencias válidas se conservaron y no se filtró la selección del mapa general. Las cinco capturas `gis-isolated-preferences-*.png` están en `/tmp/cretevalley-fix052/captures/`.

El backend GIS habitual se reconstruyó y recreó como único servicio porque cargaba 1.0.2; ahora carga 1.0.3. `/health`, `/health/database` y `/openapi.json` respondieron 200; PostGIS aceptó conexiones. El catálogo solar E2E devolvió 200 y marcó `installed_verified` los cuatro productos de irradiación PVGIS 6 2014–2024 (ERA5/SARAH3, horizontal/inclinación óptima). QGIS Server devolvió GetCapabilities y GetMap HTTP 200 para sus cuatro capas, con PNG válido de 128×128 en la extensión de Creta, tanto por `http://localhost:8085/ogc/solar` como por el proxy GIS. Los cuatro productos `pv_energy_yield` conocidos siguen sin instalarse y no se presentan como disponibles.

La imagen del backend DSS habitual contiene el mismo `solarPublicationContract.js` que el checkout (SHA256 `ee2b4709ab29e6b5af496aab74b73ef5d1b41505ef884620d25ac9153f0d3921`). La prueba focalizada de contrato pasó 14/14. La integración HTTP conjunta FIX04A pasó 3/3; también pasaron las comprobaciones focalizadas de terreno (2), estadísticas zonales (9) y criterios objetivos (12). GIS/DSS frontends y backends, QWC2, Decision Models, Model Forge y los endpoints de salud respondieron 200. PostGIS aceptó conexiones, MongoDB devolvió ping `ok` y las comprobaciones internas de salud GIS→DSS y DSS→GIS respondieron 200.

Antes de limpiar se guardaron capturas, JSON de TOPSIS/ARAS/elegibilidad, payloads y coordenadas sintéticas. El escaneo final de los nueve JSON preservados no encontró claves de credenciales ni valores con forma de JWT. `./scripts/e2e/fix04a.sh clean` retiró únicamente los contenedores, la red, los volúmenes desechables y las credenciales temporales de `cretevalley-fix04a`. Los cuatro volúmenes externos de datasets y dependencias se conservaron. Los stacks habituales GIS y DSS permanecen levantados.

FIX.05.2 queda cerrado para el defecto solar y las comprobaciones pendientes descritas. No se inició DEMO.03 ni 04D. Se recomienda preparar DEMO.03 como siguiente hito cuando se solicite; no queda bloqueado por la incidencia administrativa de `Frontend/dist`, que continúa documentada como no bloqueante.
