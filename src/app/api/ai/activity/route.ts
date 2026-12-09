import { currentActivity, subscribeActivity } from "@/lib/ai/activity";
import type { AiActivity } from "@/lib/ai/provider-options";
import { route } from "@/lib/route";

/** Keeps proxies from closing a quiet stream. */
const HEARTBEAT_MS = 15_000;

/**
 * Who is thinking right now, as Server-Sent Events (jobauto fork): the
 * provider at work, or null, now and after every change. The busy pill on
 * every page follows it (components/ai-thinking.tsx).
 */
export const GET = route(async (request) => {
  const encoder = new TextEncoder();
  let stop = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const heartbeat = setInterval(() => controller.enqueue(encoder.encode(": still here\n\n")), HEARTBEAT_MS);
      const send = (activity: AiActivity | null) => {
        if (!closed) controller.enqueue(encoder.encode(`data: ${JSON.stringify(activity)}\n\n`));
      };
      const unsubscribe = subscribeActivity(send);
      stop = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
        controller.close();
      };
      request.signal.addEventListener("abort", () => stop(), { once: true });
      send(currentActivity());
    },
    cancel() {
      stop();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    },
  });
});
