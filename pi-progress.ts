// Pi 1.11 sends compaction_start/end. pi-acp 0.5.0 only understands auto_compaction_start/end.
// Observe the one RPC child of a managed adapter without changing Pi, its settings, stdio or deadlines.
// Like the output filter, this runs on the agent machine. Only fixed event names leave the adapter.
// Never forward an RPC body (it may contain a summary, a tool result, credentials or a provider error).
const monitor = String.raw`
import { subscribe } from "node:diagnostics_channel"
import { createInterface } from "node:readline"

function emit(event) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "_argus/pi", params: { event } }) + "\n")
}

subscribe("child_process", ({ process: child }) => {
  child.once("spawn", () => {
    const args = child.spawnargs
    if (!child.stdout || args[1] !== "--mode" || args[2] !== "rpc" || !/(^|\/)pi$/.test(args[0])) return
    // Let the adapter attach its own reader first.
    setImmediate(() => {
      if (child.stdout.destroyed || !child.stdout.listenerCount("data")) return
      const reader = createInterface({ input: child.stdout })
      reader.on("error", () => reader.close())
      reader.on("line", line => {
        if (!/^\{(?:"id":"[^"]+",)?"type":"(compaction_start|compaction_end|agent_settled|response|extension_ui_request)"/.test(line)) return
        let e
        try { e = JSON.parse(line) } catch { return }
        if (e.type === "extension_ui_request" && e.method === "setStatus" && e.statusKey === "argus.summary") {
          if (e.statusText === "ready") emit("summary_ready")
          if (e.statusText === "rejected") emit("summary_rejected")
        }
        if (e.type === "compaction_start") emit(e.reason === "manual" ? "manual" : "auto")
        if (e.type === "compaction_end") emit(e.aborted ? "cancelled" : e.result ? "completed" : "failed")
        if (e.type === "agent_settled") emit(e.aborted ? "aborted" : "settled")
        if (e.type === "response" && e.command === "prompt" && e.success === false) emit("rejected")
      })
      child.once("exit", () => emit("exited"))
    })
  })
})
`

export const piProgress = 'data:text/javascript;base64,' + Buffer.from(monitor).toString('base64')
