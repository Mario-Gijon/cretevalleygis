#!/usr/bin/env bash
set -Ee -o pipefail
umask 077

fail() {
  printf 'GIS deploy: %s\n' "$1" >&2
  exit 1
}

environment=$1
case "$environment" in
  desarrollo)
    expected_branch=desarrollo
    expected_job=deploy_gis_desarrollo
    ;;
  production)
    expected_branch=main
    expected_job=deploy_gis_production
    ;;
  *) fail 'deployment environment is not permitted' ;;
esac

[[ $CI_PIPELINE_SOURCE == push \
  && $CI_COMMIT_BRANCH == "$expected_branch" \
  && $CI_ENVIRONMENT_NAME == "$environment" \
  && $CI_JOB_NAME == "$expected_job" \
  && $CI_COMMIT_REF_PROTECTED == true ]] \
  || fail 'deployment is restricted to its matching GitLab push job and protected branch'

for tool in bash git ssh ssh-keygen tar mktemp install awk sed grep; do
  command -v "$tool" >/dev/null 2>&1 || fail "required runner command '$tool' is missing"
done

[[ $CI_COMMIT_SHA =~ ^[[:xdigit:]]{40}$ ]] || fail 'CI_COMMIT_SHA is missing or invalid'
[[ $CI_PIPELINE_ID =~ ^[0-9]+$ && $CI_JOB_ID =~ ^[0-9]+$ ]] \
  || fail 'GitLab pipeline and job identifiers are missing or invalid'
[[ $GIS_SSH_HOST =~ ^[A-Za-z0-9][A-Za-z0-9.-]*$ ]] \
  || fail 'GIS_SSH_HOST must be a hostname or IPv4 address'
[[ $GIS_SSH_USER =~ ^[A-Za-z_][A-Za-z0-9_.-]*$ ]] \
  || fail 'GIS_SSH_USER has an invalid format'
[[ $GIS_SSH_PORT =~ ^[0-9]{1,5}$ ]] \
  && (( GIS_SSH_PORT >= 1 && GIS_SSH_PORT <= 65535 )) \
  || fail 'GIS_SSH_PORT must be between 1 and 65535'
[[ $GIS_DEPLOY_ROOT =~ ^[A-Za-z0-9._-]+$ && $GIS_DEPLOY_ROOT != . && $GIS_DEPLOY_ROOT != .. ]] \
  || fail 'GIS_DEPLOY_ROOT must be one directory name under the deployment user home'

require_file_variable() {
  local name=$1 path
  path=$(printenv "$name" 2>/dev/null || true)
  [[ -n $path && -f $path && ! -L $path && -s $path ]] \
    || fail "$name must be a non-empty GitLab File variable"
}

require_file_variable GIS_SSH_PRIVATE_KEY
require_file_variable GIS_SSH_KNOWN_HOSTS
require_file_variable GIS_ENV_FILE
if git ls-files --error-unmatch -- .env.production >/dev/null 2>&1; then
  fail '.env.production must never be tracked in the repository'
fi
ssh-keygen -y -f "$GIS_SSH_PRIVATE_KEY" </dev/null >/dev/null 2>&1 \
  || fail 'GIS_SSH_PRIVATE_KEY is invalid or requires a passphrase'
ssh-keygen -lf "$GIS_SSH_KNOWN_HOSTS" >/dev/null 2>&1 \
  || fail 'GIS_SSH_KNOWN_HOSTS is not a valid known_hosts file'
known_host=$GIS_SSH_HOST
if [[ $GIS_SSH_PORT != 22 ]]; then
  known_host="[$GIS_SSH_HOST]:$GIS_SSH_PORT"
fi
ssh-keygen -F "$known_host" -f "$GIS_SSH_KNOWN_HOSTS" >/dev/null 2>&1 \
  || fail 'GIS_SSH_KNOWN_HOSTS has no verified key for GIS_SSH_HOST and GIS_SSH_PORT'

env_value() {
  local name=$1 count value
  count=$(awk -F= -v key="$name" '$1 == key { count++ } END { print count + 0 }' "$GIS_ENV_FILE")
  [[ $count == 1 ]] || fail "GIS_ENV_FILE must define $name exactly once"
  value=$(sed -n "s/^$name=//p" "$GIS_ENV_FILE")
  [[ -n $value ]] || fail "GIS_ENV_FILE has an empty $name"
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
[[ $(env_value GIS_BASE_PATH) == /gis ]] || fail 'GIS_BASE_PATH must be /gis for the DSS ingress route'
[[ $(env_value GIS_COMPOSE_PROJECT_NAME) == "cretevalleygis-"$environment ]] \
  || fail 'GIS_COMPOSE_PROJECT_NAME does not match this environment'
if [[ $environment == production ]]; then
  [[ $(env_value GIS_FRONTEND_ORIGIN) == https://* \
    && $(env_value VITE_DSS_FRONTEND_URL) == https://* \
    && $(env_value VITE_DSS_RETURN_URL) == https://* ]] \
    || fail 'production browser URLs must use HTTPS'
fi
[[ $(env_value GIS_DSS_EDGE_NETWORK) == "cretevalleydss-"$environment"_frontend-edge" ]] \
  || fail 'GIS_DSS_EDGE_NETWORK does not match the DSS Compose project for this environment'
[[ $(env_value GIS_DSS_AUTH_NETWORK) == "cretevalleydss-"$environment"_dss-gis-upstream" ]] \
  || fail 'GIS_DSS_AUTH_NETWORK does not match the DSS Compose project for this environment'
[[ $(env_value GIS_POSTGIS_NETWORK_SUBNET) != $(env_value GIS_APP_NETWORK_SUBNET) \
  && $(env_value GIS_POSTGIS_NETWORK_SUBNET) != $(env_value GIS_EGRESS_NETWORK_SUBNET) \
  && $(env_value GIS_APP_NETWORK_SUBNET) != $(env_value GIS_EGRESS_NETWORK_SUBNET) ]] \
  || fail 'GIS private network subnets must be different within this environment'
if grep -Eq '^[A-Za-z_][A-Za-z0-9_]*=.*<[^>]+>.*$' "$GIS_ENV_FILE"; then
  fail 'GIS_ENV_FILE still contains example placeholder values'
fi

release_id="$CI_COMMIT_SHA-$CI_PIPELINE_ID-$CI_JOB_ID"
target="$GIS_SSH_USER@$GIS_SSH_HOST"
work_dir=$(mktemp -d "/tmp/cretevalleygis-deploy.XXXXXXXX")
cleanup() {
  rm -rf -- "$work_dir"
}
trap cleanup EXIT

git archive --format=tar --output="$work_dir/source.tar" "$CI_COMMIT_SHA"
install -m 600 -- "$GIS_ENV_FILE" "$work_dir/.env.production"
tar -C "$work_dir" -cf "$work_dir/bundle.tar" source.tar .env.production

ssh_remote() {
  ssh \
    -p "$GIS_SSH_PORT" \
    -i "$GIS_SSH_PRIVATE_KEY" \
    -o IdentitiesOnly=yes \
    -o BatchMode=yes \
    -o ConnectTimeout=15 \
    -o ServerAliveInterval=20 \
    -o ServerAliveCountMax=3 \
    -o StrictHostKeyChecking=yes \
    -o UserKnownHostsFile="$GIS_SSH_KNOWN_HOSTS" \
    -o GlobalKnownHostsFile=/dev/null \
    "$@"
}

remote_upload="set -eu; umask 077; base=\"\$HOME/$GIS_DEPLOY_ROOT\"; root=\"\$base/$environment\"; test ! -L \"\$base\" && test ! -L \"\$root\"; mkdir -m 700 -p \"\$base\" \"\$root/incoming\"; chmod 700 \"\$base\" \"\$root\" \"\$root/incoming\"; test ! -L \"\$root/incoming\"; bundle=\"\$root/incoming/$release_id.tar\"; temporary=\"\$root/incoming/.$release_id.tmp\"; test ! -e \"\$bundle\" && test ! -e \"\$temporary\"; trap 'rm -f -- \"\$temporary\"' EXIT HUP INT TERM; cat > \"\$temporary\"; test -s \"\$temporary\"; mv \"\$temporary\" \"\$bundle\"; trap - EXIT HUP INT TERM"
cat "$work_dir/bundle.tar" | ssh_remote "$target" "$remote_upload"

ssh_remote "$target" sh -s -- \
  "$environment" "$CI_COMMIT_SHA" "$release_id" "$GIS_DEPLOY_ROOT" <<'REMOTE'
set -eu
umask 077

environment=$1
commit_sha=$2
release_id=$3
deploy_root_name=$4

case "$environment" in desarrollo|production) ;; *) exit 1 ;; esac
case "$commit_sha" in *[!a-fA-F0-9]*|'') exit 1 ;; esac
case "$release_id" in "$commit_sha"-[0-9]*-[0-9]*) ;; *) exit 1 ;; esac
case "$deploy_root_name" in *[!A-Za-z0-9._-]*|''|.|..) exit 1 ;; esac

base="$HOME/$deploy_root_name"
root="$base/$environment"
incoming="$root/incoming/$release_id.tar"
release="$root/releases/$release_id"
temporary="$root/releases/.$release_id.tmp"

test ! -L "$base" && test ! -L "$root" && test ! -L "$root/incoming" && test ! -L "$root/releases"
mkdir -m 700 -p "$base" "$root/incoming" "$root/releases"
chmod 700 "$base" "$root" "$root/incoming" "$root/releases"
test -f "$incoming" && test ! -L "$incoming"
test ! -e "$release" && test ! -e "$temporary"
mkdir -m 700 "$temporary"
environment_payload="$root/incoming/.$release_id.env"
test ! -e "$environment_payload"
cleanup() {
  test ! -L "$root" && test ! -L "$root/releases" || return 0
  rm -rf -- "$temporary"
  rm -f -- "$environment_payload"
  rm -f -- "$incoming"
}
trap cleanup EXIT HUP INT TERM
tar -xf "$incoming" -C "$temporary"
test -f "$temporary/.env.production" && test ! -L "$temporary/.env.production" \
  && test -s "$temporary/.env.production"
mv "$temporary/.env.production" "$environment_payload"
test -f "$temporary/source.tar" && test ! -L "$temporary/source.tar"
tar -xf "$temporary/source.tar" -C "$temporary"
rm -f -- "$temporary/source.tar"
rm -rf -- "$temporary/.env.production"
install -m 600 -- "$environment_payload" "$temporary/.env.production"
rm -f -- "$environment_payload"
chmod 600 "$temporary/.env.production"
printf '%s\n' "$commit_sha" > "$temporary/.release-sha"
printf 'GIS_DEPLOY_ENV=%s\nGIS_COMPOSE_PROJECT_NAME=cretevalleygis-%s\n' \
  "$environment" "$environment" > "$temporary/.deploy-config"
chmod 600 "$temporary/.release-sha" "$temporary/.deploy-config"
mv "$temporary" "$release"
trap - EXIT HUP INT TERM
rm -f -- "$incoming"
exec bash "$release/scripts/deploy-remote.sh" "$environment" "$commit_sha" "$release_id" "$deploy_root_name"
REMOTE
