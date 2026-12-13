# ROS 2

ROS 2 Jazzy with MAVROS in Docker, connected to the flight controller through Rpanion, and an example of reading camera frames from Rpanion's shared memory. Files: [`ros/`](../ros/).

## Setup

1. In Rpanion:
   - Flight Controller page: add UDP output `127.0.0.1:14543`.
   - Camera page: enable Onboard Vision Output.
2. Run:
   ```sh
   cd ros
   ./setup.sh
   ```
   Installs Docker, builds the image and starts the container with MAVROS. The first run downloads about 1.6 GB. The container starts again after every reboot.

## Check

Commands run in `ros/`. FC connection, shows `connected: true` and the flight mode:

```sh
./shell.sh ros2 topic echo --once /mavros/state mavros_msgs/msg/State
```

ArduPilot sends only HEARTBEAT until a stream request. Request all streams at 10 Hz, valid until the FC restarts, then watch the IMU data arrive at about 10 Hz:

```sh
./shell.sh ros2 service call /mavros/set_stream_rate mavros_msgs/srv/StreamRate "{stream_id: 0, message_rate: 10, on_off: true}"
./shell.sh ros2 topic hz /mavros/imu/data
```

Camera, prints the frames read from shared memory and saves the first one as `ros/ws/frame.png`:

```sh
./shell.sh python3 camera.py
```

`camera.py` reads frames with `rpanion_vision`, the vision buffer reader shipped with Rpanion and mounted into the container from `python/lib` of this checkout.
