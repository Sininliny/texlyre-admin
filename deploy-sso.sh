#!/usr/bin/env bash
set -euo pipefail
umask 077

source_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "${TEXLYRE_DEPLOY_DIR:-/opt/texlyre}"
state_file=.portal-sso-backup

usage() {
  printf 'Usage: %s apply [frontend-vTAG] | rollback\n' "$0" >&2
  exit 2
}

[[ $# -ge 1 ]] || usage
exec 9>.portal-sso.lock
flock -n 9 || { printf 'Another SSO rollout is running.\n' >&2; exit 1; }

restore() {
  local backup="$1"
  cp -p "$backup/.env" .env
  cp -p "$backup/docker-compose.portal.yml" docker-compose.portal.yml
  cp -a "$backup/admin-portal/." admin-portal/
  if [[ -f "$backup/docker-compose.frontend.yml" ]]; then
    cp -p "$backup/docker-compose.frontend.yml" docker-compose.frontend.yml
  fi
  if [[ -f "$backup/portal-extra-links.tmpl" ]]; then
    cp -p "$backup/portal-extra-links.tmpl" portal-extra-links.tmpl
  fi
  if [[ -s "$backup/portal-image" ]]; then
    local image image_name
    image="$(sed -n '1p' "$backup/portal-image")"
    image_name="$(sed -n '2p' "$backup/portal-image")"
    docker image tag "$image" "$image_name"
  fi
  docker compose config --quiet
  docker compose up -d --no-build --remove-orphans
}

case "$1" in
  rollback)
    [[ $# -eq 1 && -s "$state_file" ]] || usage
    backup="$(cat "$state_file")"
    [[ "$backup" =~ ^backup-[0-9T-Z-]+-sso$ && -f "$backup/.env" ]] || exit 1
    restore "$backup"
    rm -f "$state_file"
    printf 'Restored Compose configuration from %s.\n' "$backup"
    exit 0
    ;;
  apply) [[ $# -le 2 ]] || usage ;;
  *) usage ;;
esac

tag="${2:-${TEXLYRE_SSO_TAG:-frontend-v0.14.10-sso.1}}"
[[ "$tag" =~ ^frontend-v[0-9][A-Za-z0-9._-]{0,117}$ ]] || usage
[[ -f .env && -d portal-credentials && -f docker-compose.portal.yml && -d admin-portal &&
   -f "$source_dir/docker-compose.frontend.yml" && -f "$source_dir/deploy/forgejo/extra_links.tmpl" ]] || {
  printf 'Run with an installed portal and a separate checkout of the SSO release.\n' >&2
  exit 1
}
[[ "$source_dir" != "$PWD" ]] || { printf 'Keep the release checkout separate from the live Compose project.\n' >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
docker compose config --format json >"$work/current.json"
docker compose config --environment >"$work/current.env"
image="ghcr.io/sininliny/texlyre-frontend:$tag"

python3 - "$work" "$image" <<'PY'
import json
import pathlib
import re
import sys
import time

work, image = pathlib.Path(sys.argv[1]), sys.argv[2]
current = json.loads((work / 'current.json').read_text())
environment = dict(line.split('=', 1) for line in (work / 'current.env').read_text().splitlines() if '=' in line)
base = environment.get('BASE_DOMAIN', '')
if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9.-]+', base):
    sys.exit('Set a bare BASE_DOMAIN in the Compose configuration.')
files = environment.get('COMPOSE_FILE', '').split(environment.get('COMPOSE_PATH_SEPARATOR', ':'))
if 'docker-compose.portal.yml' not in files:
    sys.exit('The current Compose file list must include docker-compose.portal.yml.')
files = [file for file in files if pathlib.PurePath(file).name not in {'docker-compose.enforce.yml', 'docker-compose.frontend.yml'}]
files.append('docker-compose.frontend.yml')

frontend = current.get('services', {}).get('texlyre-frontend', {}).get('environment', {})
def data(name, fallback='{}'):
    value = json.loads(frontend.get(name) or environment.get(name) or fallback)
    if not isinstance(value, dict):
        sys.exit(f'{name} must be a JSON object.')
    return value

desktop = data('TEXLYRE_USERDATA')
mobile = data('TEXLYRE_USERDATA_MOBILE', json.dumps(desktop))
override = pathlib.Path('enforce/managed-settings.json')
keys = {'collab-provider-type', 'collab-websocket-server', 'collab-signaling-servers', 'collab-auto-reconnect'}
managed = {key: value for key, value in desktop.get('settings', {}).items() if key in keys}
managed.update(desktop.get('managed', {}).get('settings', {}))
if override.is_file():
    extra = json.loads(override.read_text())
    if not isinstance(extra, dict):
        sys.exit('enforce/managed-settings.json must map setting IDs to values.')
    managed.update(extra)
else:
    # Preserve settings explicitly named by the old JavaScript without executing it.
    for script in pathlib.Path('enforce').glob('*.js'):
        source = script.read_text()
        names = set(re.findall(r"""['"]([a-z][a-z0-9]*(?:-[a-z0-9]+){2,})['"]\s*[\]:=]""", source))
        unknown = names - set(desktop.get('settings', {})) - {'texlyre-settings', 'texlyre-current-user'}
        if unknown:
            sys.exit('Export the enforcement settings into enforce/managed-settings.json before rollout.')
        managed.update({key: desktop['settings'][key] for key in names if key in desktop.get('settings', {})})
if managed.get('collab-provider-type') != 'websocket' or not str(managed.get('collab-websocket-server', '')).startswith('wss://'):
    sys.exit('Preserve the live WebSocket provider and wss:// endpoint in managed settings before rollout.')

def configure(userdata):
    userdata['auth'] = {'mode': 'portal', 'identityUrl': '/_account/me', 'signOutUrl': '/_account/logout'}
    userdata['managed'] = {**userdata.get('managed', {}), 'settings': managed}
    userdata['settings'] = {key: value for key, value in userdata.get('settings', {}).items() if key not in managed}
    forced = userdata.get('forceUpdate', {})
    if 'settings' in forced:
        forced['settings'] = [key for key in forced['settings'] if key not in managed]
    userdata['version'] = 'portal-sso-' + str(time.time_ns())
    return json.dumps(userdata, ensure_ascii=False, separators=(',', ':'))

values = {
    'COMPOSE_FILE': environment.get('COMPOSE_PATH_SEPARATOR', ':').join(files),
    'TEXLYRE_FRONTEND_IMAGE': image,
    'TEXLYRE_USERDATA': configure(desktop),
    'TEXLYRE_USERDATA_MOBILE': configure(mobile),
}
lines = pathlib.Path('.env').read_text().splitlines(keepends=True)
output = []
for line in lines:
    match = re.match(r'^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=', line)
    if match and match.group(1) in values:
        # Existing multi-line values need normalization through Compose before this rewrite.
        raw = line.split('=', 1)[1].strip()
        if raw.startswith("'") and not raw[1:].endswith("'"):
            sys.exit('Put the editable Compose assignments on individual lines before rollout.')
        continue
    output.append(line)
for key, value in values.items():
    quoted = value.replace("'", "\\'")
    output.append(f"\n{key}='{quoted}'\n")
(work / 'next.env').write_text(''.join(output))
(work / 'base').write_text(base.lower())
PY

if [[ ! -s "$state_file" ]]; then
  backup="backup-$(date -u +%Y%m%dT%H%M%SZ)-sso"
  mkdir -m 0700 "$backup"
  cp -a .env docker-compose*.yml portal-credentials admin-portal "$backup/"
  if [[ -f portal-extra-links.tmpl ]]; then cp -p portal-extra-links.tmpl "$backup/"; fi
  container="$(docker compose ps -q account-portal)"
  [[ -n "$container" ]] || { printf 'The current account portal must be running.\n' >&2; exit 1; }
  docker inspect --format '{{.Image}}{{println}}{{.Config.Image}}' "$container" >"$backup/portal-image"
  printf '%s\n' "$backup" >"$state_file"
fi
backup="$(cat "$state_file")"
[[ "$backup" =~ ^backup-[0-9T-Z-]+-sso$ && -f "$backup/.env" ]] || exit 1
trap 'rc=$?; trap - ERR; printf "SSO rollout failed. Restoring %s.\n" "$backup" >&2; restore "$backup"; exit "$rc"' ERR

if [[ ! -e portal-credentials/local-key-secret ]]; then
  local_key="$(mktemp portal-credentials/.local-key.XXXXXX)"
  dd if=/dev/urandom of="$local_key" bs=32 count=1 status=none
  chown 0:1000 "$local_key"
  chmod 0440 "$local_key"
  mv -n "$local_key" portal-credentials/local-key-secret
fi
[[ "$(wc -c < portal-credentials/local-key-secret)" -eq 32 ]]
base="$(cat "$work/base")"
sed "s/@BASE_DOMAIN@/$base/g" "$source_dir/deploy/forgejo/extra_links.tmpl" >"$work/portal-extra-links.tmpl"
install -m 0444 "$work/portal-extra-links.tmpl" portal-extra-links.tmpl
install -m 0644 "$source_dir/docker-compose.frontend.yml" docker-compose.frontend.yml
install -m 0644 "$source_dir/docker-compose.portal.yml" docker-compose.portal.yml
cp -a "$source_dir/admin-portal/." admin-portal/
install -m 0600 "$work/next.env" .env
docker compose config --quiet
docker compose pull texlyre-frontend
docker compose build account-portal
docker compose up -d --no-build --remove-orphans

editor="https://texlyre.$base"
for attempt in {1..20}; do
  status="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "$editor/_account/me" || true)"
  [[ "$status" == 401 ]] && break
  sleep 2
done
[[ "$status" == 401 ]]
[[ "$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 -H 'Sec-Fetch-Site: cross-site' "$editor/_account/me")" == 403 ]]
[[ "$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 -H 'Accept: text/html' "$editor/texlyre/")" == 302 ]]
printf 'Applied %s. Rollback backup: %s\n' "$image" "$backup"
