/**
 * Baileys buffers every event (history, live messages, chat/contact updates) from the first
 * history notification until the full app-state sync finishes, or a 30s timeout. WhatsApp Web
 * paints each history chunk as it lands, so we release the buffer on a short interval instead.
 * Released events keep Baileys' history dedupe; only the cross-event consolidation is lost,
 * and every handler already accepts incremental chat/contact updates.
 */
export const EVENT_BUFFER_PUMP_INTERVAL_MS = 1000;

/**
 * @param {{ isBuffering?: () => boolean, flush?: () => boolean }} ev — Baileys `sock.ev`
 * @param {{ intervalMs?: number, onFlush?: () => void }} [opts]
 * @returns {() => void} stop
 */
export function startEventBufferPump(ev, { intervalMs = EVENT_BUFFER_PUMP_INTERVAL_MS, onFlush = null } = {}) {
  if (!ev || typeof ev.isBuffering !== 'function' || typeof ev.flush !== 'function') {
    return () => {};
  }
  const timer = setInterval(() => {
    try {
      if (ev.isBuffering() && ev.flush()) onFlush?.();
    } catch (_) { /* a failed release is retried on the next tick */ }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
