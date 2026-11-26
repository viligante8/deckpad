// Is DeckPad visible over Bluetooth LE, and what does its GATT database look like?
// Scans for the advertisement, connects, lists services and characteristics, and reads the
// values that need no pairing (Device Information, Battery). It never reads the encrypted
// HID characteristics, so it never starts pairing. macOS hides the HID service (0x1812)
// from apps once it's connected, so it may be missing from the list: pair in System
// Settings → Bluetooth to use the gamepad.
//
//   swift tools/blescan.swift [name]     (default name: DeckPad; needs Bluetooth permission)
//   swift tools/blescan.swift --all      list every advertiser for 20 s instead (is anything on the air?)

import CoreBluetooth
import Foundation

let listAll = CommandLine.arguments.contains("--all")
let wanted = CommandLine.arguments.dropFirst().first { !$0.hasPrefix("--") } ?? "DeckPad"
var seen = Set<UUID>()
let hidService = CBUUID(string: "1812")

func hex(_ d: Data) -> String { d.map { String(format: "%02x", $0) }.joined(separator: " ") }

final class Scan: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate {
    var central: CBCentralManager!
    var target: CBPeripheral?
    var pending = 0
    var started = Date()

    override init() {
        super.init()
        central = CBCentralManager(delegate: self, queue: nil)
    }

    func centralManagerDidUpdateState(_ c: CBCentralManager) {
        switch c.state {
        case .poweredOn:
            print("scanning for \(wanted)…")
            started = Date()
            c.scanForPeripherals(withServices: nil)
        case .unauthorized:
            print("no Bluetooth permission for this app (System Settings → Privacy & Security → Bluetooth)")
            exit(2)
        case .poweredOff:
            print("Bluetooth is off")
            exit(2)
        default:
            break
        }
    }

    func centralManager(_ c: CBCentralManager, didDiscover p: CBPeripheral,
                        advertisementData ad: [String: Any], rssi: NSNumber) {
        let name = ad[CBAdvertisementDataLocalNameKey] as? String ?? p.name
        let uuids = ad[CBAdvertisementDataServiceUUIDsKey] as? [CBUUID] ?? []
        if listAll {
            if seen.insert(p.identifier).inserted {
                let connectable = (ad[CBAdvertisementDataIsConnectable] as? NSNumber)?.boolValue ?? false
                print(String(format: "%5.1f s  %4@ dBm  %@  name=%@  services=%@%@", Date().timeIntervalSince(started), rssi,
                             p.identifier.uuidString.prefix(8) as CVarArg, name ?? "-", uuids.map(\.uuidString).joined(separator: ","),
                             connectable ? "  connectable" : ""))
            }
            return
        }
        guard target == nil, name == wanted || uuids.contains(hidService) else { return }
        let connectable = (ad[CBAdvertisementDataIsConnectable] as? NSNumber)?.boolValue ?? false
        print(String(format: "found %@ after %.1f s: RSSI %@ dBm, services %@, connectable %@",
                     name ?? "?", Date().timeIntervalSince(started), rssi, uuids.map(\.uuidString).joined(separator: ","),
                     connectable ? "yes" : "no"))
        print("  peripheral id \(p.identifier) (macOS's id, not the address)")
        target = p
        c.stopScan()
        p.delegate = self
        c.connect(p)
    }

    func centralManager(_ c: CBCentralManager, didConnect p: CBPeripheral) {
        print("connected; GAP name: \(p.name ?? "?")")
        p.discoverServices(nil)
    }

    func centralManager(_ c: CBCentralManager, didFailToConnect p: CBPeripheral, error: Error?) {
        print("connect failed: \(error?.localizedDescription ?? "?")")
        exit(1)
    }

    func centralManager(_ c: CBCentralManager, didDisconnectPeripheral p: CBPeripheral, error: Error?) {
        print("disconnected\(error.map { ": \($0.localizedDescription)" } ?? "")")
        exit(0)
    }

    func peripheral(_ p: CBPeripheral, didDiscoverServices error: Error?) {
        for s in p.services ?? [] {
            pending += 1
            p.discoverCharacteristics(nil, for: s)
        }
        if (p.services ?? []).isEmpty { finish() }
    }

    func peripheral(_ p: CBPeripheral, didDiscoverCharacteristicsFor s: CBService, error: Error?) {
        pending -= 1
        print("service \(s.uuid) (\(s.uuid.uuidString))")
        for ch in s.characteristics ?? [] {
            var props: [String] = []
            if ch.properties.contains(.read) { props.append("read") }
            if ch.properties.contains(.write) { props.append("write") }
            if ch.properties.contains(.writeWithoutResponse) { props.append("write-without-response") }
            if ch.properties.contains(.notify) { props.append("notify") }
            if ch.properties.contains(.indicate) { props.append("indicate") }
            print("  characteristic \(ch.uuid) (\(ch.uuid.uuidString)) [\(props.joined(separator: ", "))]")
            // Only the services that need no encryption: reading HID ones would start pairing.
            if ch.properties.contains(.read) && (s.uuid == CBUUID(string: "180A") || s.uuid == CBUUID(string: "180F")) {
                pending += 1
                p.readValue(for: ch)
            }
        }
        if pending == 0 { finish() }
    }

    func peripheral(_ p: CBPeripheral, didUpdateValueFor ch: CBCharacteristic, error: Error?) {
        pending -= 1
        if let error {
            print("  \(ch.uuid): \(error.localizedDescription)")
        } else if let v = ch.value {
            let text = String(data: v, encoding: .utf8).flatMap { $0.allSatisfy { $0.isASCII && !$0.isNewline } ? " \"\($0)\"" : nil } ?? ""
            print("  \(ch.uuid) = \(hex(v))\(text)")
        }
        if pending == 0 { finish() }
    }

    func finish() {
        if let p = target { central.cancelPeripheralConnection(p) }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { exit(0) }
    }
}

let scan = Scan()
if listAll {
    DispatchQueue.main.asyncAfter(deadline: .now() + 20) { print("\(seen.count) advertisers"); exit(0) }
}
DispatchQueue.main.asyncAfter(deadline: .now() + 30) {
    print(scan.target == nil ? "\(wanted) not found in 30 s" : "timed out")
    exit(1)
}
RunLoop.main.run()
