"""Mission upload with a home placeholder at seq 0, both request types, filled coordinates, and mission_progress."""

import time
import unittest

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone import FcError, FcReason, FlightMode, Land, ReturnToLaunch, Takeoff, Waypoint

from .fake_autopilot import FcCase

ITEMS = [Takeoff(10.0), Waypoint(47.1234567, 19.7654321, 30.0, hold=2.0), Land(), ReturnToLaunch()]
ARDU, PX4 = mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA, mavlink.MAV_AUTOPILOT_PX4
TAKEOFF, WAYPOINT, LAND, RTL = (mavlink.MAV_CMD_NAV_TAKEOFF, mavlink.MAV_CMD_NAV_WAYPOINT,
                                mavlink.MAV_CMD_NAV_LAND, mavlink.MAV_CMD_NAV_RETURN_TO_LAUNCH)
HERE = (47.0, 19.0)
AUTO = {ARDU: 3, PX4: 4 << 16 | 4 << 24}
LOITER = {ARDU: 5, PX4: 4 << 16 | 3 << 24}


class MissionCase(FcCase):
    def start(self, position=HERE, **kw):
        super().start(**kw)
        if position is not None:
            self.ap.global_position = position
            self.assertTrue(self.ap.wait_for(lambda: self.fc.gps is not None and self.fc.gps.lat != 0))
        return self.fc


class UploadTest(MissionCase):
    def check_items(self):
        items = self.ap.mission_items
        self.assertEqual(self.ap.mission_count, len(ITEMS) + 1)
        self.assertEqual(sorted(items), list(range(len(ITEMS) + 1)))
        for m in items.values():
            self.assertEqual(m.get_type(), "MISSION_ITEM_INT")
            self.assertEqual(m.mission_type, 0)
            self.assertEqual((m.target_system, m.target_component), (self.ap.sysid, 1))
        home = items[0]
        self.assertEqual((home.command, home.frame, home.x, home.y), (mavlink.MAV_CMD_NAV_WAYPOINT, 0, 0, 0))
        self.assertEqual([items[i].command for i in range(1, len(ITEMS) + 1)],
                         [TAKEOFF, WAYPOINT, LAND, RTL])
        for i in range(1, len(ITEMS) + 1):
            self.assertEqual(items[i].frame, mavlink.MAV_FRAME_MISSION if i == len(ITEMS)
                             else mavlink.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT)
        self.assertEqual(items[1].z, 10.0)
        wp = items[2]
        self.assertEqual((wp.x, wp.y, wp.z, wp.param1), (471234567, 197654321, 30.0, 2.0))

    def test_mission_request_int(self):
        self.start(request_type="MISSION_REQUEST_INT")
        self.fc.upload_mission(ITEMS)
        self.check_items()

    def test_mission_request(self):
        self.start(request_type="MISSION_REQUEST")
        self.fc.upload_mission(ITEMS)
        self.check_items()
        self.assertEqual(self.ap.messages("MISSION_ITEM"), [])

    def test_count_is_resent_when_unanswered(self):
        self.start()
        self.ap.drop_mission_count = 2
        self.fc.upload_mission(ITEMS)
        self.assertEqual(len(self.ap.messages("MISSION_COUNT")), 3)
        self.check_items()

    def test_item_is_resent_when_unanswered(self):
        self.start()
        self.ap.drop_items = {2}
        self.fc.upload_mission(ITEMS)
        self.check_items()
        seqs = [m.seq for m in self.ap.messages("MISSION_ITEM_INT")]
        self.assertEqual(seqs.count(2), 2)

    def test_lost_final_ack_is_checked_with_the_mission_count(self):
        self.start()
        self.ap.drop_final_ack = True
        self.fc.upload_mission(ITEMS)
        self.check_items()
        seqs = [m.seq for m in self.ap.messages("MISSION_ITEM_INT")]
        self.assertEqual(seqs.count(len(ITEMS)), 1)
        lists = self.ap.messages("MISSION_REQUEST_LIST")
        self.assertEqual([m.mission_type for m in lists], [0])

    def test_lost_final_ack_with_another_count_fails(self):
        self.start()
        self.ap.drop_final_ack = True
        self.ap.list_count = len(ITEMS)
        with self.assertRaisesRegex(FcError, "reports {0} of {1}".format(len(ITEMS), len(ITEMS) + 1)):
            self.fc.upload_mission(ITEMS)
        self.assertEqual([m.seq for m in self.ap.messages("MISSION_ITEM_INT")].count(len(ITEMS)), 1)

    def test_lost_last_item_fails_without_a_resend(self):
        self.start()
        self.ap.drop_items = {len(ITEMS)}
        with self.assertRaisesRegex(FcError, "no MISSION_ACK"):
            self.fc.upload_mission(ITEMS)
        self.assertEqual([m.seq for m in self.ap.messages("MISSION_ITEM_INT")].count(len(ITEMS)), 1)

    def test_no_reply(self):
        self.start()
        self.ap.drop_mission_count = 10
        with self.assertRaisesRegex(FcError, "no reply"):
            self.fc.upload_mission(ITEMS)
        self.assertEqual(len(self.ap.messages("MISSION_COUNT")), 4)

    def test_rejection(self):
        self.start()
        self.ap.mission_result = mavlink.MAV_MISSION_NO_SPACE
        with self.assertRaisesRegex(FcError, "MAV_MISSION_NO_SPACE"):
            self.fc.upload_mission(ITEMS)

    def test_empty_mission_is_home_only(self):
        self.start()
        self.fc.upload_mission([])
        self.assertEqual(sorted(self.ap.mission_items), [0])

    def test_allowed_outside_external(self):
        self.start(mode=5)
        self.fc.upload_mission(ITEMS)
        self.check_items()


class Px4UploadTest(MissionCase):
    def test_px4_mission_has_no_home_placeholder(self):
        self.start(autopilot=PX4)
        self.fc.upload_mission(ITEMS)
        items = self.ap.mission_items
        self.assertEqual(self.ap.mission_count, len(ITEMS))
        self.assertEqual(items[0].command, mavlink.MAV_CMD_NAV_TAKEOFF)
        self.assertEqual(items[0].frame, mavlink.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT)
        self.assertEqual(sorted(items), list(range(len(ITEMS))))

    def test_px4_waypoints_uploaded_as_given(self):
        self.start(autopilot=PX4, position=None)
        self.fc.upload_mission([Waypoint(47.1, 8.2, 10, hold=3)])
        item = self.ap.mission_items[0]
        self.assertEqual((item.command, item.x, item.y, item.z, item.param1), (WAYPOINT, 471000000, 82000000, 10, 3))


class ItemTest(MissionCase):
    def test_waypoint_needs_coordinates(self):
        with self.assertRaises(ValueError):
            Waypoint(0, 0, 10)
        Waypoint(0, 1, 10)

    def test_unknown_item(self):
        self.start()
        with self.assertRaises(TypeError):
            self.fc.upload_mission([Waypoint(1, 1, 5), object()])
        self.assertEqual(self.ap.messages("MISSION_COUNT"), [])

    def test_return_to_launch_item(self):
        self.start()
        self.fc.upload_mission([Takeoff(5), ReturnToLaunch()])
        items = self.ap.mission_items
        self.assertEqual(items[max(items)].command, RTL)

    def test_item_frames(self):
        self.start()
        self.fc.upload_mission([Waypoint(47.1, 19.1, 30), ReturnToLaunch()])
        items = self.ap.mission_items
        self.assertEqual(items[max(items) - 1].frame, mavlink.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT)
        self.assertEqual(items[max(items)].frame, mavlink.MAV_FRAME_MISSION)


class CoordinatesTest(MissionCase):
    """Takeoff and Land coordinates are filled in at upload, the same on both autopilots."""

    def setUp(self):
        super().setUp()
        self.autopilot = ARDU

    def start(self, position=HERE, **kw):
        return super().start(position=position, autopilot=self.autopilot, **kw)

    def coordinates(self):
        items = self.ap.mission_items
        return [(items[i].command, items[i].x, items[i].y, items[i].z, items[i].param2) for i in sorted(items)
                if not (self.autopilot == ARDU and i == 0)]

    def each(self):
        for autopilot in (ARDU, PX4):
            self.autopilot = autopilot
            with self.subTest(autopilot=autopilot):
                yield autopilot
            self.fc.close()
            self.ap.close()

    def test_ardupilot_fills_coordinates(self):
        self.start(position=(47.0, 8.0))
        self.fc.upload_mission([Takeoff(5), Waypoint(47.1, 8.1, 10), Land()])
        items = self.ap.mission_items
        self.assertEqual((items[1].x, items[1].y), (470000000, 80000000))
        self.assertEqual((items[3].x, items[3].y, items[3].param2), (471000000, 81000000, 0))

    def test_takeoff_at_the_vehicle_position(self):
        for _ in self.each():
            self.start()
            self.fc.upload_mission([Takeoff(10.0), Waypoint(47.1, 19.1, 30.0)])
            self.assertEqual(self.coordinates(), [(TAKEOFF, 470000000, 190000000, 10.0, 0),
                                                  (WAYPOINT, 471000000, 191000000, 30.0, 0)])

    def test_zero_coordinates_take_the_previous_item(self):
        for _ in self.each():
            self.start()
            self.fc.upload_mission([Takeoff(10.0), Land(), Waypoint(47.1, 19.1, 30.0), Land(), Land(47.2, 19.2)])
            self.assertEqual(self.coordinates(), [
                (TAKEOFF, 470000000, 190000000, 10.0, 0),
                (LAND, 470000000, 190000000, 0.0, 0),
                (WAYPOINT, 471000000, 191000000, 30.0, 0),
                (LAND, 471000000, 191000000, 0.0, 0),
                (LAND, 472000000, 192000000, 0.0, 0),
            ])

    def test_mission_without_takeoff_needs_no_position(self):
        for _ in self.each():
            self.start(position=None)
            self.fc.upload_mission([Waypoint(47.1, 19.1, 30.0), Land()])
            self.assertEqual(self.coordinates()[1], (LAND, 471000000, 191000000, 0.0, 0))

    def no_telemetry(self, items):
        with self.assertRaises(FcError) as cm:
            self.fc.upload_mission(items)
        self.assertEqual(cm.exception.reason, FcReason.NO_TELEMETRY)
        self.assertEqual(self.ap.messages("MISSION_COUNT"), [])

    def test_takeoff_without_a_position(self):
        for _ in self.each():
            self.start(position=None)
            self.no_telemetry([Takeoff(10.0), Waypoint(47.1, 19.1, 30.0)])

    def test_takeoff_with_a_stale_position(self):
        for _ in self.each():
            self.start()
            self.ap.global_position = None
            time.sleep(1.2)
            self.no_telemetry([Takeoff(10.0)])

    def test_takeoff_with_a_zero_position(self):
        for _ in self.each():
            self.start(position=None)
            self.ap.global_position = (0.0, 0.0)
            self.assertTrue(self.ap.wait_for(lambda: self.fc.gps is not None))
            self.no_telemetry([Takeoff(10.0)])

    def test_land_without_a_previous_item(self):
        for items in ([Land()], [ReturnToLaunch(), Land()]):
            for _ in self.each():
                self.start()
                with self.assertRaises(ValueError):
                    self.fc.upload_mission(items)
                self.assertEqual(self.ap.messages("MISSION_COUNT"), [])

    def test_land_first_without_coordinates(self):
        self.start()
        with self.assertRaises(ValueError):
            self.fc.upload_mission([Land()])
        self.assertEqual(self.ap.messages("MISSION_COUNT"), [])


class ProgressTest(MissionCase):
    def current(self, seq, state=0):
        self.ap.send(self.ap.mav.mission_current_encode(seq, 6, state))

    def start(self, autopilot=ARDU, **kw):
        super().start(autopilot=autopilot, mode=AUTO[autopilot], **kw)
        self.ap.global_position = HERE
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed and self.fc.gps is not None))

    def test_home_offset_is_subtracted(self):
        self.start()
        self.assertIsNone(self.fc.mission_progress)
        self.current(3)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.mission_progress == 2))
        self.current(0)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.mission_progress is None))

    def check_progress(self, autopilot, expected):
        self.start(autopilot=autopilot)
        self.fc.upload_mission(ITEMS)
        self.current(3)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.mission_progress == expected))
        self.current(3, state=5)  # MISSION_STATE_COMPLETE
        self.assertTrue(self.ap.wait_for(lambda: self.fc.mission_progress is None))
        self.current(len(ITEMS) + 1)
        self.assertTrue(self.ap.wait_for(lambda: self.fc._mission_seq == len(ITEMS) + 1))
        self.assertIsNone(self.fc.mission_progress)

    def test_mission_progress_ardupilot(self):
        self.check_progress(mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA, 2)

    def test_mission_progress_px4(self):
        self.check_progress(mavlink.MAV_AUTOPILOT_PX4, 3)

    def test_none_while_disarmed(self):
        # ArduCopter resets the mission at the disarm and reports item 1 as active
        for autopilot in (ARDU, PX4):
            with self.subTest(autopilot=autopilot):
                self.start(autopilot=autopilot)
                self.fc.upload_mission(ITEMS)
                self.current(3)
                self.assertTrue(self.ap.wait_for(lambda: self.fc.mission_progress is not None))
                self.ap.armed = False
                self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed is False))
                self.assertIsNone(self.fc.mission_progress)
                self.fc.close()
                self.ap.close()

    def test_none_outside_auto(self):
        # PX4 keeps reporting the last item of a finished mission in later flights
        for autopilot in (ARDU, PX4):
            with self.subTest(autopilot=autopilot):
                self.start(autopilot=autopilot)
                self.fc.upload_mission(ITEMS)
                self.current(3, state=3)
                self.assertTrue(self.ap.wait_for(lambda: self.fc.mission_progress is not None))
                for mode in (LOITER[autopilot], 4 if autopilot == ARDU else 6 << 16):
                    self.ap.mode = mode
                    self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode != FlightMode.AUTO))
                    self.assertIsNone(self.fc.mission_progress)
                self.ap.mode = AUTO[autopilot]
                self.assertTrue(self.ap.wait_for(lambda: self.fc.mission_progress is not None))
                self.fc.close()
                self.ap.close()

    def test_none_while_landed(self):
        # ArduCopter resets the mission at touchdown, before the disarm
        for autopilot in (ARDU, PX4):
            with self.subTest(autopilot=autopilot):
                self.start(autopilot=autopilot)
                self.fc.upload_mission(ITEMS)
                self.ap.landed_state = mavlink.MAV_LANDED_STATE_ON_GROUND
                self.current(1, state=3)
                self.assertTrue(self.ap.wait_for(lambda: self.fc.state.landed is True and self.fc._mission_seq == 1))
                self.assertIsNone(self.fc.mission_progress)
                self.ap.landed_state = mavlink.MAV_LANDED_STATE_IN_AIR
                self.assertTrue(self.ap.wait_for(lambda: self.fc.mission_progress is not None))
                self.ap.landed_state = mavlink.MAV_LANDED_STATE_LANDING
                time.sleep(0.3)
                self.assertIsNotNone(self.fc.mission_progress)
                self.ap.landed_state = mavlink.MAV_LANDED_STATE_ON_GROUND
                self.assertTrue(self.ap.wait_for(lambda: self.fc.mission_progress is None))
                self.fc.close()
                self.ap.close()

    def test_none_before_the_start(self):
        for autopilot in (ARDU, PX4):
            with self.subTest(autopilot=autopilot):
                self.start(autopilot=autopilot)
                self.fc.upload_mission(ITEMS)
                # PX4 SITL after an upload: the old seq with MISSION_STATE_NO_MISSION
                for state in (1, 2):  # NO_MISSION, NOT_STARTED
                    self.current(1, state=state)
                    self.assertTrue(self.ap.wait_for(lambda: self.fc._mission_state == state))
                    self.assertIsNone(self.fc.mission_progress)
                self.current(1, state=3)  # MISSION_STATE_ACTIVE
                self.assertTrue(self.ap.wait_for(lambda: self.fc.mission_progress is not None))
                self.fc.close()
                self.ap.close()


if __name__ == "__main__":
    unittest.main()
