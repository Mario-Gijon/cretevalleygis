#!/usr/bin/env bash
set -Eeuo pipefail

: "${POSTGRES_USER:?The PostgreSQL initialization administrator is required}"
: "${POSTGRES_DB:?The PostgreSQL initialization database is required}"
: "${POSTGIS_APP_PASSWORD:?The application role password is required}"

# psql's :'value' and :"identifier" substitutions quote data and identifiers
# safely; the password is never interpolated by the shell into SQL text.
psql \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  --set=ON_ERROR_STOP=1 \
  --set=database="$POSTGRES_DB" \
  --set=app_password="$POSTGIS_APP_PASSWORD" <<'SQL'
CREATE ROLE cretevalleygis_app
  LOGIN
  NOSUPERUSER
  NOCREATEDB
  NOCREATEROLE
  NOINHERIT
  NOREPLICATION
  CONNECTION LIMIT 12
  PASSWORD :'app_password';

REVOKE CONNECT ON DATABASE :"database" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"database" TO cretevalleygis_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM cretevalleygis_app;
GRANT USAGE ON SCHEMA public TO cretevalleygis_app;
SQL
