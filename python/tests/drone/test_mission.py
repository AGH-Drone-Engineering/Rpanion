"""Mission upload with a home placeholder at seq 0, both request types, and mission_progress."""

import unittest

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone import FcError, FcReason, Land, LoiterTime, ReturnToLaunch, Takeoff, Waypoint

from .fake_autopilot import FcCase

ITEMS = [Takeoff(10.0), Waypoint(47.1234567, 19.7654321, 30.0, hold=2.0), LoiterTime(5.0), Land(), ReturnToLaunch()]


class UploadTest(FcCase):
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
                         [mavlink.MAV_CMD_NAV_TAKEOFF, mavlink.MAV_CMD_NAV_WAYPOINT, mavlink.MAV_CMD_NAV_LOITER_TIME,
                          mavlink.MAV_CMD_NAV_LAND, mavlink.MAV_CMD_NAV_RETURN_TO_LAUNCH])
        for i in range(1, len(ITEMS) + 1):
            self.assertEqual(items[i].frame, mavlink.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT)
        self.assertEqual(items[1].z, 10.0)
        wp = items[2]
        self.assertEqual((wp.x, wp.y, wp.z, wp.param1), (471234567, 197654321, 30.0, 2.0))
        self.assertEqual(items[3].param1, 5.0)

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


class Px4UploadTest(FcCase):
    def test_px4_mission_has_no_home_placeholder(self):
        self.start(autopilot=mavlink.MAV_AUTOPILOT_PX4)
        self.fc.upload_mission(ITEMS)
        items = self.ap.mission_items
        self.assertEqual(self.ap.mission_count, len(ITEMS))
        self.assertEqual(items[0].command, mavlink.MAV_CMD_NAV_TAKEOFF)
        self.assertEqual(items[0].frame, mavlink.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT)
        self.assertEqual(sorted(items), list(range(len(ITEMS))))


class PrecisionLandItemTest(FcCase):
    def test_land_item_precision_param2(self):
        for autopilot in (mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA, mavlink.MAV_AUTOPILOT_PX4):
            with self.subTest(autopilot=autopilot):
                self.start(autopilot=autopilot)
                self.ap.configure_precision()
                self.fc.upload_mission([Land(), Land(1.0, 2.0, precision=True)])
                lands = [m for m in self.ap.mission_items.values() if m.command == mavlink.MAV_CMD_NAV_LAND]
                self.assertEqual([(m.param2, m.x, m.y) for m in sorted(lands, key=lambda m: m.seq)],
                                 [(0.0, 0, 0), (1.0, 10000000, 20000000)])
                self.fc.close()
                self.ap.close()

    def test_precision_land_item_not_configured(self):
        self.start()
        self.ap.params["PLND_ENABLED"] = (0, mavlink.MAV_PARAM_TYPE_INT8)
        with self.assertRaises(FcError) as cm:
            self.fc.upload_mission([Takeoff(5.0), Land(precision=True)])
        self.assertEqual((cm.exception.reason, cm.exception.detail), (FcReason.NOT_CONFIGURED, "PLND_ENABLED=0"))
        self.assertEqual(self.ap.messages("MISSION_COUNT"), [])

    def test_plain_land_item_reads_no_parameters(self):
        self.start()
        self.fc.upload_mission(ITEMS)
        self.assertEqual(self.ap.messages("PARAM_REQUEST_READ"), [])


class ProgressTest(FcCase):
    def current(self, seq, state=0):
        self.ap.send(self.ap.mav.mission_current_encode(seq, 6, state))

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


if __name__ == "__main__":
    unittest.main()
