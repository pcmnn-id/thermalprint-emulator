// Bluetooth printer bridge for macOS: pretends to be a BLE + Bluetooth Classic (SPP) thermal
// printer and forwards every byte to an emulator TCP port. Replies (DLE EOT status) go back.
// Menu bar app: toggle BLE / Classic, change target and name. Build: bluetooth/build.sh.
import AppKit
import CoreBluetooth
import Foundation
import IOBluetooth
import Network

let ud = UserDefaults.standard
var target: String { get { ud.string(forKey: "target") ?? "127.0.0.1:9100" } set { ud.set(newValue, forKey: "target") } }
var name: String { get { ud.string(forKey: "name") ?? "BT-Printer" } set { ud.set(newValue, forKey: "name") } }
let idle = 2.0  // note: BLE has no "job end", so silence = job done. Tune if an app pauses mid-receipt.

var onLog: (String) -> Void = { _ in }
func log(_ s: String) {
  let line = "[\(Date().formatted(date: .omitted, time: .standard))] \(s)"
  print(line); fflush(stdout); onLog(line)
}

/// One TCP connection to the emulator per Bluetooth job (= one job on the emulator).
final class Pipe {
  let label: String
  let reply: (Data) -> Void
  var conn: NWConnection?
  var timer: DispatchWorkItem?
  var bytes = 0

  init(_ label: String, reply: @escaping (Data) -> Void) { self.label = label; self.reply = reply }

  func send(_ d: Data) {
    if conn == nil {
      let hp = target.split(separator: ":")
      let c = NWConnection(host: .init(String(hp[0])), port: .init(rawValue: UInt16(hp.last ?? "") ?? 9100)!, using: .tcp)
      c.start(queue: .main)
      conn = c
      bytes = 0
      log("\(label): job start")
      receive(c)
    }
    bytes += d.count
    conn!.send(content: d, completion: .contentProcessed { e in if let e { log("\(self.label): tcp \(e)") } })
    timer?.cancel()
    let t = DispatchWorkItem { [weak self] in self?.close() }
    timer = t
    DispatchQueue.main.asyncAfter(deadline: .now() + idle, execute: t)
  }

  func receive(_ c: NWConnection) {
    c.receive(minimumIncompleteLength: 1, maximumLength: 4096) { [weak self] d, _, done, _ in
      if let d, !d.isEmpty { self?.reply(d) }
      if !done && self?.conn === c { self?.receive(c) }
    }
  }

  func close() {
    timer?.cancel()
    guard let c = conn else { return }
    log("\(label): job end, \(bytes) bytes")
    conn = nil
    c.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in c.cancel() })
  }
}

// MARK: BLE peripheral

/// Service/characteristic pairs used by common cheap printers; apps usually look for one of these.
let bleProfiles: [(service: String, write: String, notify: String)] = [
  ("18F0", "2AF1", "2AF0"),
  ("E7810A71-73AE-499D-8C15-FAA9AEF0C3F2", "BEF8D6C9-9C21-4C9E-B632-BD58C1009F9F", "BEF8D6C9-9C21-4C9E-B632-BD58C1009F9F"),
  ("49535343-FE7D-4AE5-8FA9-9FAFD205E455", "49535343-8841-43F4-A8D4-ECBE34729BB3", "49535343-1E4D-4BD9-BA61-23C647249616"),
  ("FF00", "FF02", "FF01"),
]

final class BLE: NSObject, CBPeripheralManagerDelegate {
  var pm: CBPeripheralManager!
  var notifyChars: [CBMutableCharacteristic] = []
  var pipes: [UUID: Pipe] = [:]

  var enabled = false { didSet { apply() } }

  override init() { super.init(); pm = CBPeripheralManager(delegate: self, queue: .main) }

  func peripheralManagerDidUpdateState(_ p: CBPeripheralManager) {
    if p.state != .poweredOn { log("BLE: state \(p.state.rawValue) (4=off, 3=unauthorized)") }
    apply()
  }

  func apply() {
    let p = pm!
    p.stopAdvertising(); p.removeAllServices(); notifyChars = []
    pipes.values.forEach { $0.close() }; pipes = [:]
    guard enabled, p.state == .poweredOn else { return }
    for prof in bleProfiles {
      let s = CBMutableService(type: CBUUID(string: prof.service), primary: true)
      var chars: [CBMutableCharacteristic] = []
      if prof.write == prof.notify {
        let c = CBMutableCharacteristic(type: CBUUID(string: prof.write), properties: [.write, .writeWithoutResponse, .notify], value: nil, permissions: [.writeable])
        chars = [c]; notifyChars.append(c)
      } else {
        let w = CBMutableCharacteristic(type: CBUUID(string: prof.write), properties: [.write, .writeWithoutResponse], value: nil, permissions: [.writeable])
        let n = CBMutableCharacteristic(type: CBUUID(string: prof.notify), properties: [.notify, .read], value: nil, permissions: [.readable])
        chars = [w, n]; notifyChars.append(n)
      }
      s.characteristics = chars
      p.add(s)
    }
    p.startAdvertising([
      CBAdvertisementDataLocalNameKey: name,
      // note: advert packet is 31 bytes; 128-bit UUIDs push the name out, so only the
      // short ones are advertised. All four services still exist in GATT.
      CBAdvertisementDataServiceUUIDsKey: [CBUUID(string: "18F0"), CBUUID(string: "FF00")],
    ])
  }

  func peripheralManagerDidStartAdvertising(_ p: CBPeripheralManager, error: Error?) {
    log(error.map { "BLE: advertise failed \($0)" } ?? "BLE: advertising as \"\(name)\"")
  }

  func peripheralManager(_ p: CBPeripheralManager, didAdd s: CBService, error: Error?) {
    if let error { log("BLE: service \(s.uuid) rejected: \(error.localizedDescription)") }
  }

  func peripheralManager(_ p: CBPeripheralManager, didReceiveWrite reqs: [CBATTRequest]) {
    for r in reqs {
      let id = r.central.identifier
      let pipe = pipes[id] ?? Pipe("BLE \(id.uuidString.prefix(8))") { [weak self] d in
        guard let self else { return }
        for c in self.notifyChars { _ = p.updateValue(d, for: c, onSubscribedCentrals: nil) }
      }
      pipes[id] = pipe
      if let v = r.value { pipe.send(v) }
    }
    p.respond(to: reqs[0], withResult: .success)
  }
}

// MARK: Bluetooth Classic SPP (RFCOMM)

final class SPP: NSObject, IOBluetoothRFCOMMChannelDelegate {
  var record: IOBluetoothSDPServiceRecord?
  var pipes: [ObjectIdentifier: Pipe] = [:]

  var note: IOBluetoothUserNotification?
  var enabled = false { didSet { apply() } }

  func apply() {
    note?.unregister(); note = nil
    record?.remove(); record = nil
    pipes.values.forEach { $0.close() }; pipes = [:]
    guard enabled else { log("SPP: off"); return }
    let dict: [String: Any] = [
      "0001 - ServiceClassIDList": [IOBluetoothSDPUUID(uuid16: 0x1101)!],
      "0004 - ProtocolDescriptorList": [
        [IOBluetoothSDPUUID(uuid16: 0x0100)!],
        [IOBluetoothSDPUUID(uuid16: 0x0003)!, ["DataElementType": 1, "DataElementSize": 1, "DataElementValue": 3]],
      ],
      "0005 - BrowseGroupList*": [IOBluetoothSDPUUID(uuid16: 0x1002)!],
      "0100 - ServiceName*": name,
    ]
    record = IOBluetoothSDPServiceRecord.publishedServiceRecord(with: dict)
    var ch: BluetoothRFCOMMChannelID = 0
    guard let record, record.getRFCOMMChannelID(&ch) == kIOReturnSuccess else { log("SPP: publish failed"); return }
    note = IOBluetoothRFCOMMChannel.register(forChannelOpenNotifications: self, selector: #selector(opened(_:channel:)),
                                      withChannelID: ch, direction: kIOBluetoothUserNotificationChannelDirectionIncoming)
    log("SPP: serial port published on RFCOMM channel \(ch)")
  }

  @objc func opened(_ n: IOBluetoothUserNotification, channel: IOBluetoothRFCOMMChannel) {
    channel.setDelegate(self)
    let who = channel.getDevice()?.name ?? channel.getDevice()?.addressString ?? "?"
    pipes[ObjectIdentifier(channel)] = Pipe("SPP \(who)") { d in
      var d = d
      d.withUnsafeMutableBytes { _ = channel.writeSync($0.baseAddress, length: UInt16($0.count)) }
    }
    log("SPP: \(who) connected")
  }

  func rfcommChannelData(_ ch: IOBluetoothRFCOMMChannel!, data: UnsafeMutableRawPointer!, length: Int) {
    pipes[ObjectIdentifier(ch)]?.send(Data(bytes: data, count: length))
  }

  func rfcommChannelClosed(_ ch: IOBluetoothRFCOMMChannel!) {
    pipes.removeValue(forKey: ObjectIdentifier(ch))?.close()
    log("SPP: disconnected")
  }
}

// MARK: Menu bar UI

final class App: NSObject, NSApplicationDelegate {
  let ble = BLE(), spp = SPP()
  let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
  let menu = NSMenu()
  var recent: [String] = []

  func applicationDidFinishLaunching(_: Notification) {
    item.button?.image = NSImage(systemSymbolName: "printer", accessibilityDescription: "BT Printer")
    item.menu = menu
    onLog = { [weak self] l in self?.recent = Array(([l] + (self?.recent ?? [])).prefix(8)); self?.build() }
    ble.enabled = ud.object(forKey: "ble") as? Bool ?? true
    spp.enabled = ud.object(forKey: "spp") as? Bool ?? true
    log("forwarding to \(target)")
  }

  func build() {
    menu.removeAllItems()
    menu.addItem(withTitle: "\(name) → \(target)", action: nil, keyEquivalent: "")
    menu.addItem(.separator())
    add("BLE (iPhone / Android)", #selector(toggleBLE), on: ble.enabled)
    add("Bluetooth Classic / SPP (Android)", #selector(toggleSPP), on: spp.enabled)
    menu.addItem(.separator())
    add("Ubah tujuan…", #selector(editTarget))
    add("Ubah nama…", #selector(editName))
    menu.addItem(.separator())
    for l in recent { menu.addItem(withTitle: l, action: nil, keyEquivalent: "") }
    menu.addItem(.separator())
    menu.addItem(withTitle: "Keluar", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
  }

  func add(_ t: String, _ a: Selector, on: Bool? = nil) {
    let m = menu.addItem(withTitle: t, action: a, keyEquivalent: "")
    m.target = self
    if let on { m.state = on ? .on : .off }
  }

  @objc func toggleBLE() { ble.enabled.toggle(); ud.set(ble.enabled, forKey: "ble"); build() }
  @objc func toggleSPP() { spp.enabled.toggle(); ud.set(spp.enabled, forKey: "spp"); build() }

  func ask(_ title: String, _ value: String) -> String? {
    let a = NSAlert()
    a.messageText = title
    let f = NSTextField(frame: NSRect(x: 0, y: 0, width: 240, height: 24))
    f.stringValue = value
    a.accessoryView = f
    a.addButton(withTitle: "Simpan"); a.addButton(withTitle: "Batal")
    NSApp.activate(ignoringOtherApps: true)
    a.window.initialFirstResponder = f
    return a.runModal() == .alertFirstButtonReturn ? f.stringValue.trimmingCharacters(in: .whitespaces) : nil
  }

  @objc func editTarget() {
    guard let v = ask("Tujuan emulator (host:port)", target), v.contains(":") else { return }
    target = v; log("forwarding to \(target)")
  }

  @objc func editName() {
    guard let v = ask("Nama printer Bluetooth", name), !v.isEmpty else { return }
    name = v
    ble.enabled = ble.enabled; spp.enabled = spp.enabled  // re-advertise with new name
    build()
  }
}

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.run()
