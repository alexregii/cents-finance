#!/bin/sh
# The NAS editor must render the same stack as the released Compose file.
set -eu
cd "$(dirname "$0")/.."
sh -n deploy/install.sh
unset CENTS_IMAGE CENTS_PORT APP_SETUP_ENABLED APP_INTERNAL_WORKERS
image=$(docker compose --env-file /dev/null -f compose.yml config --images)
demo=$(docker compose --env-file /dev/null -f docker-compose.demo.yml config --images)
[ "$image" = "$demo" ] || { echo "Demo and app images differ" >&2; exit 1; }
printf '%s\n' "$image" | grep -Eq '^ghcr\.io/alexregii/cents-finance:v[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?@sha256:[a-f0-9]{64}$' || {
    echo 'Pin the Cents image by version and index digest' >&2
    exit 1
}
version=${image%@*}
version=${version##*:}
grep -Fq "https://github.com/alexregii/cents-finance/releases/download/$version/compose.yml" deploy/install.sh || {
    echo 'Use the same release for the installer and the Compose file' >&2
    exit 1
}
checksum=$(sha256sum compose.yml | cut -d' ' -f1)
grep -Fq "$checksum  compose.yml" deploy/install.sh || {
    echo 'Update the release checksum in deploy/install.sh' >&2
    exit 1
}
for file in compose.yml deploy/install.sh; do
    asset=${file##*/}
    url="https://github.com/alexregii/cents-finance/releases/download/$version/$asset"
    digest=$(sha256sum "$file" | cut -d' ' -f1)
    awk -v url="$url" -v digest="'$digest'" '
        $1 == url && NF == 1 { line = NR; count++ }
        NR == line + 2 && $1 == digest && /sha256sum -c -/ { paired = 1 }
        END { exit !(count == 1 && paired) }
    ' AGENTS.md || {
        echo "Refresh the $asset URL and SHA-256 in AGENTS.md for $version" >&2
        exit 1
    }
done
for readme in README.md README.es.md; do
    grep -Fq 'https://raw.githubusercontent.com/alexregii/cents-finance/main/AGENTS.md' "$readme" || {
        echo "Missing the agent installation link in $readme" >&2
        exit 1
    }
done
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
for file in compose.yml deploy/compose.yaml; do
    docker compose --env-file /dev/null -p cents-check -f "$file" config --format json > "$tmp/config"
    jq -S 'del(."x-casaos")' "$tmp/config" > "$tmp/${file##*/}.json"
done
diff -u "$tmp/compose.yml.json" "$tmp/compose.yaml.json"
