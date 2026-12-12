"""ArduCopter or PX4 stand-in on an ephemeral localhost UDP port, written with pymavlink."""

import logging
import os
import shutil
import socket
import struct
import tempfile
import threading
import time
import unittest
from unittest import mock

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone import fc as fc_module
from rpanion_drone import mavlink_link
from rpanion_drone.fc import FlightController

ACCEPTED = mavlink.MAV_RESULT_ACCEPTED
DROP = "drop"  # no COMMAND_ACK
FOREIGN = "foreign"  # ACCEPTED addressed to 255/190
OTHER_COMMAND = "other"  # ACCEPTED for a different command


def in_progress(duration, accept=True):
    """IN_PROGRESS every 0.1 s for `duration` seconds, then ACCEPTED."""
    return ("progress", duration, accept)


class FakeAutopilot:
    def __init__(self, sysid=1, mav_type=mavlink.MAV_TYPE_QUADROTOR, autopilot=mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA,
                 mode=4, heartbeat_period=0.1, request_type="MISSION_REQUEST_INT"):
        self.sysid = sysid
        self.mav_type = mav_type
        self.autopilot = autopilot
        self.mode = mode
        self.armed = False
        self.system_status = mavlink.MAV_STATE_ACTIVE
        self.arm_delay_s = 0.0  # seconds between the ACK and the armed flag in heartbeats
        self.apply_arm = True
        self.request_type = request_type
        self.heartbeats = True
        self.skip_heartbeats = 0  # heartbeat ticks left out, with their telemetry
        self.late_s = 0.0  # delay of the next heartbeat after the skipped ones
        self.apply_modes = True
        self.stale_heartbeats = 0  # heartbeats with the old mode sent after a mode change ACK
        self.mode_after_ack = None  # (delay_s, mode) shown after an accepted mode command while apply_modes is False
        self.results = {}  # command -> list of replies, consumed in order; ACCEPTED when empty
        self.reject_text = None  # (text, delay_s): STATUSTEXT sent after a refusing COMMAND_ACK
        self.drop_mission_count = 0
        self.drop_items = set()  # seq of MISSION_ITEM_INT ignored once
        self.drop_final_ack = False  # the MISSION_ACK after the last item is not sent
        self.list_count = None  # MISSION_COUNT answer to MISSION_REQUEST_LIST; stored item count when None
        self.mission_result = mavlink.MAV_MISSION_ACCEPTED
        self.mission_count = 0
        self.mission_items = {}
        self.params = {}  # name -> (value, MAV_PARAM_TYPE)
        # integer parameters are sent as the float with the same bit pattern
        self.px4_bytewise = autopilot == mavlink.MAV_AUTOPILOT_PX4
        # PX4 answers a read of an unknown parameter with PARAM_ERROR DOES_NOT_EXIST
        self.param_errors = autopilot == mavlink.MAV_AUTOPILOT_PX4
        # values the facade requires; VTE_EN is left out, PX4 builds without it answer DOES_NOT_EXIST
        if autopilot == mavlink.MAV_AUTOPILOT_PX4:
            for name, value in (("COM_OBL_RC_ACT", 5), ("RTL_PLD_MD", 0), ("PLD_SRCH_TOUT", 0),
                                ("RTL_LAND_DELAY", 0), ("COM_DISARM_LAND", 2)):
                self.params[name] = (value, mavlink.MAV_PARAM_TYPE_INT32)
            self.params["NAV_ACC_RAD"] = (2.0, mavlink.MAV_PARAM_TYPE_REAL32)
        else:
            for name, value in (("PLND_ENABLED", 1), ("PLND_TYPE", 1), ("RTL_ALT_FINAL", 0)):
                self.params[name] = (value, mavlink.MAV_PARAM_TYPE_INT8)
        # (major, minor, patch) sent in answer to REQUEST_MESSAGE 148; None: no answer
        self.version = (1, 18, 0) if autopilot == mavlink.MAV_AUTOPILOT_PX4 else (4, 6, 3)
        self.home_delay = 0.0  # seconds between the ACK and HOME_POSITION
        self.home = None  # (x, y, z) sent in answer to REQUEST_MESSAGE 242
        self.setpoint_times = []  # monotonic receive time of each SET_POSITION_TARGET_LOCAL_NED
        self.last_setpoint = None  # (x, y, z) of the last SET_POSITION_TARGET_LOCAL_NED
        # seconds from an accepted takeoff (ArduPilot NAV_TAKEOFF, PX4 arm in OFFBOARD below the setpoint)
        # to `position` at the takeoff altitude
        self.takeoff_climb_s = 0.2
        self.position = None  # (north, east, down) sent with ATTITUDE (self.attitude) after each heartbeat
        self.attitude = (0.0, 0.0, 0.0)
        self.vz = None  # m/s down, sent as LOCAL_POSITION_NED after each heartbeat
        self.global_position = None  # (lat, lon) sent as GLOBAL_POSITION_INT after each heartbeat
        self.landed_state = None  # MAV_LANDED_STATE sent as EXTENDED_SYS_STATE after each heartbeat
        self.boot_ns = time.monotonic_ns()

        self.lock = threading.Lock()
        self.received = []
        # SET_MESSAGE_INTERVAL and REQUEST_MESSAGE AUTOPILOT_VERSION from the facade, kept out of `received`
        self.interval_requests = []
        self.version_requests = []
        self.raw = []
        self.peer = None
        self.mav = mavlink.MAVLink(None, sysid, 1)
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.settimeout(0.05)
        self.port = self.sock.getsockname()[1]
        self.url = "udpout:127.0.0.1:%d" % self.port
        self._heartbeat_period = heartbeat_period
        self._stop = threading.Event()
        self._timers = []
        self._threads = [threading.Thread(target=self._rx_loop, daemon=True),
                         threading.Thread(target=self._heartbeat_loop, daemon=True)]
        for t in self._threads:
            t.start()

    def close(self):
        self._stop.set()
        with self.lock:
            timers, self._timers = self._timers, []
        for timer in timers:
            timer.cancel()
        for t in self._threads:
            t.join(2.0)
        self.sock.close()

    # -- sending --

    def send(self, msg, sysid=None, compid=None):
        if self.peer is None:
            return
        mav = self.mav if sysid is None else mavlink.MAVLink(None, sysid, compid)
        try:
            self.sock.sendto(msg.pack(mav), self.peer)
        except OSError:
            pass  # closed by the test

    def after(self, delay, fn, *args):
        timer = threading.Timer(delay, fn, args)
        timer.daemon = True
        with self.lock:
            self._timers = [t for t in self._timers if t.is_alive()] + [timer]
        timer.start()

    def heartbeat(self, mode=None, **kw):
        base_mode = mavlink.MAV_MODE_FLAG_CUSTOM_MODE_ENABLED | (mavlink.MAV_MODE_FLAG_SAFETY_ARMED if self.armed else 0)
        self.send(self.mav.heartbeat_encode(self.mav_type, self.autopilot, base_mode,
                                            self.mode if mode is None else mode, self.system_status), **kw)

    def set_mode_now(self, mode):
        self.mode = mode
        self.heartbeat()

    def send_statustext(self, text, severity=3):
        self.send(self.mav.statustext_encode(severity, text.encode()))

    def boot_ms(self):
        return (time.monotonic_ns() - self.boot_ns) // 1_000_000

    def send_attitude(self, roll, pitch, yaw, boot_ms=None):
        self.send(self.mav.attitude_encode(self.boot_ms() if boot_ms is None else boot_ms, roll, pitch, yaw, 0, 0, 0))

    def send_position(self, north, east, down, boot_ms=None, vz=0.0):
        self.send(self.mav.local_position_ned_encode(self.boot_ms() if boot_ms is None else boot_ms,
                                                     north, east, down, 0, 0, vz))

    def send_altitude(self, relative_alt_m, vz=0.0):
        self.send(self.mav.global_position_int_encode(self.boot_ms(), 0, 0, 0, int(relative_alt_m * 1000), 0, 0,
                                                      int(round(vz * 100)), 0))

    def send_global(self, lat, lon, relative_alt_m=0.0):
        self.send(self.mav.global_position_int_encode(self.boot_ms(), int(round(lat * 1e7)), int(round(lon * 1e7)), 0,
                                                      int(relative_alt_m * 1000), 0, 0, 0, 0))

    def send_mission_current(self, seq, state):
        self.send(self.mav.mission_current_encode(seq, 0, state))

    def send_distance(self, current_cm, orientation=mavlink.MAV_SENSOR_ROTATION_PITCH_270, min_cm=20, max_cm=1200,
                      sensor_id=0):
        self.send(self.mav.distance_sensor_encode(self.boot_ms(), min_cm, max_cm, current_cm,
                                                  mavlink.MAV_DISTANCE_SENSOR_LASER, sensor_id, orientation, 0))

    def send_extended_sys_state(self, landed_state):
        self.send(self.mav.extended_sys_state_encode(0, landed_state))

    def send_home(self, x, y, z):
        self.send(self.mav.home_position_encode(0, 0, 0, x, y, z, [1, 0, 0, 0], 0, 0, 0))

    def _on_param_request_read(self, m):
        entry = self.params.get(m.param_id)
        if entry is None:
            if self.param_errors:
                self.send(self.mav.param_error_encode(m.get_srcSystem(), m.get_srcComponent(), m.param_id.encode(),
                                                      -1, mavlink.MAV_PARAM_ERROR_DOES_NOT_EXIST))
            return
        value, ptype = entry
        if self.px4_bytewise and ptype <= mavlink.MAV_PARAM_TYPE_INT32:
            value = struct.unpack("<f", struct.pack("<i", int(value)))[0]
        self.send(self.mav.param_value_encode(m.param_id.encode(), value, ptype, len(self.params), 0))

    def _heartbeat_loop(self):
        while not self._stop.wait(self._heartbeat_period):
            if self.skip_heartbeats:
                self.skip_heartbeats -= 1
                continue
            if self.late_s:
                self._stop.wait(self.late_s)
                self.late_s = 0.0
            if self.heartbeats:
                self.heartbeat()
                position = self.position
                vz = self.vz
                if position is not None or vz is not None:
                    self.send_position(*(position or (0.0, 0.0, 0.0)), vz=vz or 0.0)
                if position is not None:
                    self.send_attitude(*self.attitude)
                if self.global_position is not None:
                    self.send_global(*self.global_position)
                if self.landed_state is not None:
                    self.send_extended_sys_state(self.landed_state)

    # -- receiving --

    def _rx_loop(self):
        while not self._stop.is_set():
            try:
                data, addr = self.sock.recvfrom(65535)
            except socket.timeout:
                continue
            except OSError:
                return
            self.peer = addr
            msgs = self.mav.parse_buffer(data) or []
            with self.lock:
                self.raw.append(data)
                for m in msgs:
                    if m.get_type() == "COMMAND_LONG" and m.command == mavlink.MAV_CMD_SET_MESSAGE_INTERVAL:
                        self.interval_requests.append(m)
                    elif (m.get_type() == "COMMAND_LONG" and m.command == mavlink.MAV_CMD_REQUEST_MESSAGE
                          and m.param1 == 148):
                        self.version_requests.append(m)
                    else:
                        self.received.append(m)
            for m in msgs:
                handler = getattr(self, "_on_" + m.get_type().lower(), None)
                if handler is not None:
                    handler(m)

    def _on_set_position_target_local_ned(self, m):
        with self.lock:
            self.setpoint_times.append(time.monotonic())
            self.last_setpoint = (m.x, m.y, m.z)

    def _offboard_refused(self, m):
        """PX4 denies OFFBOARD without a setpoint in the last 0.5 s."""
        if (self.autopilot != mavlink.MAV_AUTOPILOT_PX4 or m.command != mavlink.MAV_CMD_DO_SET_MODE
                or int(m.param2) != 6):
            return False
        with self.lock:
            last = self.setpoint_times[-1] if self.setpoint_times else None
        return last is None or time.monotonic() - last > 0.5

    def messages(self, mtype):
        with self.lock:
            return [m for m in self.received if m.get_type() == mtype]

    def wait_for(self, predicate, timeout=3.0):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            if predicate():
                return True
            time.sleep(0.01)
        return predicate()

    def _ack(self, m, result, target=None):
        ts, tc = target or (m.get_srcSystem(), m.get_srcComponent())
        self.send(self.mav.command_ack_encode(m.command, result, 0, 0, ts, tc))

    def _on_command_long(self, m):
        if m.command == mavlink.MAV_CMD_REQUEST_MESSAGE and m.param1 == 242 and self.home is not None:
            self._ack(m, ACCEPTED)
            self.after(self.home_delay, self.send_home, *self.home)
            return
        if m.command == mavlink.MAV_CMD_REQUEST_MESSAGE and m.param1 == 148 and self.version is not None:
            self._ack(m, ACCEPTED)
            major, minor, patch = self.version
            self.send(self.mav.autopilot_version_encode(0, major << 24 | minor << 16 | patch << 8 | 255, 0, 0, 0,
                                                        [0] * 8, [0] * 8, [0] * 8, 0, 0, 0))
            return
        replies = self.results.get(m.command)
        reply = replies.pop(0) if replies else ACCEPTED
        if reply == DROP:
            return
        if reply == FOREIGN:
            self._ack(m, ACCEPTED, (255, 190))
        elif reply == OTHER_COMMAND:
            self.send(self.mav.command_ack_encode(m.command + 1, ACCEPTED, 0, 0, 1, 192))
        elif isinstance(reply, tuple):
            threading.Thread(target=self._progress, args=(m,) + reply[1:], daemon=True).start()
        elif reply == ACCEPTED:
            if self._offboard_refused(m):
                self._ack(m, mavlink.MAV_RESULT_DENIED)
            else:
                self._accept(m)
        else:
            self._ack(m, reply)
            if self.reject_text is not None:
                text, delay = self.reject_text
                self.after(delay, self.send_statustext, text)

    def _progress(self, m, duration, accept):
        end = time.monotonic() + duration
        self._ack(m, mavlink.MAV_RESULT_IN_PROGRESS)
        while time.monotonic() < end and not self._stop.wait(0.1):
            self._ack(m, mavlink.MAV_RESULT_IN_PROGRESS)
        if accept:
            self._accept(m)

    def _accept(self, m):
        self._ack(m, ACCEPTED)
        px4 = self.autopilot == mavlink.MAV_AUTOPILOT_PX4
        if m.command == mavlink.MAV_CMD_COMPONENT_ARM_DISARM:
            if self.apply_arm:
                self.after(self.arm_delay_s, setattr, self, "armed", m.param1 == 1)
            with self.lock:
                setpoint = self.last_setpoint
            position = self.position
            if (px4 and m.param1 == 1 and self.mode == 6 << 16 and setpoint is not None and position is not None
                    and setpoint[2] < position[2]):
                self.after(self.takeoff_climb_s, self._climb_to_setpoint)
        elif m.command == mavlink.MAV_CMD_NAV_TAKEOFF and not px4:
            n, e, d = self.position or (0.0, 0.0, 0.0)
            self.after(self.takeoff_climb_s, setattr, self, "position", (n, e, d - m.param7))
        elif m.command in (mavlink.MAV_CMD_DO_SET_MODE, mavlink.MAV_CMD_MISSION_START) and not self.apply_modes:
            if self.mode_after_ack is not None:
                self.after(self.mode_after_ack[0], self.set_mode_now, self.mode_after_ack[1])
        elif m.command in (mavlink.MAV_CMD_DO_SET_MODE, mavlink.MAV_CMD_MISSION_START):
            if m.command == mavlink.MAV_CMD_MISSION_START:
                new = 4 << 16 | 4 << 24 if px4 else 3
            else:
                new = int(m.param2) << 16 | int(m.param3) << 24 if px4 else int(m.param2)
            for _ in range(self.stale_heartbeats):
                self.heartbeat()
            self.mode = new

    def _climb_to_setpoint(self):
        with self.lock:
            self.position = self.last_setpoint

    def _request(self, seq):
        encode = (self.mav.mission_request_encode if self.request_type == "MISSION_REQUEST"
                  else self.mav.mission_request_int_encode)
        self.send(encode(1, 192, seq, 0))

    def _on_mission_count(self, m):
        if self.drop_mission_count:
            self.drop_mission_count -= 1
            return
        if self.mission_result != mavlink.MAV_MISSION_ACCEPTED:
            self.send(self.mav.mission_ack_encode(1, 192, self.mission_result, 0))
            return
        self.mission_count = m.count
        self.mission_items = {}
        self._request(0)

    def _on_mission_item_int(self, m):
        if m.seq in self.drop_items:
            self.drop_items.discard(m.seq)
            return
        self.mission_items[m.seq] = m
        if m.seq + 1 < self.mission_count:
            self._request(m.seq + 1)
        elif not self.drop_final_ack:
            self.send(self.mav.mission_ack_encode(1, 192, mavlink.MAV_MISSION_ACCEPTED, 0))

    def _on_mission_request_list(self, m):
        count = len(self.mission_items) if self.list_count is None else self.list_count
        self.send(self.mav.mission_count_encode(m.get_srcSystem(), m.get_srcComponent(), count, m.mission_type))


class FcCase(unittest.TestCase):
    """FlightController against a FakeAutopilot, with short protocol timeouts and a private lock file."""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="rpd-fc-")
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.lock_path = os.path.join(self.dir, "fc.lock")
        quiet = logging.NullHandler()
        logging.getLogger("rpanion_drone").addHandler(quiet)
        self.addCleanup(logging.getLogger("rpanion_drone").removeHandler, quiet)
        for name, value in (("ACK_TIMEOUT", 0.2), ("MISSION_TIMEOUT", 0.2), ("FIRST_HEARTBEAT_WAIT", 0.5),
                            ("STATUSTEXT_WAIT", 0.2)):
            patcher = mock.patch.object(mavlink_link, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        patcher = mock.patch.object(fc_module, "POSE_WAIT_S", 0.3)
        patcher.start()
        self.addCleanup(patcher.stop)

    def start(self, wait=True, fc_kwargs=None, **kw):
        self.ap = FakeAutopilot(**kw)
        self.addCleanup(self.ap.close)
        if not wait:
            self.ap.heartbeats = False
        self.fc = FlightController(self.ap.url, self.lock_path, **(fc_kwargs or {}))
        self.addCleanup(self.fc.close)
        if wait:
            self.assertTrue(self.ap.wait_for(lambda: self.fc.state.connected), "no autopilot heartbeat")
        return self.fc

    def give_pose(self):
        self.ap.send_position(0.0, 0.0, 0.0)
        self.ap.send_attitude(0.0, 0.0, 0.0)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.pose is not None), "no pose")

    def commands(self):
        return [(m.command, m.confirmation) for m in self.ap.messages("COMMAND_LONG")]
