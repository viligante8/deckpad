// Listen to DeckPad (1209:0001) input reports on the Mac for 3 seconds: is USB input arriving?
//   swift tools/hidlisten.swift      (or: swiftc -O -o /tmp/hidlisten tools/hidlisten.swift)
import Foundation
import IOKit.hid

let mgr = IOHIDManagerCreate(kCFAllocatorDefault, IOOptionBits(kIOHIDOptionsTypeNone))
IOHIDManagerSetDeviceMatching(mgr, [kIOHIDVendorIDKey: 0x1209, kIOHIDProductIDKey: 0x0001] as CFDictionary)
var count = 0
var last = [UInt8]()
var first: Date? = nil
let buf = UnsafeMutablePointer<UInt8>.allocate(capacity: 64)

IOHIDManagerRegisterDeviceMatchingCallback(mgr, { _, _, _, dev in
    let name = IOHIDDeviceGetProperty(dev, kIOHIDProductKey as CFString) as? String ?? "?"
    print("matched device:", name)
}, nil)
IOHIDManagerRegisterInputReportCallback(mgr, { _, _, _, _, _, report, length in
    count += 1
    if first == nil { first = Date() }
    last = Array(UnsafeBufferPointer(start: report, count: length))
}, nil)
IOHIDManagerScheduleWithRunLoop(mgr, CFRunLoopGetCurrent(), CFRunLoopMode.defaultMode.rawValue)
let r = IOHIDManagerOpen(mgr, IOOptionBits(kIOHIDOptionsTypeNone))
print("open:", r == kIOReturnSuccess ? "ok" : String(format: "0x%08x", r))
CFRunLoopRunInMode(CFRunLoopMode.defaultMode, 3.0, false)
print("reports in 3 s:", count)
print("last report:", last.map { String(format: "%02x", $0) }.joined(separator: " "))
if last.count == 16 {
    let d = Data(last)
    let mask = d.withUnsafeBytes { $0.load(fromByteOffset: 0, as: UInt32.self) }
    let axes = (0..<6).map { i in d.withUnsafeBytes { Int16(littleEndian: $0.loadUnaligned(fromByteOffset: 4 + 2 * i, as: Int16.self)) } }
    print("buttons mask:", String(mask, radix: 2), "axes LX LY LT RX RY RT:", axes)
}
