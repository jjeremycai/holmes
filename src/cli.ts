#!/usr/bin/env bun
// Existing agent configurations may still launch "bun src/cli.ts read".
// Run the same native executable with inherited stdin, stdout and environment.
import { existsSync } from "node:fs"
import { join } from "node:path"

const binary = join(import.meta.dir, "..", "holmes")
if (!existsSync(binary)) {
  console.error("Build Holmes first with blood build -o holmes")
  process.exit(1)
}
const child = Bun.spawn([binary, ...process.argv.slice(2)], {
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
})
process.exit(await child.exited)
