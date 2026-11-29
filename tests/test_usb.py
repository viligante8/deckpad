import tempfile
import unittest
from pathlib import Path
from unittest import mock

from deckpad import usb


class OsDescTest(unittest.TestCase):
    """Windows' WINNCM descriptor, on a stand-in for configfs (which makes these folders by itself)."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.g = Path(self.tmp.name) / "deckpad"
        for d in ("os_desc", "configs/c.1", f"functions/{usb.NET_FUNCTION}/os_desc/interface.ncm"):
            (self.g / d).mkdir(parents=True)
        (self.g / "configs/c.1" / usb.NET_FUNCTION).symlink_to(self.g / "functions" / usb.NET_FUNCTION)
        patch = mock.patch.object(usb, "GADGET", self.g)
        patch.start()
        self.addCleanup(patch.stop)
        self.addCleanup(self.tmp.cleanup)

    def test_add_writes_what_windows_reads(self):
        self.assertFalse(usb._os_desc_current())
        self.assertTrue(usb._add_os_desc(self.g))
        self.assertEqual((self.g / "os_desc/use").read_text().strip(), "1")
        self.assertEqual((self.g / "os_desc/b_vendor_code").read_text().strip(), "0xbc")
        self.assertEqual((self.g / "os_desc/qw_sign").read_text().strip(), "MSFT100")
        compat = self.g / "functions" / usb.NET_FUNCTION / "os_desc/interface.ncm/compatible_id"
        self.assertEqual(compat.read_text().strip(), "WINNCM")
        self.assertTrue((self.g / "os_desc/c.1").is_symlink())
        self.assertTrue(usb._os_desc_current())

    def test_kernel_without_os_desc_counts_as_current(self):
        (self.g / "functions" / usb.NET_FUNCTION / "os_desc/interface.ncm").rmdir()
        self.assertTrue(usb._os_desc_current())
        self.assertFalse(usb._add_os_desc(self.g))

    def test_outdated_gadget_without_it_is_recreated(self):
        with mock.patch.object(usb, "_descriptor_current", return_value=True):
            self.assertFalse(usb.gadget_is_current(net=True))
            usb._add_os_desc(self.g)
            self.assertTrue(usb.gadget_is_current(net=True))


if __name__ == "__main__":
    unittest.main()
