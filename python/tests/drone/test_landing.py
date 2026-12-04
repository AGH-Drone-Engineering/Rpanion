"""land(), rtl(), precision landing state and LANDING_TARGET on ArduPilot and PX4."""

import math
import threading
import time
import unittest
from unittest import mock

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone import FcError, FcReason, FlightMode, Land, PilotOverride, Takeoff, Waypoint
from rpanion_drone import fc as fc_module

from .fake_autopilot import DROP, FcCase, in_progress

ARDU = mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA
PX4 = mavlink.MAV_AUTOPILOT_PX4
AUTOPILOTS = (ARDU, PX4)
LOITER_MODE = {ARDU: 5, PX4: 4 << 16 | 3 << 24}
AUTO_MODE = {ARDU: 3, PX4: 4 << 16 | 4 << 24}
# param2, param3 of MAV_CMD_DO_SET_MODE
RTL_PARAMS = {ARDU: (6, 0), PX4: (4, 5)}
LAND_PARAMS = {ARDU: (9, 0), PX4: (4, 6)}
PRECLAND_PARAMS = {ARDU: (9, 0), PX4: (4, 9)}


class LandingCase(FcCase):
    def each(self):
        for autopilot in AUTOPILOTS:
            with self.subTest(autopilot=autopilot):
                yield autopilot
                self.fc.close()
                self.ap.close()

    def begin(self, autopilot=ARDU, configured=True, armed=False, **kw):
        self.start(autopilot=autopilot, mode=LOITER_MODE[autopilot], **kw)
        if configured:
            self.ap.configure_precision()
        if armed:
            self.ap.armed = True
            self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed))

    def mode_commands(self):
        return [(int(c.param2), int(c.param3)) for c in self.ap.messages("COMMAND_LONG")
                if c.command == mavlink.MAV_CMD_DO_SET_MODE]

    def error(self, call):
        with self.assertRaises(FcError) as cm:
            call()
        return cm.exception

    def sent(self, n=1):
        self.assertTrue(self.ap.wait_for(lambda: len(self.ap.messages("LANDING_TARGET")) >= n))
        return self.ap.messages("LANDING_TARGET")

    def stream_pose(self, north, east, down, roll=0.0, pitch=0.0, yaw=0.0):
        self.ap.attitude = (roll, pitch, yaw)
        self.ap.position = (north, east, down)

        def arrived():
            p = self.fc.pose
            return p is not None and (p.north, p.east, p.down) == (north, east, down) and abs(p.yaw - yaw) < 1e-5
        self.assertTrue(self.ap.wait_for(arrived), "no pose")

    def rangefinder(self, duration, cm=300, orientation=mavlink.MAV_SENSOR_ROTATION_PITCH_270):
        end = time.monotonic() + duration
        while time.monotonic() < end:
            self.ap.send_distance(cm, orientation)
            time.sleep(0.1)
        self.ap.send_distance(cm, orientation)
        time.sleep(0.05)


class LandTest(LandingCase):
    def test_land_plain_modes(self):
        for autopilot in self.each():
            self.begin(autopilot)
            self.fc.land()
            self.assertEqual(self.mode_commands(), [LAND_PARAMS[autopilot]])
            self.assertEqual(self.fc.state.mode, FlightMode.LAND)
            self.assertFalse(self.fc._precision_active())

    def test_land_precision_modes(self):
        for autopilot in self.each():
            self.begin(autopilot)
            self.fc.land(precision=True)
            self.assertEqual(self.mode_commands(), [PRECLAND_PARAMS[autopilot]])
            self.assertEqual(self.fc.state.mode, FlightMode.LAND)
            self.assertTrue(self.fc._precision_active())

    def test_land_precision_not_configured_ardupilot(self):
        for name, value in (("PLND_ENABLED", 0), ("PLND_TYPE", 2)):
            with self.subTest(name=name):
                self.begin(ARDU)
                self.ap.params[name] = (value, mavlink.MAV_PARAM_TYPE_INT8)
                err = self.error(lambda: self.fc.land(precision=True))
                self.assertEqual(err.reason, FcReason.NOT_CONFIGURED)
                self.assertEqual(err.detail, "{0}={1}".format(name, value))
                self.assertEqual(self.mode_commands(), [])
                self.fc.close()
                self.ap.close()

    def test_land_precision_on_px4_without_vte_en(self):
        # LOCAL_NED target positions need no landing target estimator; VTE_EN is absent on board builds
        self.begin(PX4, configured=False)
        started = time.monotonic()
        self.fc.land(precision=True)
        self.assertLess(time.monotonic() - started, 0.5)
        self.fc.land(precision=True)
        self.assertEqual(self.mode_commands(), [PRECLAND_PARAMS[PX4]] * 2)
        self.assertEqual([m.param_id for m in self.ap.messages("PARAM_REQUEST_READ")], ["VTE_EN"])

    def test_px4_vte_en(self):
        # vision_target_estimator publishes its own landing_target_pose
        for value in (0, 1):
            with self.subTest(VTE_EN=value):
                self.begin(PX4, configured=False)
                self.ap.params["VTE_EN"] = (value, mavlink.MAV_PARAM_TYPE_INT32)
                self.ap.armed = True
                self.ap.home = (0.0, 0.0, 0.0)
                self.stream_pose(10.0, 0.0, -10.0)
                self.ap.global_position = (47.0, 19.0)
                self.assertTrue(self.ap.wait_for(lambda: self.fc.gps is not None and self.fc.state.armed))
                calls = (lambda: self.fc.land(precision=True), lambda: self.fc.rtl(precision=True),
                         lambda: self.fc.upload_mission([Waypoint(47.0, 19.0, 5.0), Land(precision=True)]))
                if value:
                    for call in calls:
                        err = self.error(call)
                        self.assertEqual((err.reason, err.detail),
                                         (FcReason.NOT_CONFIGURED, "VTE_EN=1, needs VTE_EN=0"))
                    self.assertEqual(self.mode_commands(), [])
                    self.assertEqual(self.ap.messages("MISSION_COUNT"), [])
                else:
                    self.fc.land(precision=True)
                    self.assertEqual(self.mode_commands(), [PRECLAND_PARAMS[PX4]])
                self.assertEqual([m.param_id for m in self.ap.messages("PARAM_REQUEST_READ")].count("VTE_EN"), 1)
                self.fc.close()
                self.ap.close()

    def test_px4_vte_en_unanswered(self):
        self.begin(PX4, configured=False)
        self.ap.param_errors = False
        self.assertEqual(self.error(lambda: self.fc.land(precision=True)).reason, FcReason.TIMEOUT)
        self.assertEqual(self.mode_commands(), [])

    def test_set_mode_land_is_a_plain_land(self):
        for autopilot in self.each():
            self.begin(autopilot)
            self.fc.land(precision=True)
            self.fc.set_mode(FlightMode.LAND)
            self.assertEqual(self.mode_commands(), [PRECLAND_PARAMS[autopilot], LAND_PARAMS[autopilot]])
            self.assertFalse(self.fc._precision_active())

    def test_precision_loiter_removed(self):
        self.begin()
        self.assertFalse(hasattr(self.fc, "precision_loiter"))


class RtlTest(LandingCase):
    def begin(self, autopilot=ARDU, configured=True, **kw):
        super().begin(autopilot, configured, armed=True, **kw)

    def test_rtl_plain_modes(self):
        for autopilot in self.each():
            self.begin(autopilot, configured=False)
            self.fc.rtl()
            self.assertEqual(self.mode_commands(), [RTL_PARAMS[autopilot]])
            self.assertEqual(self.fc.state.mode, FlightMode.RTL)

    def test_px4_rtl_needs_rtl_pld_md_zero(self):
        self.begin(PX4)
        self.ap.params["RTL_PLD_MD"] = (2, mavlink.MAV_PARAM_TYPE_INT32)
        self.ap.home = (0.0, 0.0, 0.0)
        self.stream_pose(10.0, 0.0, -10.0)
        for call in (self.fc.rtl, lambda: self.fc.rtl(precision=True), lambda: self.fc.set_mode(FlightMode.RTL)):
            err = self.error(call)
            self.assertEqual(err.reason, FcReason.NOT_CONFIGURED)
            self.assertEqual(err.detail, "RTL_PLD_MD=2")
        self.assertEqual(self.mode_commands(), [])

    def test_rtl_precision_not_configured(self):
        self.begin(ARDU, configured=False)
        self.ap.params["PLND_ENABLED"] = (0, mavlink.MAV_PARAM_TYPE_INT8)
        self.ap.home = (0.0, 0.0, 0.0)
        self.stream_pose(10.0, 0.0, -10.0)
        err = self.error(lambda: self.fc.rtl(precision=True))
        self.assertEqual((err.reason, err.detail), (FcReason.NOT_CONFIGURED, "PLND_ENABLED=0"))
        self.assertEqual(self.mode_commands(), [])

    def test_rtl_precision_needs_pose(self):
        self.begin(ARDU)
        self.ap.home = (0.0, 0.0, 0.0)
        self.assertEqual(self.error(lambda: self.fc.rtl(precision=True)).reason, FcReason.NO_TELEMETRY)
        self.assertEqual(self.mode_commands(), [])

    def far_from_home(self, autopilot):
        self.begin(autopilot)
        self.ap.armed = True
        self.ap.home = (0.0, 0.0, 0.0)
        self.stream_pose(10.0, 0.0, -10.0)

    def after(self, delay, fn, *args):
        timer = threading.Timer(delay, fn, args)
        timer.start()
        self.addCleanup(timer.cancel)
        return time.monotonic()

    def test_rtl_precision_blocks_until_over_home(self):
        for autopilot in self.each():
            self.far_from_home(autopilot)
            started = self.after(0.5, setattr, self.ap, "position", (1.5, 0.5, -10.0))
            self.fc.rtl(precision=True)
            elapsed = time.monotonic() - started
            self.assertGreaterEqual(elapsed, 0.5)
            # woken by LOCAL_POSITION_NED; without a notify the wait lasts until the connection check
            self.assertLess(elapsed, 0.5 + 0.6)
            self.assertEqual(self.mode_commands(), [RTL_PARAMS[autopilot], PRECLAND_PARAMS[autopilot]])
            self.assertEqual(self.fc.state.mode, FlightMode.LAND)
            self.assertTrue(self.fc._precision_active())

    def test_rtl_precision_landing_target_only_after_the_switch(self):
        self.far_from_home(ARDU)
        self.ap.send_altitude(10.0)
        errors = []
        self.after(0.2, lambda: errors.append(self.error(lambda: self.fc.landing_target(0.0, 0.0)).reason))
        self.after(0.5, setattr, self.ap, "position", (0.0, 0.0, -10.0))
        self.fc.rtl(precision=True)
        self.assertEqual(errors, [FcReason.WRONG_MODE])
        self.assertEqual(self.fc.landing_target(0.0, 0.0, height=10.0), "given")

    def test_rtl_precision_pilot_override(self):
        for autopilot in self.each():
            self.far_from_home(autopilot)
            started = self.after(0.3, setattr, self.ap, "mode", LOITER_MODE[autopilot])
            with self.assertRaises(PilotOverride):
                self.fc.rtl(precision=True)
            self.assertLess(time.monotonic() - started, 0.3 + 0.6)
            self.assertEqual(self.mode_commands(), [RTL_PARAMS[autopilot]])
            self.assertFalse(self.fc._precision_active())

    def test_rtl_precision_link_lost(self):
        self.far_from_home(ARDU)
        started = self.after(0.3, setattr, self.ap, "heartbeats", False)
        err = self.error(lambda: self.fc.rtl(precision=True))
        self.assertEqual(err.reason, FcReason.NOT_CONNECTED)
        self.assertLessEqual(time.monotonic() - started, 0.3 + fc_module.CONNECTION_TIMEOUT_S + 1.0)
        self.assertEqual(self.mode_commands(), [RTL_PARAMS[ARDU]])

    def test_rtl_precision_survives_one_lost_1hz_heartbeat(self):
        for autopilot in self.each():
            self.begin(autopilot, heartbeat_period=1.0)
            self.ap.home = (0.0, 0.0, 0.0)
            self.stream_pose(10.0, 0.0, -10.0)

            def flight():
                if self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.RTL, 10.0):
                    self.ap.late_s = 0.5
                    self.ap.skip_heartbeats = 1
                    time.sleep(3.0)
                    self.ap.position = (0.5, 0.0, -10.0)
            thread = threading.Thread(target=flight, daemon=True)
            thread.start()
            self.addCleanup(thread.join)
            self.fc.rtl(precision=True)
            self.assertEqual(self.mode_commands(), [RTL_PARAMS[autopilot], PRECLAND_PARAMS[autopilot]])
            self.assertTrue(self.fc._precision_active())

    def test_rtl_precision_timeout(self):
        self.far_from_home(ARDU)
        # limit = base + per metre x 10 m
        with mock.patch.object(fc_module, "RTL_TIME_BASE_S", 0.3), \
                mock.patch.object(fc_module, "RTL_TIME_PER_M_S", 0.05):
            started = time.monotonic()
            err = self.error(lambda: self.fc.rtl(precision=True))
        elapsed = time.monotonic() - started
        self.assertEqual(err.reason, FcReason.TIMEOUT)
        self.assertGreaterEqual(elapsed, 0.8)
        self.assertLess(elapsed, 0.8 + 0.6)
        self.assertEqual(self.mode_commands(), [RTL_PARAMS[ARDU]])

    def test_rtl_limits(self):
        self.assertEqual((fc_module.RTL_HOME_RADIUS_M, fc_module.RTL_TIME_BASE_S, fc_module.RTL_TIME_PER_M_S),
                         (2.0, 30.0, 2.0))


class PrecisionStateTest(LandingCase):
    def test_landing_target_outside_precision(self):
        for autopilot in self.each():
            self.begin(autopilot)
            self.assertEqual(self.error(lambda: self.fc.landing_target(0.0, 0.0, height=5.0)).reason,
                             FcReason.WRONG_MODE)
            self.fc.land()
            self.assertEqual(self.error(lambda: self.fc.landing_target(0.0, 0.0, height=5.0)).reason,
                             FcReason.WRONG_MODE)
            self.assertEqual(self.ap.messages("LANDING_TARGET"), [])

    def test_landing_target_after_landing(self):
        self.begin(ARDU)
        self.ap.attitude = (0.0, 0.0, 0.0)
        self.ap.position = (0.0, 0.0, -5.0)
        self.fc.arm()
        self.fc.land(precision=True)
        self.assertEqual(self.fc.landing_target(0.0, 0.0, height=5.0), "given")
        self.ap.send_extended_sys_state(mavlink.MAV_LANDED_STATE_ON_GROUND)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.landed is True))
        self.ap.armed = False
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed is False))
        self.assertEqual(self.error(lambda: self.fc.landing_target(0.0, 0.0, height=5.0)).reason, FcReason.WRONG_MODE)

    def test_landed_ends_precision(self):
        self.begin(ARDU)
        self.fc.land(precision=True)
        self.ap.send_extended_sys_state(mavlink.MAV_LANDED_STATE_ON_GROUND)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.landed is True))
        self.ap.send_extended_sys_state(mavlink.MAV_LANDED_STATE_IN_AIR)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.landed is False))
        self.assertFalse(self.fc._precision_active())

    def test_disarm_ends_precision(self):
        self.begin(ARDU)
        self.fc.arm()
        self.fc.land(precision=True)
        self.ap.armed = False
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed is False))
        self.assertFalse(self.fc._precision_active())

    def test_pilot_override_ends_precision(self):
        self.begin(ARDU)
        self.ap.armed = True
        self.fc.land(precision=True)
        self.ap.mode = LOITER_MODE[ARDU]
        self.assertTrue(self.ap.wait_for(lambda: self.fc.pilot_override))
        self.ap.mode = PRECLAND_PARAMS[ARDU][0]
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.LAND))
        self.assertFalse(self.fc._precision_active())

    def test_next_mode_command_ends_precision(self):
        for call in (lambda: self.fc.set_mode(FlightMode.LOITER), lambda: self.fc.land(), lambda: self.fc.rtl()):
            with self.subTest(call=call):
                self.begin(ARDU, armed=True)
                self.fc.land(precision=True)
                call()
                self.assertFalse(self.fc._precision_active())
                self.fc.close()
                self.ap.close()

    def test_failed_mode_command_ends_precision(self):
        self.begin(ARDU)
        self.fc.land(precision=True)
        self.ap.params["PLND_ENABLED"] = (0, mavlink.MAV_PARAM_TYPE_INT8)
        self.fc._params.clear()
        with self.assertRaises(FcError):
            self.fc.land(precision=True)
        self.assertFalse(self.fc._precision_active())

    def test_landing_target_in_precision_mission_item(self):
        for autopilot in self.each():
            self.begin(autopilot)
            self.ap.attitude = (0.0, 0.0, 0.0)
            self.ap.position = (0.0, 0.0, -5.0)
            self.ap.global_position = (47.0, 19.0)
            self.ap.armed = True
            self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed and self.fc.gps is not None))
            self.fc.upload_mission([Takeoff(5.0), Land(), Land(precision=True)])
            first = 1 if autopilot == ARDU else 0
            self.ap.mode = AUTO_MODE[autopilot]
            self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.AUTO))
            self.ap.send(self.ap.mav.mission_current_encode(first + 1, 3, 0))
            self.assertTrue(self.ap.wait_for(lambda: self.fc.mission_progress == 1))
            self.assertEqual(self.error(lambda: self.fc.landing_target(0.0, 0.0, height=5.0)).reason,
                             FcReason.WRONG_MODE)
            self.ap.send(self.ap.mav.mission_current_encode(first + 2, 3, 0))
            self.assertTrue(self.ap.wait_for(lambda: self.fc.mission_progress == 2))
            self.assertEqual(self.fc.landing_target(0.0, 0.0, height=5.0), "given")
            self.assertEqual(len(self.sent()), 1)
            self.ap.mode = LOITER_MODE[autopilot]
            self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.LOITER))
            self.assertEqual(self.error(lambda: self.fc.landing_target(0.0, 0.0, height=5.0)).reason,
                             FcReason.WRONG_MODE)


class MissionPrecisionSwitchTest(LandingCase):
    """PX4: AUTO.PRECLAND from the facade near a Land(precision=True) item; ArduPilot: no switch."""

    LAND_AT = (47.001, 19.0)  # 111 m north of the start

    def mission(self, autopilot=PX4, precision=True):
        self.begin(autopilot)
        self.ap.attitude = (0.0, 0.0, 0.0)
        self.ap.position = (0.0, 0.0, -10.0)
        self.ap.global_position = (47.0, 19.0)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.pose is not None and self.fc.gps is not None))
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.fc.arm()
        self.fc.upload_mission([Takeoff(10.0), Waypoint(47.0005, 19.0, 10.0), Land(*self.LAND_AT, precision=precision)])
        self.fc.start_mission()
        land_seq = 2 if autopilot == PX4 else 3
        self.ap.send_mission_current(land_seq, 3)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.mission_progress == 2))
        self.commands_before = len(self.mode_commands())

    def north_of_land(self, metres):
        self.ap.global_position = (self.LAND_AT[0] - metres / 111195.0, self.LAND_AT[1])
        time.sleep(0.4)

    def switched(self):
        return self.mode_commands()[self.commands_before:]

    def test_switch_within_the_radius(self):
        self.mission()
        self.north_of_land(fc_module.MISSION_PRECLAND_RADIUS_M + 1.0)
        self.assertEqual(self.switched(), [])
        self.assertEqual(self.fc.state.mode, FlightMode.AUTO)
        self.north_of_land(fc_module.MISSION_PRECLAND_RADIUS_M - 0.5)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.LAND))
        self.assertEqual(self.switched(), [PRECLAND_PARAMS[PX4]])
        self.assertFalse(self.fc.pilot_override)
        self.assertTrue(self.fc._precision_active())
        self.assertEqual(self.fc.landing_target(0.0, 0.0, height=10.0), "given")

    def test_progress_through_the_switch(self):
        # ArduCopter stays in AUTO at the Land item until touchdown
        self.mission()
        self.north_of_land(fc_module.MISSION_PRECLAND_RADIUS_M - 0.5)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.LAND))
        self.assertEqual(self.fc.mission_progress, 2)
        self.ap.landed_state = mavlink.MAV_LANDED_STATE_ON_GROUND
        self.assertTrue(self.ap.wait_for(lambda: self.fc.mission_progress is None))

    def test_no_progress_in_a_landing_of_the_script(self):
        self.mission()
        self.fc.land(precision=True)
        self.assertEqual(self.fc.state.mode, FlightMode.LAND)
        self.assertIsNone(self.fc.mission_progress)

    def test_refused_switch_is_not_repeated(self):
        self.mission()
        self.ap.results[mavlink.MAV_CMD_DO_SET_MODE] = [mavlink.MAV_RESULT_DENIED]
        self.north_of_land(0.0)
        self.north_of_land(0.1)
        self.assertEqual(self.switched(), [PRECLAND_PARAMS[PX4]])
        self.assertEqual(self.fc.state.mode, FlightMode.AUTO)
        self.assertFalse(self.fc._precision_active() and self.fc.state.mode != FlightMode.AUTO)

    def test_plain_land_item(self):
        self.mission(precision=False)
        self.north_of_land(0.0)
        self.assertEqual(self.switched(), [])
        self.assertEqual(self.fc.state.mode, FlightMode.AUTO)

    def test_no_switch_on_ardupilot(self):
        self.mission(ARDU)
        self.north_of_land(0.0)
        self.assertEqual(self.switched(), [])
        self.assertEqual(self.fc.state.mode, FlightMode.AUTO)

    def test_no_switch_after_pilot_override(self):
        self.mission()
        self.ap.mode = LOITER_MODE[PX4]
        self.assertTrue(self.ap.wait_for(lambda: self.fc.pilot_override))
        self.ap.mode = AUTO_MODE[PX4]
        self.north_of_land(0.0)
        self.assertEqual(self.switched(), [])

    def test_no_switch_outside_the_land_item(self):
        self.mission()
        self.ap.send_mission_current(1, 3)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.mission_progress == 1))
        self.north_of_land(0.0)
        self.assertEqual(self.switched(), [])

    def test_pilot_mode_during_the_switch_stops_the_resends(self):
        self.mission()
        self.ap.results[mavlink.MAV_CMD_DO_SET_MODE] = [DROP] * 4
        self.ap.global_position = self.LAND_AT
        self.assertTrue(self.ap.wait_for(lambda: len(self.switched()) == 1))
        self.ap.mode = 3 << 16  # POSCTL
        time.sleep(2.5)
        self.assertEqual(self.switched(), [PRECLAND_PARAMS[PX4]])
        self.assertTrue(self.fc.pilot_override)
        self.assertEqual(self.fc.state.mode, FlightMode.POSITION)

    def test_switch_needs_an_active_mission(self):
        # PX4 reports the old seq with MISSION_STATE_NO_MISSION after an upload
        self.mission()
        self.ap.send_mission_current(2, 1)
        self.assertTrue(self.ap.wait_for(lambda: self.fc._mission_state == 1))
        self.north_of_land(0.0)
        self.assertEqual(self.switched(), [])
        self.ap.send_mission_current(2, 3)
        self.north_of_land(0.1)
        self.assertTrue(self.ap.wait_for(lambda: self.switched() == [PRECLAND_PARAMS[PX4]]))

    def test_script_mode_command_wins(self):
        # a set_mode() during the switch runs after it and keeps its mode
        self.mission()
        self.ap.results[mavlink.MAV_CMD_DO_SET_MODE] = [in_progress(0.5)]
        self.ap.global_position = self.LAND_AT
        self.assertTrue(self.ap.wait_for(lambda: len(self.switched()) == 1))
        self.fc.set_mode(FlightMode.LOITER)
        time.sleep(0.8)
        self.assertEqual(self.switched(), [PRECLAND_PARAMS[PX4], (4, 3)])
        self.assertEqual(self.fc.state.mode, FlightMode.LOITER)
        self.assertFalse(self.fc._precision_active())
        self.assertFalse(self.fc.pilot_override)


class ArduPilotLandingTargetTest(LandingCase):
    def setUp(self):
        super().setUp()
        self.begin(ARDU)
        self.fc.land(precision=True)

    def telemetry(self, alt=10.0, roll=0.0, pitch=0.0, yaw=0.0):
        self.ap.send_altitude(alt)
        self.ap.send_attitude(roll, pitch, yaw)
        self.ap.wait_for(lambda: self.fc.gps is not None and self.fc._euler is not None)
        time.sleep(0.05)

    def test_given_height(self):
        self.telemetry()
        self.assertEqual(self.fc.landing_target(0.1, -0.2, height=4.5), "given")
        msg = self.sent()[0]
        self.assertEqual(msg.frame, mavlink.MAV_FRAME_BODY_FRD)
        self.assertAlmostEqual(msg.angle_x, 0.1, places=6)
        self.assertAlmostEqual(msg.angle_y, -0.2, places=6)
        # level: line of sight = height x |(-tan y, tan x, 1)|
        self.assertAlmostEqual(msg.distance, 4.5 * math.sqrt(math.tan(0.2) ** 2 + math.tan(0.1) ** 2 + 1), places=4)
        self.assertEqual(msg.position_valid, 0)

    def test_given_height_tilted(self):
        self.telemetry(pitch=0.3)
        self.fc.landing_target(0.0, 0.0, height=10.0)
        self.assertAlmostEqual(self.sent()[0].distance, 10.0 / math.cos(0.3), places=3)

    def test_given_height_needs_attitude(self):
        with self.assertRaisesRegex(FcError, "ATTITUDE"):
            self.fc.landing_target(0.0, 0.0, height=4.0)

    def test_rangefinder_sends_zero(self):
        self.telemetry()
        self.rangefinder(0.6)
        self.assertEqual(self.fc.landing_target(0.0, 0.0), "rangefinder")
        self.assertEqual(self.sent()[0].distance, 0.0)

    def test_rangefinder_streak_too_short(self):
        self.telemetry()
        self.rangefinder(0.2)
        self.assertEqual(self.fc.landing_target(0.0, 0.0), "altitude")
        self.assertAlmostEqual(self.sent()[0].distance, 10.0, places=4)

    def test_rangefinder_out_of_range_breaks_the_streak(self):
        self.telemetry()
        self.rangefinder(0.6)
        self.ap.send_distance(1500)
        self.ap.send_distance(300)
        time.sleep(0.1)
        self.assertEqual(self.fc.landing_target(0.0, 0.0), "altitude")

    def test_rangefinder_wrong_orientation(self):
        self.telemetry()
        self.rangefinder(0.7, orientation=mavlink.MAV_SENSOR_ROTATION_NONE)
        self.assertEqual(self.fc.landing_target(0.0, 0.0), "altitude")

    def test_rangefinder_stale(self):
        self.telemetry()
        self.rangefinder(0.6)
        time.sleep(0.6)
        self.telemetry()
        self.assertEqual(self.fc.landing_target(0.0, 0.0), "altitude")

    def test_rangefinder_gap_resets_the_streak(self):
        self.telemetry()
        self.rangefinder(0.6)
        time.sleep(0.7)
        self.ap.send_distance(300)
        self.telemetry()
        self.assertEqual(self.fc.landing_target(0.0, 0.0), "altitude")
        time.sleep(0.3)
        self.ap.send_distance(300)
        self.telemetry()
        self.assertEqual(self.fc.landing_target(0.0, 0.0), "altitude")

    def test_altitude_level(self):
        self.telemetry(alt=7.0, yaw=1.0)
        self.assertEqual(self.fc.landing_target(0.0, 0.0), "altitude")
        self.assertAlmostEqual(self.sent()[0].distance, 7.0, places=4)

    def check_altitude(self, expected, roll=0.0, pitch=0.0, ax=0.0, ay=0.0):
        self.telemetry(alt=10.0, roll=roll, pitch=pitch, yaw=0.7)
        self.fc.landing_target(ax, ay)
        self.assertAlmostEqual(self.sent()[0].distance, expected, places=3)

    # Down component of the unit target vector in NED: d = -sin(p)*vx + sin(r)*cos(p)*vy + cos(r)*cos(p)*vz,
    # v = (-tan(ay), tan(ax), 1). Distance = 10 / d.

    def test_altitude_nose_up(self):
        # v = (0, 0, 1): d = cos(0.3)
        self.check_altitude(10.0 / math.cos(0.3), pitch=0.3)

    def test_altitude_pitch_down_target_ahead(self):
        # the boresight tilts back by 0.3 and the target is 0.2 ahead: about 0.1 rad off vertical
        self.check_altitude(10.0502, pitch=-0.3, ay=-0.2)

    def test_altitude_pitch_up_target_ahead(self):
        # boresight tilts forward by 0.3, target 0.2 further ahead: about 0.5 rad off vertical
        self.check_altitude(11.3949, pitch=0.3, ay=-0.2)

    def test_altitude_roll_right_target_right(self):
        # right wing down tilts the boresight left by 0.3, target 0.2 right: about 0.1 rad off vertical
        self.check_altitude(10.0502, roll=0.3, ax=0.2)

    def test_altitude_roll_left_target_right(self):
        self.check_altitude(11.3949, roll=-0.3, ax=0.2)

    def test_altitude_floor(self):
        self.telemetry(alt=0.0)
        self.fc.landing_target(0.0, 0.0)
        self.assertAlmostEqual(self.sent()[0].distance, 0.1, places=4)

    def test_missing_altitude(self):
        self.ap.send_attitude(0, 0, 0)
        self.ap.wait_for(lambda: self.fc._euler is not None)
        with self.assertRaisesRegex(FcError, "GLOBAL_POSITION_INT"):
            self.fc.landing_target(0.0, 0.0)
        self.assertEqual(self.ap.messages("LANDING_TARGET"), [])

    def test_missing_attitude(self):
        self.ap.send_altitude(5.0)
        self.ap.wait_for(lambda: self.fc.gps is not None)
        with self.assertRaisesRegex(FcError, "ATTITUDE"):
            self.fc.landing_target(0.0, 0.0)

    def test_stale_telemetry(self):
        self.telemetry()
        time.sleep(1.1)
        with self.assertRaises(FcError):
            self.fc.landing_target(0.0, 0.0)

    def test_target_above_horizon(self):
        self.telemetry(pitch=-1.5)
        with self.assertRaisesRegex(FcError, "not below") as cm:
            self.fc.landing_target(0.0, 0.0)
        self.assertEqual(cm.exception.reason, FcReason.TARGET_NOT_BELOW)
        self.assertEqual(self.ap.messages("LANDING_TARGET"), [])

    def test_not_a_command(self):
        self.telemetry()
        commands = len(self.ap.messages("COMMAND_LONG"))
        self.fc.landing_target(0.1, 0.1, height=3.0)
        self.sent()
        self.assertEqual(len(self.ap.messages("COMMAND_LONG")), commands)


class Px4LandingTargetTest(LandingCase):
    def setUp(self):
        super().setUp()
        self.begin(PX4)
        self.fc.land(precision=True)

    def test_px4_landing_target_rangefinder(self):
        self.stream_pose(1.0, 2.0, -10.0)
        self.rangefinder(0.6, cm=300)
        self.assertEqual(self.fc.landing_target(math.atan(0.5), 0.0), "rangefinder")
        self.check_position((1.0, 2.0 + 1.5, -7.0))

    def test_px4_landing_target_rangefinder_tilted(self):
        # the rangefinder measures along the body z axis; the height is its vertical part
        self.stream_pose(1.0, 2.0, -10.0, roll=0.3)
        self.rangefinder(0.6, cm=400)
        # right side down: a target straight below is 0.3 rad right of the camera axis
        self.fc.landing_target(0.3, 0.0)
        self.check_position((1.0, 2.0, -10.0 + 4.0 * math.cos(0.3)))

    def test_px4_rangefinder_needs_position(self):
        self.ap.send_attitude(0.0, 0.0, 0.0)
        self.assertTrue(self.ap.wait_for(lambda: self.fc._euler is not None))
        self.rangefinder(0.6)
        self.assertEqual(self.error(lambda: self.fc.landing_target(0.0, 0.0)).reason, FcReason.NO_TELEMETRY)
        self.assertEqual(self.ap.messages("LANDING_TARGET"), [])

    def test_px4_no_rangefinder(self):
        self.stream_pose(1.0, 2.0, -10.0)
        self.rangefinder(0.2)
        self.assertEqual(self.error(lambda: self.fc.landing_target(0.0, 0.0)).reason, FcReason.NO_RANGEFINDER)
        self.assertEqual(self.ap.messages("LANDING_TARGET"), [])

    def check_position(self, expected):
        msg = self.sent()[0]
        self.assertEqual((msg.frame, msg.position_valid), (mavlink.MAV_FRAME_LOCAL_NED, 1))
        for got, want in zip((msg.x, msg.y, msg.z), expected):
            self.assertAlmostEqual(got, want, places=4)

    def test_px4_landing_target_height(self):
        self.stream_pose(1.0, 2.0, -10.0)
        self.assertEqual(self.fc.landing_target(0.0, 0.0, height=10.0), "given")
        self.check_position((1.0, 2.0, 0.0))

    def test_px4_landing_target_height_rotated(self):
        # facing east, a target to the right lies south
        self.stream_pose(1.0, 2.0, -10.0, yaw=math.pi / 2)
        self.fc.landing_target(math.atan(0.2), 0.0, height=10.0)
        self.check_position((1.0 - 2.0, 2.0, 0.0))

    def test_px4_height_reads_no_parameters(self):
        self.stream_pose(1.0, 2.0, -10.0)
        reads = len(self.ap.messages("PARAM_REQUEST_READ"))
        self.fc.landing_target(0.0, 0.0, height=10.0)
        self.assertEqual(len(self.ap.messages("PARAM_REQUEST_READ")), reads)

    def test_px4_height_needs_position(self):
        self.ap.send_attitude(0.0, 0.0, 0.0)
        self.assertTrue(self.ap.wait_for(lambda: self.fc._euler is not None))
        self.assertEqual(self.error(lambda: self.fc.landing_target(0.0, 0.0, height=10.0)).reason,
                         FcReason.NO_TELEMETRY)


if __name__ == "__main__":
    unittest.main()
