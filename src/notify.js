/**
 * Best-effort webhook pings for the shift's lifecycle (started, paused, resumed, alerts, finished).
 * Uses the same Discord/Slack-compatible payload shape as the morning report delivery, and never
 * throws: a broken webhook must not stop the night shift.
 */
export async function postWebhook(url, text, { fetchFn = fetch } = {}) {
  if (!url) return "no webhook configured";
  const body = text.length > 1900 ? `${text.slice(0, 1880)}\n…(truncated)` : text;
  try {
    const response = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: body, text: body }),
      signal: AbortSignal.timeout(10_000)
    });
    return response.ok ? "delivered" : `failed: HTTP ${response.status}`;
  } catch (error) {
    return `failed: ${String(error?.message ?? error).slice(0, 200)}`;
  }
}

/** Format and send one lifecycle ping: `**Swirl night shift** · paused\n<message>`. */
export async function notifyLifecycle(url, project, event, message, options = {}) {
  if (!url) return "no webhook configured";
  const text = `**${project} night shift** · ${event}\n${message}`;
  return postWebhook(url, text, options);
}
