import AppKit

// The launcher points at a local checkout so pulling an update doesn't leave
// a second copy of the channel worker or MCP configuration on the machine.
let base = Bundle.main.object(forInfoDictionaryKey: "HolmesRoot") as! String
let bun = Bundle.main.object(forInfoDictionaryKey: "BunPath") as! String
let binary = base + "/holmes"
let panel = URL(string: "http://127.0.0.1:4817/")!
let checkOnly = CommandLine.arguments.contains("--check")

func fail(_ message: String) -> Never {
    if checkOnly { exit(1) }
    let alert = NSAlert()
    alert.messageText = "Holmes couldn’t start"
    alert.informativeText = message
    alert.runModal()
    exit(1)
}

func running() -> Bool {
    let process = Process()
    let pipe = Pipe()
    process.executableURL = URL(fileURLWithPath: "/usr/sbin/lsof")
    process.arguments = ["-nP", "-iTCP:4817", "-sTCP:LISTEN", "-Fp"]
    process.standardOutput = pipe
    process.standardError = FileHandle.nullDevice
    guard (try? process.run()) != nil else { return false }
    let text = String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    process.waitUntilExit()
    guard let first = text.split(separator: "\n").first, first.first == "p",
          let pid = Int32(first.dropFirst()) else { return false }
    var path = [CChar](repeating: 0, count: 4096)
    guard proc_pidpath(pid, &path, 4096) > 0 else { return false }
    return String(cString: path) == binary
}

guard FileManager.default.isExecutableFile(atPath: binary),
      FileManager.default.isExecutableFile(atPath: bun),
      FileManager.default.fileExists(atPath: base + "/channels/src/worker.ts")
else { fail("Restore the Holmes installation at " + base + ".") }

if !running() {
    if checkOnly { exit(2) }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: binary)
    process.currentDirectoryURL = URL(fileURLWithPath: base)
    process.arguments = ["settings"]
    process.environment = ["HOME": NSHomeDirectory(),
        "PATH": URL(fileURLWithPath: bun).deletingLastPathComponent().path + ":/usr/bin:/bin:/usr/sbin:/sbin"]
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    do { try process.run() } catch { fail("Check the installation at " + base + ".") }
    for _ in 0..<25 {
        if running() { break }
        if !process.isRunning { break }
        Thread.sleep(forTimeInterval: 0.1)
    }
    if !running() { fail("Check whether another app is using port 4817.") }
}
if !checkOnly { NSWorkspace.shared.open(panel) }
