import unittest

from deckpad import companion

TOP = """Load Avg: 6.19, 6.15, 4.87
CPU usage: 11.66% user, 12.93% sys, 75.39% idle
PhysMem: 15G used (3158M wired, 1365M compressor), 8626M unused.
Load Avg: 5.50, 6.15, 4.87
CPU usage: 11.84% user, 12.24% sys, 75.90% idle
"""
BATT_CHARGING = """Now drawing from 'AC Power'
 -InternalBattery-0 (id=22741091)\t8%; charging; 1:59 remaining present: true
"""
BATT_DISCHARGING = """Now drawing from 'Battery Power'
 -InternalBattery-0 (id=22741091)\t15%; discharging; 0:42 remaining present: true
"""
BATT_CALCULATING = """Now drawing from 'Battery Power'
 -InternalBattery-0 (id=22741091)\t64%; discharging; (no estimate) present: true
"""
NETSTAT = """Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
en0        1500  <Link#14>   d6:7d:39:bf:72:d0 56290701     0 62745530529  7206587     0 2414694684     0
en0        1500  fe80::10ad: fe80:e::10ad:a321 56290701     - 62745530529  7206587     - 2414694684     -
"""


class ParseTest(unittest.TestCase):
    def test_cpu_uses_last_sample(self):
        self.assertEqual(companion.parse_cpu(TOP), 24.1)
        self.assertEqual(companion.parse_load(TOP), 5.5)
        self.assertIsNone(companion.parse_cpu(""))

    def test_memory(self):
        self.assertEqual(companion.parse_memory_free("System-wide memory free percentage: 80%\n"), 80)
        self.assertIsNone(companion.parse_memory_free(""))

    def test_battery(self):
        self.assertEqual(companion.parse_battery(BATT_CHARGING),
                         {"percent": 8, "state": "charging", "remaining": "1:59", "source": "AC Power"})
        self.assertEqual(companion.parse_battery(BATT_DISCHARGING)["remaining"], "0:42")
        self.assertIsNone(companion.parse_battery(BATT_CALCULATING)["remaining"])
        self.assertIsNone(companion.parse_battery("Now drawing from 'AC Power'\n"))  # desktop Mac

    def test_thermal(self):
        self.assertEqual(companion.parse_thermal("Note: No thermal warning level has been recorded\n"), "nominal")
        self.assertEqual(companion.parse_thermal("CPU_Scheduler_Limit = 100\nCPU_Speed_Limit = 70\n"), "CPU limited to 70%")

    def test_front_app_and_interface(self):
        self.assertEqual(companion.parse_front_app('"LSDisplayName"="Moonlight"\n'), "Moonlight")
        self.assertEqual(companion.parse_interface("   route to: default\n  interface: en0\n"), "en0")

    def test_netstat(self):
        self.assertEqual(companion.parse_netstat_bytes(NETSTAT, "en0"), (62745530529, 2414694684))
        self.assertIsNone(companion.parse_netstat_bytes(NETSTAT, "en9"))

    def test_moonlight_settings(self):
        st = companion.moonlight_settings({"width": 2560, "height": 1440, "fps": 60, "bitrate": 40000})
        self.assertEqual((st["resolution"], st["fps"], st["mbps"]), ("2560×1440", 60, 40.0))
        self.assertIsNone(companion.moonlight_settings({}))


class CardsTest(unittest.TestCase):
    def sample(self, **kw):
        s = {"cpu": 24.1, "load": 5.5, "memory_free": 80, "battery": companion.parse_battery(BATT_DISCHARGING),
             "thermal": "nominal", "front_app": "Moonlight", "net": {"iface": "en0", "down_mbps": 38.2, "up_mbps": 0.4},
             "moonlight": {"running": True, "settings": companion.moonlight_settings(
                 {"width": 2560, "height": 1440, "fps": 60, "bitrate": 40000})}, "time": 0}
        s.update(kw)
        return s

    def by_label(self, s):
        return {c["label"]: c for c in companion.cards(s)}

    def test_cards_fit_the_screen_limits(self):
        from deckpad import screen
        state = screen.apply(screen.initial(), {"title": "Mac", "cards": companion.cards(self.sample())})
        self.assertLessEqual(len(state["companion"]["cards"]), screen.MAX_CARDS)

    def test_tones(self):
        c = self.by_label(self.sample(cpu=95, memory_free=20))
        self.assertEqual((c["Mac CPU"]["tone"], c["Memory free"]["tone"], c["Mac battery"]["tone"]), ("bad", "warn", "warn"))
        self.assertEqual(c["Moonlight"]["value"], "In front")
        self.assertIn("2560×1440 @ 60", c["Moonlight"]["sub"])

    def test_missing_data(self):
        c = self.by_label(self.sample(cpu=None, battery=None, net=None, moonlight={"running": False, "settings": None}))
        self.assertEqual(c["Mac CPU"]["value"], "–")
        self.assertNotIn("Mac battery", c)
        self.assertEqual(c["Moonlight"]["value"], "Not running")


if __name__ == "__main__":
    unittest.main()
