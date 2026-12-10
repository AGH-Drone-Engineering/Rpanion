import unittest

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone import FcError, FcReason, FlightMode
from rpanion_drone.backends import ArduPilotBackend, PX4Backend, backend_for

from .fake_autopilot import FcCase

F = FlightMode


def px4(main, sub=0):
    return main << 16 | sub << 24


class DecodeTest(unittest.TestCase):
    def test_ardupilot_modes_decode(self):
        expected = {
            0: F.STABILIZED, 1: F.ACRO, 2: F.ALTITUDE, 3: F.AUTO, 4: F.EXTERNAL, 5: F.LOITER, 6: F.RTL,
            7: F.other("CIRCLE"), 9: F.LAND, 11: F.other("DRIFT"), 13: F.other("SPORT"), 14: F.other("FLIP"),
            15: F.other("AUTOTUNE"), 16: F.POSITION, 17: F.LOITER, 18: F.other("THROW"),
            19: F.other("AVOID_ADSB"), 20: F.EXTERNAL, 21: F.RTL, 22: F.other("FLOWHOLD"),
            23: F.other("FOLLOW"), 24: F.other("ZIGZAG"), 25: F.other("SYSTEMID"), 26: F.other("AUTOROTATE"),
            27: F.RTL, 28: F.other("TURTLE"), 99: F.other("99"),
        }
        backend = ArduPilotBackend()
        for number, mode in expected.items():
            self.assertEqual(backend.decode_mode(number), mode, number)
        self.assertIs(backend.decode_mode(20), F.EXTERNAL)

    def test_px4_modes_decode(self):
        expected = {
            px4(6): F.EXTERNAL, px4(4, 9): F.LAND, px4(4, 6): F.LAND, px4(1): F.STABILIZED,
            px4(7): F.STABILIZED, px4(2): F.ALTITUDE, px4(3): F.POSITION, px4(5): F.ACRO,
            px4(4, 4): F.AUTO, px4(4, 3): F.LOITER, px4(4, 5): F.RTL,
            px4(4, 1): F.other("READY"), px4(4, 2): F.other("TAKEOFF"),
            px4(4, 8): F.other("FOLLOW_TARGET"), px4(4, 10): F.other("VTOL_TAKEOFF"),
            px4(4, 12): F.other("4.12"), px4(9, 1): F.other("9.1"),
        }
        backend = PX4Backend()
        for custom_mode, mode in expected.items():
            self.assertEqual(backend.decode_mode(custom_mode), mode, hex(custom_mode))

    def test_set_mode_params(self):
        ardu = {F.EXTERNAL: (1, 4, 0), F.AUTO: (1, 3, 0), F.LOITER: (1, 5, 0), F.RTL: (1, 6, 0),
                F.LAND: (1, 9, 0)}
        px = {F.EXTERNAL: (1, 6, 0), F.AUTO: (1, 4, 4), F.LOITER: (1, 4, 3), F.RTL: (1, 4, 5),
              F.LAND: (1, 4, 6)}
        for backend, table in ((ArduPilotBackend(), ardu), (PX4Backend(), px)):
            self.assertLessEqual(set(F.SETTABLE), set(table))
            for mode, params in table.items():
                self.assertEqual(backend.set_mode_params(mode), params)
                # what is set reads back as the same mode
                custom = int(params[1]) if backend.name == "ArduPilot" else px4(int(params[1]), int(params[2]))
                self.assertEqual(backend.decode_mode(custom), mode)

    def test_backend_attributes(self):
        ardu, px = backend_for(3), backend_for(12)
        self.assertEqual((ardu.name, px.name), ("ArduPilot", "PX4"))
        self.assertEqual((ardu.mission_home_placeholder, px.mission_home_placeholder), (True, False))
        self.assertEqual((ardu.uses_setpoint_loop, px.uses_setpoint_loop), (False, True))
        self.assertIsNone(ardu.precland_custom_mode)
        self.assertEqual(px.decode_mode(px.precland_custom_mode), F.LAND)
        self.assertEqual(px.precland_params, (1, 4, 9))
        self.assertEqual([ardu.mission_index(s) for s in (0, 1, 4)], [None, 0, 3])
        self.assertEqual([px.mission_index(s) for s in (0, 1, 4)], [0, 1, 4])
        with self.assertRaises(FcError) as cm:
            backend_for(0)
        self.assertEqual(cm.exception.reason, FcReason.UNSUPPORTED_VEHICLE)


class Px4Test(FcCase):
    def test_px4_is_detected_and_takes_commands(self):
        self.start(autopilot=mavlink.MAV_AUTOPILOT_PX4, mode=px4(3))
        self.assertEqual(self.fc.state.mode, F.POSITION)
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed))
        self.fc.disarm()
        self.assertIs(self.fc.state.armed, False)

    def test_px4_set_mode_confirmation(self):
        self.start(autopilot=mavlink.MAV_AUTOPILOT_PX4, mode=px4(3))
        self.fc.set_mode(F.LOITER)
        cmd = self.ap.messages("COMMAND_LONG")[-1]
        self.assertEqual((cmd.command, cmd.param1, cmd.param2, cmd.param3),
                         (mavlink.MAV_CMD_DO_SET_MODE, 1, 4, 3))
        self.assertEqual(self.ap.mode, px4(4, 3))
        self.assertEqual(self.fc.state.mode, F.LOITER)

    def test_unknown_mode_does_not_break_the_receive_thread(self):
        self.start(autopilot=mavlink.MAV_AUTOPILOT_PX4, mode=px4(4, 12))
        self.assertEqual(self.fc.state.mode, F.other("4.12"))
        self.ap.mode = px4(4, 3)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == F.LOITER))


class SetModeTest(FcCase):
    def test_set_mode_refuses_read_only_modes(self):
        self.start()
        for mode in (F.POSITION, F.ALTITUDE, F.STABILIZED, F.ACRO, F.other("CIRCLE")):
            with self.assertRaises(FcError) as cm:
                self.fc.set_mode(mode)
            self.assertEqual(cm.exception.reason, FcReason.REJECTED)
        self.assertEqual(self.ap.messages("COMMAND_LONG"), [])

    def test_set_mode_refuses_other_modes(self):
        self.start()
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed))
        self.assertEqual(F.SETTABLE, frozenset((F.EXTERNAL, F.LOITER)))
        for mode in (F.AUTO, F.LAND, F.RTL):
            with self.assertRaises(FcError) as cm:
                self.fc.set_mode(mode)
            self.assertEqual((cm.exception.reason, cm.exception.detail),
                             (FcReason.REJECTED, "use land(), rtl() or start_mission()"))
        self.assertEqual(self.ap.messages("COMMAND_LONG"), [])


if __name__ == "__main__":
    unittest.main()
