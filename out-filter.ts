// What stands between an agent's stdout and its out.jsonl (in place of `tee`): each line goes to the file, then on to
// the terminal (whose output is only the signal that something came), slimmer than the agent wrote it.
//
// - A picture (an image block with base64 data, anywhere in a session/update) goes to a file of its own,
//   `<dir>/pictures/<sha256>.<ext>` (the same picture, as a session/load replays it, is one file); the block keeps its
//   type and mimeType, its data empty, `uri` the file and `_meta.argus.bytes` its size. agent.image reads it from there;
//   agent.rm deletes the folder, the journal keeping its copy.
// - What the module never reads goes: a tool call's `rawOutput` and Claude's `_meta.claudeCode.toolResponse`, each the
//   tool's output once more (2026-11-28: of an out.jsonl of 124 MB, 68 MB were these, 44 MB pictures in them).
//
// It runs as `node -e` on the agent's machine (node is there: the adapters are run by npx), so it is plain JavaScript
// with Node's own modules only, and holds no single quote (the script puts it between single quotes). A line it cannot
// read or change is written as it came; the file is written before the terminal, so the signal never comes first.
//
// Each line that is a JSON object is said when it was written: one more member, STAMP, the time (ISO 8601, UTC), put at
// its end without reading it. That is where an entry's `at` comes from after a restart of the server.

/** The member of a line of out.jsonl that says when the agent wrote it. */
export const STAMP = '_at'

export const OUT_FILTER = String.raw`
const fs = require("node:fs")
const path = require("node:path")
const crypto = require("node:crypto")
const dir = process.argv[1]
const pictures = path.join(dir, "pictures")
const out = fs.openSync(path.join(dir, "out.jsonl"), "a")
const EXT = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" }

function keep(block) {
  const bytes = Buffer.from(block.data, "base64")
  const name = crypto.createHash("sha256").update(bytes).digest("hex") + "." + (EXT[block.mimeType] || "bin")
  const file = path.join(pictures, name)
  if (!fs.existsSync(file)) {
    fs.mkdirSync(pictures, { recursive: true })
    fs.writeFileSync(file + ".part", bytes)
    fs.renameSync(file + ".part", file)
  }
  block.data = ""
  block.uri = "file://" + file
  block._meta = Object.assign({}, block._meta, { argus: { bytes: bytes.length } })
}

function walk(value) {
  if (Array.isArray(value)) {
    for (const item of value) walk(item)
  } else if (value !== null && typeof value === "object") {
    if (value.type === "image" && typeof value.data === "string" && value.data !== "") keep(value)
    else for (const key of Object.keys(value)) walk(value[key])
  }
}

function slim(line) {
  if (!line.includes("session/update")) return line
  const message = JSON.parse(line)
  const update = message && message.params && message.params.update
  if (message.method !== "session/update" || !update || typeof update !== "object") return line
  delete update.rawOutput
  const claude = update._meta && update._meta.claudeCode
  if (claude && typeof claude === "object") delete claude.toolResponse
  walk(update)
  return JSON.stringify(message)
}

function pass(line) {
  let written = line
  try {
    written = slim(line)
  } catch {
    written = line
  }
  if (written.length > 2 && written.startsWith("{") && written.endsWith("}"))
    written = written.slice(0, -1) + ",\"${STAMP}\":\"" + new Date().toISOString() + "\"}"
  const bytes = Buffer.from(written + "\n")
  fs.writeSync(out, bytes)
  for (let at = 0; at < bytes.length; ) {
    try {
      at += fs.writeSync(1, bytes, at)
    } catch (err) {
      if (err.code !== "EAGAIN") throw err
    }
  }
}

// A line of several MB comes in many chunks: they wait as they are, joined once the line ends.
let parts = []
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  let from = 0
  for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", from)) {
    parts.push(chunk.slice(from, end))
    pass(parts.join(""))
    parts = []
    from = end + 1
  }
  if (from < chunk.length) parts.push(chunk.slice(from))
})
process.stdin.on("end", () => {
  if (parts.length > 0) pass(parts.join(""))
})
`
