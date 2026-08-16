#!/usr/bin/env bash
set -Eeuo pipefail

project_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
env_file="${MYRCON_ENV_FILE:-${project_dir}/deploy.env}"

if [[ ! -f "${env_file}" ]]; then
    echo "Environment file not found: ${env_file}" >&2
    echo "Copy deploy.env.example to deploy.env and configure it." >&2
    exit 1
fi

set -a
# shellcheck source=/dev/null
source "${env_file}"
set +a

required_variables=(RCON_HOST RCON_PORT RCON_PASSWORD)
for variable_name in "${required_variables[@]}"; do
    if [[ -z "${!variable_name:-}" ]]; then
        echo "Required variable ${variable_name} is not set in ${env_file}." >&2
        exit 1
    fi
done

if [[ ! "${RCON_PORT}" =~ ^[0-9]+$ ]] || ((RCON_PORT < 1 || RCON_PORT > 65535)); then
    echo "RCON_PORT must be an integer from 1 to 65535." >&2
    exit 1
fi

if [[ ! "${PORT:-3000}" =~ ^[0-9]+$ ]] || ((PORT < 1 || PORT > 65535)); then
    echo "PORT must be an integer from 1 to 65535." >&2
    exit 1
fi

cd "${project_dir}"
exec npm start
