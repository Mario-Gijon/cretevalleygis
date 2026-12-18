#!/usr/bin/env bash
set -Eeuo pipefail

fail() {
  printf 'GIS CI deploy simulation: %s\n' "$1" >&2
  exit 1
}

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
commit_sha=${GIS_SIM_COMMIT_SHA:-$(git -C "$repo_root" rev-parse HEAD)}
[[ $commit_sha =~ ^[[:xdigit:]]{40}$ ]] || fail 'GIS_SIM_COMMIT_SHA must identify a local commit'

for tool in bash git ssh-keygen tar mktemp install; do
  command -v "$tool" >/dev/null 2>&1 || fail "required local command $tool is missing"
done

test_root=$(mktemp -d "/tmp/cretevalleygis-ci-sim.XXXXXXXX")
trap 'rm -rf -- "$test_root"' EXIT
fake_bin="$test_root/bin"
remote_home="$test_root/remote-home"
mkdir -m 700 "$fake_bin" "$remote_home"

cat > "$fake_bin/ssh" <<'SSH'
#!/usr/bin/env bash
set -Eeuo pipefail
printf 'ssh\n' >> "$FAKE_SSH_LOG"
while (($#)); do
  case "$1" in
    -p|-i|-o) shift 2 ;;
    *) break ;;
  esac
done
[[ ${1:-} == deployer@deploy.local ]] || exit 90
shift
export HOME=$FAKE_REMOTE_HOME
if [[ ${1:-} == sh && ${2:-} == -s ]]; then
  shift 2
  exec /bin/sh -s "$@"
fi
[[ $# == 1 ]] || exit 91
exec /bin/sh -c "$1"
SSH

cat > "$fake_bin/docker" <<'DOCKER'
#!/usr/bin/env bash
set -Eeuo pipefail
if [[ ${1:-} == compose ]]; then
  shift
  arguments="$*"
  project=unknown
  if [[ ${1:-} == --project-name ]]; then project=$2; fi
  printf 'compose project=%s tag=%s args=%s\n' "$project" "${GIS_IMAGE_TAG:-none}" "$arguments" >> "$FAKE_DOCKER_LOG"
  if [[ " $arguments " == *" version "* ]]; then
    printf 'Docker Compose version v2.simulation\n'
    exit 0
  fi
  if [[ " $arguments " == *" ps -q "* || " $arguments " == *" ps -aq "* ]]; then
    service=
    for argument in "$@"; do service=$argument; done
    printf 'gis-%s-%s\n' "$service" "${GIS_IMAGE_TAG:-none}"
    exit 0
  fi
  if [[ " $arguments " == *" up "* && " $arguments " == *" gis-frontend "* \
      && -n ${FAKE_DOCKER_FAIL_TAG:-} && ${GIS_IMAGE_TAG:-} == "$FAKE_DOCKER_FAIL_TAG" ]]; then
    exit 42
  fi
  exit 0
fi
if [[ ${1:-} == network && ${2:-} == inspect ]]; then
  network=${5:-}
  case "$network" in
    cretevalleydss-desarrollo_*) printf 'cretevalleydss-desarrollo\n' ;;
    cretevalleydss-production_*) printf 'cretevalleydss-production\n' ;;
    *) exit 92 ;;
  esac
  exit 0
fi
if [[ ${1:-} == ps && ${2:-} == -q ]]; then
  service=unknown
  for argument in "$@"; do
    case "$argument" in label=com.docker.compose.service=*) service=${argument#*=} ;; esac
  done
  printf 'dss-%s\n' "$service"
  exit 0
fi
if [[ ${1:-} == inspect ]]; then
  format=$3
  container=${4:-}
  case "$format" in
    *State.Status*)
      case "$container" in *gis-db-migrate*|*gis-qgis-world-data*) printf 'exited\n' ;; *) printf 'running\n' ;; esac
      ;;
    *State.ExitCode*) printf '0\n' ;;
    *State.Health*) printf 'healthy\n' ;;
    *) exit 93 ;;
  esac
  exit 0
fi
if [[ ${1:-} == info ]]; then exit 0; fi
exit 94
DOCKER
chmod 700 "$fake_bin/ssh" "$fake_bin/docker"

ssh_key="$test_root/deploy-key"
ssh-keygen -q -t ed25519 -N '' -f "$ssh_key"
public_key=$(ssh-keygen -y -f "$ssh_key")
known_hosts="$test_root/known_hosts"
printf 'deploy.local %s\n' "$public_key" > "$known_hosts"
env_file="$test_root/runtime.env"
cat > "$env_file" <<'ENVIRONMENT'
GIS_COMPOSE_PROJECT_NAME=cretevalleygis-desarrollo
GIS_BASE_PATH=/gis
GIS_FRONTEND_ORIGIN=https://synthetic.example.test
VITE_DSS_FRONTEND_URL=https://synthetic.example.test
VITE_DSS_RETURN_URL=https://synthetic.example.test/dashboard/create
GIS_DSS_EDGE_NETWORK=cretevalleydss-desarrollo_frontend-edge
GIS_DSS_AUTH_NETWORK=cretevalleydss-desarrollo_dss-gis-upstream
GIS_POSTGIS_NETWORK_SUBNET=10.254.250.0/24
GIS_APP_NETWORK_SUBNET=10.254.251.0/24
GIS_EGRESS_NETWORK_SUBNET=10.254.252.0/24
POSTGIS_DB=synthetic_gis
POSTGIS_ADMIN_USER=synthetic_admin
POSTGIS_ADMIN_PASSWORD=synthetic-admin-secret
POSTGIS_APP_PASSWORD=synthetic-app-secret
DSS_JWT_SECRET=synthetic-dss-jwt
GIS_SERVICE_TOKEN=synthetic-gis-service
ENVIRONMENT

docker_log="$test_root/docker.log"
ssh_log="$test_root/ssh.log"
: > "$docker_log"
: > "$ssh_log"
run_deploy() {
  local job_id=$1 fail_tag=${2:-} selected_env_file=${3:-$env_file}
  local protected_ref=${4:-true} selected_branch=${5:-desarrollo}
  env \
    PATH="$fake_bin:$PATH" \
    FAKE_REMOTE_HOME="$remote_home" \
    FAKE_DOCKER_LOG="$docker_log" \
    FAKE_DOCKER_FAIL_TAG="$fail_tag" \
    FAKE_SSH_LOG="$ssh_log" \
    CI_PIPELINE_SOURCE=push \
    CI_COMMIT_BRANCH="$selected_branch" \
    CI_ENVIRONMENT_NAME=desarrollo \
    CI_JOB_NAME=deploy_gis_desarrollo \
    CI_COMMIT_REF_PROTECTED="$protected_ref" \
    CI_COMMIT_SHA="$commit_sha" \
    CI_PIPELINE_ID=24001 \
    CI_JOB_ID="$job_id" \
    GIS_SSH_HOST=deploy.local \
    GIS_SSH_USER=deployer \
    GIS_SSH_PORT=22 \
    GIS_DEPLOY_ROOT=simulation-root \
    GIS_SSH_PRIVATE_KEY="$ssh_key" \
    GIS_SSH_KNOWN_HOSTS="$known_hosts" \
    GIS_ENV_FILE="$selected_env_file" \
    bash "$repo_root/scripts/ci-deploy.sh" desarrollo
}

release_root="$remote_home/simulation-root/desarrollo"
persistent_root="$release_root/persistent"
mkdir -m 700 -p "$persistent_root"
printf 'synthetic persistent PostGIS bytes\n' > "$persistent_root/postgis.marker"
printf 'synthetic persistent map bytes\n' > "$persistent_root/world-data.marker"
first_id="$commit_sha-24001-1"
second_id="$commit_sha-24001-2"
failed_id="$commit_sha-24001-3"

run_deploy 1
first_release="$release_root/releases/$first_id"
[[ -d $first_release ]] || fail 'first release was not extracted and prepared'
cmp -s "$env_file" "$first_release/.env.production" || fail 'private runtime file was not preserved'
[[ $(stat -c '%a' "$first_release/.env.production") == 600 ]] || fail 'runtime file mode is not 0600'
[[ $(cat "$first_release/.release-sha") == "$commit_sha" ]] || fail 'release SHA metadata is incorrect'
[[ $(readlink "$release_root/current") == "releases/$first_id" ]] || fail 'first release was not promoted'

run_deploy 2
[[ -d $release_root/releases/$first_id && -d $release_root/releases/$second_id ]] \
  || fail 'repeating the same SHA removed a release needed for rollback'
[[ $(readlink "$release_root/current") == "releases/$second_id" ]] || fail 'second release was not promoted'
for release_tag in "$first_id" "$second_id"; do
  grep -F "tag=$release_tag" "$docker_log" | grep -F 'build --pull' >/dev/null \
    || fail "release $release_tag was not built with a unique image tag"
done

postgis_line=$(grep -nF "tag=$first_id" "$docker_log" | grep -F 'up -d gis-postgis' | cut -d: -f1)
migration_line=$(grep -nF "tag=$first_id" "$docker_log" | grep -F 'up -d gis-db-migrate' | cut -d: -f1)
cartography_line=$(grep -nF "tag=$first_id" "$docker_log" | grep -F 'up -d gis-qgis-world-data' | cut -d: -f1)
frontend_line=$(grep -nF "tag=$first_id" "$docker_log" | grep -F 'gis-frontend gis-api gis-qgis-server' | cut -d: -f1)
(( postgis_line < migration_line && migration_line < cartography_line && cartography_line < frontend_line )) \
  || fail 'database, cartography, and application updates ran out of order'

if run_deploy 3 "$failed_id"; then
  fail 'the simulated candidate failure unexpectedly succeeded'
fi
[[ $(readlink "$release_root/current") == "releases/$second_id" ]] \
  || fail 'rollback did not restore the previous release'
grep -F "tag=$second_id" "$docker_log" | grep -F 'up -d --no-deps gis-postgis gis-frontend gis-api gis-qgis-server' >/dev/null \
  || fail 'rollback did not restart the previous release-specific GIS images'
if grep -E 'down .* -v|volume (rm|prune)|project=cretevalleydss-' "$docker_log" >/dev/null; then
  fail 'simulation attempted to remove volumes or manage the DSS Compose project'
fi
[[ -s $persistent_root/postgis.marker && -s $persistent_root/world-data.marker ]] \
  || fail 'persistent data markers were removed'
[[ $(wc -l < "$ssh_log") == 6 ]] || fail 'development with production network names reached SSH'

bad_env="$test_root/production-network.env"
sed 's/cretevalleydss-desarrollo_frontend-edge/cretevalleydss-production_frontend-edge/' "$env_file" > "$bad_env"
before_ssh=$(wc -l < "$ssh_log")
if run_deploy 4 '' "$bad_env"; then
  fail 'development accepted the production DSS network'
fi
[[ $(wc -l < "$ssh_log") == "$before_ssh" ]] || fail 'invalid development network configuration reached SSH'

if run_deploy 5 '' "$env_file" false; then
  fail 'an unprotected development branch was allowed to deploy'
fi
[[ $(wc -l < "$ssh_log") == "$before_ssh" ]] || fail 'an unprotected branch reached SSH'

printf 'GIS CI deploy simulation passed: SSH transfer, release extraction, same-SHA retry, rollback, persistence, DSS isolation, and development network guard.\n'
