#!/bin/bash
# Shell, or the given command, in the running container in /ws.
# exec skips the image entrypoint, so /ros_entrypoint.sh loads the ROS environment.
cd "$(dirname "$0")"
exec sudo docker compose exec ros /ros_entrypoint.sh "${@:-bash}"
