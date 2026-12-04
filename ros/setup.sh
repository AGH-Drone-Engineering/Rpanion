#!/bin/bash
# Installs Docker, builds rpanion-ros:jazzy and starts MAVROS.
set -e
cd "$(dirname "$0")"

[ -d /usr/share/rpanion-server/app/python/lib ] || { echo "Rpanion is not installed"; exit 1; }

# Containers use the host network. Without this config Docker adds iptables
# rules and the docker0 bridge next to Rpanion's network setup.
CONF='{ "iptables": false, "ip6tables": false, "bridge": "none" }'
if [ "$(cat /etc/docker/daemon.json 2>/dev/null)" != "$CONF" ]; then
    sudo mkdir -p /etc/docker
    echo "$CONF" | sudo tee /etc/docker/daemon.json >/dev/null
    ! command -v docker >/dev/null || sudo systemctl restart docker
fi
if ! command -v docker >/dev/null; then
    sudo apt-get update
    sudo apt-get install -y docker.io docker-compose docker-buildx
fi

# Rules and docker0 left by a Docker start without the config above
for t in filter nat; do
    sudo iptables -t $t -S | grep '^-A' | grep -E 'DOCKER|docker0' | sed 's/^-A/-D/' |
        while read -r rule; do sudo iptables -t $t $rule; done
    sudo iptables -t $t -S | sed -n 's/^-N \(DOCKER\S*\)/\1/p' |
        while read -r chain; do sudo iptables -t $t -X "$chain"; done
done
sudo ip link del docker0 2>/dev/null || true

mkdir -p ws
sudo docker compose up -d --build --remove-orphans
