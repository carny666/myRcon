#!/usr/bin/env bash
set -Eeuo pipefail

project_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
env_file="${MYRCON_ENV_FILE:-${project_dir}/deploy.env}"
required_node_major=18

if [[ ! -f "${env_file}" ]]; then
    echo "Environment file not found: ${env_file}" >&2
    echo "Copy deploy.env.example to deploy.env and configure it." >&2
    exit 1
fi

set -a
# shellcheck source=/dev/null
source "${env_file}"
set +a

deploy_target="${DEPLOY_TARGET:-/var/www/api/myRcon}"
pm2_app_name="${PM2_APP_NAME:-myRcon}"

if [[ "${deploy_target}" != /* ]]; then
    echo "DEPLOY_TARGET must be an absolute path." >&2
    exit 1
fi

if [[ ! "${DEPLOY_URL:-}" =~ ^https?:// ]]; then
    echo "DEPLOY_URL must be set to an http:// or https:// URL." >&2
    exit 1
fi

for command_name in node npm pm2; do
    if ! command -v "${command_name}" >/dev/null 2>&1; then
        echo "Required command not found: ${command_name}" >&2
        exit 1
    fi
done

node_major="$(node -p "process.versions.node.split('.')[0]")"
if ((node_major < required_node_major)); then
    echo "Node.js ${required_node_major}+ is required; found $(node --version)." >&2
    exit 1
fi

mkdir -p "${deploy_target}/scripts"

application_files=(index.js package.json package-lock.json README.md config.example.json deploy.env.example)
for file_name in "${application_files[@]}"; do
    install -m 0644 "${project_dir}/${file_name}" "${deploy_target}/${file_name}"
done
install -m 0755 "${project_dir}/scripts/start.sh" "${deploy_target}/scripts/start.sh"
install -m 0600 "${env_file}" "${deploy_target}/deploy.env"

cd "${deploy_target}"
npm ci --omit=dev

if [[ "${MYRCON_INSTALL_ONLY:-0}" == "1" ]]; then
    echo "Application installed at ${deploy_target}; PM2 was not changed."
    exit 0
fi

if pm2 describe "${pm2_app_name}" >/dev/null 2>&1; then
    pm2 stop "${pm2_app_name}"
    pm2 delete "${pm2_app_name}"
fi

pm2 start "${deploy_target}/scripts/start.sh" --name "${pm2_app_name}" --cwd "${deploy_target}"
pm2 save
pm2 status "${pm2_app_name}"

if command -v xdg-open >/dev/null 2>&1; then
    xdg-open "${DEPLOY_URL}" >/dev/null 2>&1 &
elif command -v gio >/dev/null 2>&1; then
    gio open "${DEPLOY_URL}" >/dev/null 2>&1 &
else
    echo "Deployment complete. Open ${DEPLOY_URL} in a browser."
fi
