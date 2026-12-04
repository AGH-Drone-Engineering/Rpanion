FROM ros:jazzy-ros-base

# python3-opencv: Frame.bgr() of NV12 frames
RUN apt-get update \
 && apt-get install -y --no-install-recommends ros-jazzy-mavros python3-opencv \
 && /opt/ros/jazzy/lib/mavros/install_geographiclib_datasets.sh \
 && rm -rf /var/lib/apt/lists/*
