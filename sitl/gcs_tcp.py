#!/usr/bin/env python3
"""TCP 5793 <-> PX4 SITL GCS link (PX4 local udp 18673, this end udp 14653)."""
import select
import socket
import time

from pymavlink.dialects.v20 import common as mavlink

TCP_PORT = 5793
PX4 = ("127.0.0.1", 18673)

mav = mavlink.MAVLink(None, srcSystem=255, srcComponent=190)
# PX4 keeps the first UDP partner until it goes silent; without a TCP client the relay sends its own heartbeat
HEARTBEAT = mav.heartbeat_encode(mavlink.MAV_TYPE_GCS, mavlink.MAV_AUTOPILOT_INVALID, 0, 0, 0).pack(mav)

udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
udp.bind(("127.0.0.1", 14653))
srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("0.0.0.0", TCP_PORT))
srv.listen(4)
clients = []
last_hb = 0.0

while True:
    if not clients and time.monotonic() - last_hb >= 1.0:
        udp.sendto(HEARTBEAT, PX4)
        last_hb = time.monotonic()
    r, _, _ = select.select([udp, srv] + clients, [], [], 0.5)
    for s in r:
        if s is srv:
            c, _ = srv.accept()
            c.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            clients.append(c)
        elif s is udp:
            data, _ = udp.recvfrom(65535)
            for c in clients[:]:
                try:
                    c.sendall(data)
                except OSError:
                    clients.remove(c)
                    c.close()
        else:
            try:
                data = s.recv(65535)
            except OSError:
                data = b""
            if data:
                udp.sendto(data, PX4)
            else:
                clients.remove(s)
                s.close()
