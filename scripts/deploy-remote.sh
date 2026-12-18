#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

fail() {
  printf 'GIS deploy: %s\n' "$1" >&2
  exit 1
}

environment=$1
commit_sha=$2
release_id=$3
deploy_root_name=$4
case "$environment" in desarrollo|production) ;; *) fail 'deployment environment is not permitted' ;; esac
[[ $commit_sha =~ ^[[:xdigit:]]{40}$ ]] || fail 'commit SHA is invalid'
[[ $release_id =~ ^[[:xdigit:]]{40}-[0-9]+-[0-9]+$ ]] || fail 'release identifier is invalid'
[[ $deploy_root_name =~ ^[A-Za-z0-9._-]+$ && $deploy_root_name != . && $deploy_root_name != .. ]] \
  || fail 'deployment root must be one directory name under the deployment user home'

script_dir=$(cd -- "$(dirname -- "$0")" && pwd)
release=$(cd -- "$script_dir/.." && pwd)
base="$HOME/$deploy_root_name"
root="$base/$environment"
releases="$root/releases"
current="$root/current"
project="cretevalleygis-$environment"
dss_project="cretevalleydss-$environment"
[[ $release == "$releases/$release_id" ]] || fail 'release directory does not match the deployment root'
for path in "$base" "$root" "$releases"; do
  [[ ! -L $path ]] || fail 'deployment path contains a symbolic link'
done
[[ -d $release && ! -L $release && -f $release/compose.production.yaml \
  && -f $release/.env.production && -f $release/.release-sha && -f $release/.deploy-config ]] \
  || fail 'release directory is missing or incomplete'
[[ $(stat -c '%a' "$release/.env.production" 2>/dev/null) == 600 ]] || fail '.env.production must have mode 0600'
[[ $(cat "$release/.release-sha") == "$commit_sha" ]] || fail 'release SHA metadata is invalid'
[[ $(sed -n 's/^GIS_DEPLOY_ENV=//p' "$release/.deploy-config") == "$environment" ]] \
  || fail 'release environment metadata is invalid'
[[ $(sed -n 's/^GIS_COMPOSE_PROJECT_NAME=//p' "$release/.deploy-config") == "$project" ]] \
  || fail 'release Compose project metadata is invalid'

env_value() {
  local name=$1 count value
  count=$(awk -F= -v key="$name" '$1 == key { count++ } END { print count + 0 }' "$release/.env.production")
  [[ $count == 1 ]] || fail "runtime configuration must define $name exactly once"
  value=$(sed -n "s/^$name=//p" "$release/.env.production")
  [[ -n $value ]] || fail "runtime configuration has an empty $name"
  printf '%s' "$value"
}
for key in \
  GIS_COMPOSE_PROJECT_NAME GIS_BASE_PATH GIS_FRONTEND_ORIGIN VITE_DSS_FRONTEND_URL VITE_DSS_RETURN_URL \
  GIS_DSS_EDGE_NETWORK GIS_DSS_AUTH_NETWORK \
  GIS_POSTGIS_NETWORK_SUBNET GIS_APP_NETWORK_SUBNET GIS_EGRESS_NETWORK_SUBNET \
  POSTGIS_DB POSTGIS_ADMIN_USER POSTGIS_ADMIN_PASSWORD POSTGIS_APP_PASSWORD \
  DSS_JWT_SECRET GIS_SERVICE_TOKEN; do
  env_value "$key" >/dev/null
done
[[ $(env_value GIS_BASE_PATH) == /gis ]] || fail 'GIS_BASE_PATH must be /gis'
[[ $(env_value GIS_COMPOSE_PROJECT_NAME) == "$project" ]] || fail 'Compose project does not match this environment'
if [[ $environment == production ]]; then
  [[ $(env_value GIS_FRONTEND_ORIGIN) == https://* \
    && $(env_value VITE_DSS_FRONTEND_URL) == https://* \
    && $(env_value VITE_DSS_RETURN_URL) == https://* ]] \
    || fail 'production browser URLs must use HTTPS'
fi
[[ $(env_value GIS_DSS_EDGE_NETWORK) == "$dss_project"_frontend-edge ]] \
  || fail 'shared DSS edge network does not match this environment'
[[ $(env_value GIS_DSS_AUTH_NETWORK) == "$dss_project"_dss-gis-upstream ]] \
  || fail 'shared DSS authentication network does not match this environment'
[[ $(env_value GIS_POSTGIS_NETWORK_SUBNET) != $(env_value GIS_APP_NETWORK_SUBNET) \
  && $(env_value GIS_POSTGIS_NETWORK_SUBNET) != $(env_value GIS_EGRESS_NETWORK_SUBNET) \
  && $(env_value GIS_APP_NETWORK_SUBNET) != $(env_value GIS_EGRESS_NETWORK_SUBNET) ]] \
  || fail 'GIS private network subnets must be different'
if grep -Eq '^[A-Za-z_][A-Za-z0-9_]*=.*<[^>]+>.*$' "$release/.env.production"; then
  fail 'runtime configuration still contains example placeholder values'
fi

for tool in docker flock stat readlink ln mv rm mkdir awk sed grep cut sleep; do
  command -v "$tool" >/dev/null 2>&1 || fail "required server command '$tool' is missing"
done
docker compose version >/dev/null 2>&1 || fail 'Docker Compose v2 is required'
docker info >/dev/null 2>&1 || fail 'deployment user cannot access Docker without sudo'

require_network() {
  local network=$1 owner
  owner=$(docker network inspect --format '{{ index .Labels "com.docker.compose.project" }}' "$network" 2>/dev/null) \
    || fail "required DSS network $network does not exist"
  [[ $owner == "$dss_project" ]] || fail "DSS network $network belongs to a different Compose project"
}
require_dss_service() {
  local service=$1 id state health
  id=$(docker ps -q --filter "label=com.docker.compose.project=$dss_project" \
    --filter "label=com.docker.compose.service=$service")
  [[ -n $id && $id != *$'\n'* ]] || fail "the DSS $service service is not deployed for $environment"
  state=$(docker inspect --format '{{.State.Status}}' "$id" 2>/dev/null) || fail "cannot inspect DSS $service"
  health=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}' "$id" 2>/dev/null) \
    || fail "cannot inspect DSS $service health"
  [[ $state == running && $health == healthy ]] || fail "DSS $service is not healthy"
}
require_network "$(env_value GIS_DSS_EDGE_NETWORK)"
require_network "$(env_value GIS_DSS_AUTH_NETWORK)"
require_dss_service frontend
require_dss_service backend
require_dss_service decision-models-service

lock_path="$root/deploy.lock"
[[ ! -L $lock_path ]] || fail 'deployment lock path is a symbolic link'
exec {lock_fd}>"$lock_path"
chmod 600 "$lock_path"
flock -n "$lock_fd" || fail 'another GIS deployment for this environment is already running'

dc_for() {
  local directory=$1
  shift
  local tag
  tag=$(printf '%s\n' "$directory" | sed 's#.*/##')
  GIS_DEPLOY_ENV="$environment" GIS_COMPOSE_PROJECT_NAME="$project" GIS_IMAGE_TAG="$tag" \
    docker compose --project-name "$project" --env-file "$directory/.env.production" \
      --file "$directory/compose.production.yaml" "$@"
}
wait_healthy() {
  local directory=$1 attempts=$2 attempt service id state health all_healthy
  shift 2
  for ((attempt=0; attempt<attempts; attempt++)); do
    all_healthy=1
    for service in "$@"; do
      id=$(dc_for "$directory" ps -q "$service" 2>/dev/null) || return 1
      if [[ -z $id ]]; then all_healthy=0; continue; fi
      state=$(docker inspect --format '{{.State.Status}}' "$id" 2>/dev/null) || return 1
      health=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}' "$id" 2>/dev/null) \
        || return 1
      [[ $state == running && $health == healthy ]] || all_healthy=0
    done
    (( all_healthy == 1 )) && return 0
    sleep 5
  done
  return 1
}
wait_completed() {
  local directory=$1 service=$2 attempts=$3 attempt id state exit_code
  for ((attempt=0; attempt<attempts; attempt++)); do
    id=$(dc_for "$directory" ps -aq "$service" 2>/dev/null) || return 1
    if [[ -n $id ]]; then
      state=$(docker inspect --format '{{.State.Status}}' "$id" 2>/dev/null) || return 1
      if [[ $state == exited ]]; then
        exit_code=$(docker inspect --format '{{.State.ExitCode}}' "$id" 2>/dev/null) || return 1
        [[ $exit_code == 0 ]] && return 0
        return 1
      fi
      [[ $state == dead ]] && return 1
    fi
    sleep 30
  done
  return 1
}
promote_current() {
  local id=$1 temporary="$root/.current-$release_id"
  rm -f -- "$temporary"
  ln -s "releases/$id" "$temporary"
  mv -Tf -- "$temporary" "$current"
}

previous=
candidate_pipeline=$(printf '%s\n' "$release_id" | cut -d- -f2)
if [[ -L $current ]]; then
  previous_id=$(readlink "$current")
  [[ $previous_id =~ ^releases/[[:xdigit:]]{40}-[0-9]+-[0-9]+$ ]] || fail 'current release link is invalid'
  previous="$base/$environment/$previous_id"
  [[ -d $previous && ! -L $previous && -f $previous/compose.production.yaml \
    && -f $previous/.env.production && -f $previous/.release-sha && -f $previous/.deploy-config ]] \
    || fail 'previous release is missing or incomplete'
  previous_id=$(printf '%s\n' "$previous_id" | sed 's#^releases/##')
  previous_pipeline=$(printf '%s\n' "$previous_id" | cut -d- -f2)
  (( candidate_pipeline == 0 || previous_pipeline <= candidate_pipeline )) \
    || fail 'this pipeline is older than the current healthy release'
elif [[ -e $current ]]; then
  fail 'current release path is not a symbolic link'
fi

deployment_started=0
migration_completed=0
deployment_complete=0
on_exit() {
  local status=$?
  trap - EXIT
  if (( deployment_started == 1 && deployment_complete == 0 )); then
    if [[ -n $previous ]]; then
      printf 'GIS deploy: restoring the previous GIS images\n' >&2
      if dc_for "$previous" up -d --no-deps gis-postgis gis-frontend gis-api gis-qgis-server \
        >/dev/null && wait_healthy "$previous" 180 gis-postgis gis-frontend gis-api gis-qgis-server; then
        previous_id=$(printf '%s\n' "$previous" | sed 's#.*/##')
        promote_current "$previous_id" && printf 'GIS deploy: previous GIS release is healthy again\n' >&2
      else
        printf 'GIS deploy: rollback health check failed; inspect the GIS Compose project before retrying\n' >&2
      fi
      if (( migration_completed == 1 )); then
        printf 'GIS deploy: database migrations were not reversed; review schema compatibility and use a forward migration or a verified database restore if needed\n' >&2
      fi
    else
      dc_for "$release" down --remove-orphans >/dev/null 2>&1 || true
      printf 'GIS deploy: first deployment failed; candidate containers were stopped and persistent volumes were kept\n' >&2
      if (( migration_completed == 1 )); then
        printf 'GIS deploy: database migrations were not reversed; inspect the schema before retrying or restoring a verified backup\n' >&2
      fi
    fi
  fi
  exit "$status"
}
trap on_exit EXIT

dc_for "$release" config --quiet
printf 'GIS deploy: building six environment-tagged images for %s\n' "$commit_sha"
dc_for "$release" build --pull
require_network "$(env_value GIS_DSS_EDGE_NETWORK)"
require_network "$(env_value GIS_DSS_AUTH_NETWORK)"
require_dss_service frontend
require_dss_service backend
require_dss_service decision-models-service
deployment_started=1
dc_for "$release" up -d gis-postgis
wait_healthy "$release" 60 gis-postgis || fail 'PostGIS did not become healthy within 300 seconds'
dc_for "$release" up -d gis-db-migrate
wait_completed "$release" gis-db-migrate 60 || fail 'database migrations did not complete successfully within 30 minutes'
migration_completed=1
printf 'GIS deploy: preparing persistent cartographic data (up to 120 minutes)\n'
dc_for "$release" up -d gis-qgis-world-data
wait_completed "$release" gis-qgis-world-data 240 || fail 'cartographic initialization failed or exceeded 120 minutes'
dc_for "$release" up -d --remove-orphans gis-frontend gis-api gis-qgis-server
wait_healthy "$release" 180 gis-postgis gis-frontend gis-api gis-qgis-server \
  || fail 'one or more GIS services did not become healthy within 900 seconds'
promote_current "$release_id"
deployment_complete=1
printf 'GIS deploy: frontend, API, QGIS Server, and PostGIS are healthy\n'

cleanup_releases() {
  local record id path keep_previous=0
  local image_repo="local/cretevalleygis-$environment"
  if ! command -v find >/dev/null 2>&1 || ! command -v sort >/dev/null 2>&1; then
    printf 'GIS deploy: warning: release cleanup skipped because find or sort is unavailable\n' >&2
    return 0
  fi
  while IFS= read -r record; do
    id=$(printf '%s\n' "$record" | cut -d' ' -f2-)
    [[ $id =~ ^[[:xdigit:]]{40}-[0-9]+-[0-9]+$ ]] || continue
    [[ $id == "$release_id" ]] && continue
    if (( keep_previous < 4 )); then
      keep_previous=$((keep_previous + 1))
      continue
    fi
    path="$releases/$id"
    [[ -d $path && ! -L $path ]] || continue
    rm -rf -- "$path" || {
      printf 'GIS deploy: warning: could not remove old code release %s\n' "$id" >&2
      continue
    }
    docker image rm \
      "$image_repo/gis-frontend:$id" \
      "$image_repo/gis-api:$id" \
      "$image_repo/gis-db-migrate:$id" \
      "$image_repo/gis-postgis:$id" \
      "$image_repo/gis-qgis-world-data:$id" \
      "$image_repo/gis-qgis-server:$id" >/dev/null 2>&1 \
      || printf 'GIS deploy: warning: some unused images for %s could not be removed\n' "$id" >&2
  done < <(find "$releases" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %f\n' 2>/dev/null | sort -rn)
}

cleanup_releases
