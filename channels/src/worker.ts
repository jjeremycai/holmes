import { homedir, endianness } from "node:os"
import { join } from "node:path"
import { Control } from "./control.ts"
import { keychain } from "./credentials.ts"

const home = process.env.HOLMES_HOME || join(homedir(), ".holmes")
const control = new Control(home, keychain(home), process.env)
const little = endianness() === "LE"
let buffer = Buffer.alloc(0)
try {
  for await (const chunk of Bun.stdin.stream()) {
    buffer = Buffer.concat([buffer, chunk])
    while (buffer.length >= 4) {
      const size = little ? buffer.readUInt32LE() : buffer.readUInt32BE()
      if (size > 131072) throw Error()
      if (buffer.length < size + 4) break
      const payload = buffer.toString("utf8", 4, size + 4)
      buffer = buffer.subarray(size + 4)
      let reply
      try { reply = await control.handle(JSON.parse(payload)) }
      catch { reply = { error: "Invalid request." } }
      const data = Buffer.from(JSON.stringify(reply))
      const header = Buffer.alloc(4)
      if (little) header.writeUInt32LE(data.length)
      else header.writeUInt32BE(data.length)
      await Bun.write(Bun.stdout, Buffer.concat([header, data]))
    }
  }
} catch { /* Do not log request bodies or credential errors. */ }
finally {
  control.closeLogin()
  await control.stop()
  // A sync may be waiting or under way. Each batch is complete in itself, and the next one goes on from there.
  process.exit()
}
