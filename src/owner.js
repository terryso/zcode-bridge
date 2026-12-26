import { executeTask } from "./bridge.js";
import { InteractionControl } from "./interactive.js";
import { listenControl } from "./control-socket.js";
import { errorDocument, EXIT } from "./result.js";

export async function executeOwned(request, store, { env, signal, onEvent }) {
  if (!request.interactive) return executeTask(request, { env, signal, onEvent });
  let close;
  const interaction = new InteractionControl({
    runId: request.runId, timeoutMs: request.interactionTimeoutMs,
    checkpoint: (patch) => {
      // Waiting is a live projection, not a new worker lifecycle state.
      const { sessionId, state: _liveState, ...rest } = patch;
      store.updateStatus(request.runId, { ...rest, ...(sessionId ? { sessionId } : {}) });
    },
    emit: (type, data) => onEvent(type, interaction.sanitize(data)),
  });
  const onAbort = () => interaction.close("stopped");
  const report = (type, data) => {
    // Stream chunks and stderr can contain split answer echoes. In interactive
    // mode record metadata, never raw message bodies or incremental output.
    if (type === "text.delta" || type === "agent.stderr") return;
    if (type === "wire") {
      const { id, method } = data?.message ?? {};
      return onEvent(type, interaction.sanitize({ direction: data.direction, message: { id, method, interactivePayload: "<redacted>" } }));
    }
    onEvent(type, interaction.sanitize(data));
  };
  try {
    close = await listenControl(request.runId, (frame) => interaction.handle(frame));
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return { ...errorDocument(new Error("Stop requested before the task started."), { kind: "stopped", exitCode: EXIT.stopped, runId: request.runId }),
        state: "stopped", resultType: "cancelled" };
    }
    const result = await executeTask(request, { env, signal, onEvent: report, interaction });
    interaction.close("turn-ended");
    return interaction.sanitize({ ...result, ...interaction.result() });
  } catch (error) {
    interaction.close("owner-lost");
    return interaction.sanitize({ ...errorDocument(error, { runId: request.runId }), ...interaction.result() });
  } finally {
    interaction.close();
    signal?.removeEventListener("abort", onAbort);
    await close?.();
  }
}
