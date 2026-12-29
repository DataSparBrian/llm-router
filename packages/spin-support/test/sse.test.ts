import { describe, expect, it, vi } from "vitest";
import { isEventStream, watchSse, type WatchOptions } from "../src/sse.ts";
import { BREAK, HANG, readText, scripted, type Step } from "../src/testing.ts";

const ERROR_EVENT = 'data: {"error":{"code":"TEST_ERROR"}}\n\n';
const UPSTREAM_ERROR = 'data: {"error":{"message":"PROVIDER-DETAIL"}}\n\n';

function watch(
  steps: Step[],
  idleMs = 1000,
  upstreamErrorEvent: WatchOptions["upstreamErrorEvent"] = "replace",
) {
  const upstream = scripted(steps);
  const onEnd = vi.fn();
  const stream = watchSse(upstream.stream, {
    idleMs,
    errorEvent: ERROR_EVENT,
    upstreamErrorEvent,
    onEnd,
  });
  return { stream, upstream: upstream.state, onEnd };
}

describe("isEventStream", () => {
  it("matches the media type with or without parameters, in any case", () => {
    expect(isEventStream("text/event-stream")).toBe(true);
    expect(isEventStream("Text/Event-Stream; charset=utf-8")).toBe(true);
    expect(isEventStream("application/json")).toBe(false);
    expect(isEventStream("text/event-streamx")).toBe(false);
    expect(isEventStream(null)).toBe(false);
  });
});

describe("watchSse", () => {
  it("relays events unchanged and ends cleanly after [DONE]", async () => {
    const chunks = ['data: {"a":1}\n\n', 'data: {"b":"é"}\n\n', "data: [DONE]\n\n"];
    const { stream, onEnd } = watch(chunks);
    expect(await readText(stream)).toBe(chunks.join(""));
    expect(onEnd).toHaveBeenCalledExactlyOnceWith("completed");
  });

  it("keeps a multibyte character split across chunks intact", async () => {
    const bytes = new TextEncoder().encode('data: {"c":"é"}\n\ndata: [DONE]\n\n');
    const split = bytes.indexOf(0xc3) + 1;
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, split));
        controller.enqueue(bytes.slice(split));
        controller.close();
      },
    });
    const output = new Uint8Array(
      await new Response(
        watchSse(source, { idleMs: 1000, errorEvent: ERROR_EVENT, upstreamErrorEvent: "replace" }),
      ).arrayBuffer(),
    );
    expect(output).toEqual(bytes);
  });

  it("reassembles events split across chunks, including [DONE]", async () => {
    const { stream, onEnd } = watch(['data: {"a"', ":1}\n", "\ndata: [DO", "NE]\n\n"]);
    expect(await readText(stream)).toBe('data: {"a":1}\n\ndata: [DONE]\n\n');
    expect(onEnd).toHaveBeenCalledWith("completed");
  });

  it("accepts [DONE] without the optional space and with CRLF line endings", async () => {
    const { stream, onEnd } = watch(["data: 1\r\n\r\n", "data:[DONE]\r\n\r\n"]);
    expect(await readText(stream)).toBe("data: 1\r\n\r\ndata:[DONE]\r\n\r\n");
    expect(onEnd).toHaveBeenCalledWith("completed");
  });

  it("accepts a final [DONE] that has no blank line after it", async () => {
    const { stream, onEnd } = watch(["data: 1\n\n", "data: [DONE]"]);
    expect(await readText(stream)).toBe("data: 1\n\ndata: [DONE]");
    expect(onEnd).toHaveBeenCalledWith("completed");
  });

  it("closes at [DONE] even when the upstream keeps its connection open", async () => {
    const { stream, upstream, onEnd } = watch(["data: [DONE]\n\n", HANG], 5000);
    const started = Date.now();
    expect(await readText(stream)).toBe("data: [DONE]\n\n");
    expect(Date.now() - started).toBeLessThan(1000);
    expect(upstream.cancelled).toBe(true);
    expect(onEnd).toHaveBeenCalledWith("completed");
  });

  it("appends the error event when the upstream ends without [DONE]", async () => {
    const { stream, onEnd } = watch(['data: {"a":1}\n\n']);
    expect(await readText(stream)).toBe(`data: {"a":1}\n\n${ERROR_EVENT}`);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith("upstream_error");
  });

  it("does not take [DONE] inside event data for the end marker", async () => {
    const { stream } = watch(['data: {"c":"data: [DONE]"}\n\n']);
    expect(await readText(stream)).toBe(`data: {"c":"data: [DONE]"}\n\n${ERROR_EVENT}`);
  });

  it("drops a partial event left when the upstream ends", async () => {
    const { stream } = watch(['data: {"a":1}\n\ndata: {"b"']);
    expect(await readText(stream)).toBe(`data: {"a":1}\n\n${ERROR_EVENT}`);
  });

  it("appends the error event when the upstream connection breaks", async () => {
    const { stream, onEnd } = watch(['data: {"a":1}\n\n', BREAK]);
    expect(await readText(stream)).toBe(`data: {"a":1}\n\n${ERROR_EVENT}`);
    expect(onEnd).toHaveBeenCalledWith("upstream_error");
  });

  it("on an idle gap, appends the error event, closes and cancels the upstream", async () => {
    const { stream, upstream, onEnd } = watch(['data: {"a":1}\n\n', HANG], 50);
    const started = Date.now();
    expect(await readText(stream)).toBe(`data: {"a":1}\n\n${ERROR_EVENT}`);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(upstream.cancelled).toBe(true);
    expect(onEnd).toHaveBeenCalledWith("upstream_error");
  });

  it("does not time out while chunks keep arriving within the idle limit", async () => {
    const steps: Step[] = ["data: 1\n\n", 20, "data: 2\n\n", 20, "data: [DONE]\n\n"];
    const { stream, onEnd } = watch(steps, 400);
    expect(await readText(stream)).toBe("data: 1\n\ndata: 2\n\ndata: [DONE]\n\n");
    expect(onEnd).toHaveBeenCalledWith("completed");
  });

  it("cancels the upstream when the client goes away", async () => {
    const { stream, upstream, onEnd } = watch(["data: 1\n\n", HANG]);
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel();
    expect(upstream.cancelled).toBe(true);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith("client_cancelled");
  });

  it("awaits onEnd after the last event is enqueued and before the stream closes", async () => {
    const upstream = scripted(["data: 1\n\n", "data: [DONE]\n\n"]);
    const order: string[] = [];
    const stream = watchSse(upstream.stream, {
      idleMs: 1000,
      errorEvent: ERROR_EVENT,
      upstreamErrorEvent: "replace",
      onEnd: async () => {
        order.push("onEnd started");
        await new Promise((resolve) => setTimeout(resolve, 30));
        order.push("onEnd finished");
      },
    });
    const text = await readText(stream);
    order.push("closed");
    expect(text).toBe("data: 1\n\ndata: [DONE]\n\n");
    expect(order).toEqual(["onEnd started", "onEnd finished", "closed"]);
  });

  it("drops the events keepEvent refuses and relays the rest", async () => {
    const upstream = scripted([
      "data: 1\n\n",
      "data: usage\n\n",
      "data: 2\n\n",
      "data: [DONE]\n\n",
    ]);
    const seen: string[] = [];
    const stream = watchSse(upstream.stream, {
      idleMs: 1000,
      errorEvent: ERROR_EVENT,
      upstreamErrorEvent: "replace",
      keepEvent: (event) => {
        seen.push(event);
        return event !== "data: usage";
      },
    });
    expect(await readText(stream)).toBe("data: 1\n\ndata: 2\n\ndata: [DONE]\n\n");
    expect(seen).toEqual(["data: 1", "data: usage", "data: 2"]);
  });

  it("closes the stream even when onEnd throws", async () => {
    const upstream = scripted(["data: [DONE]\n\n"]);
    const stream = watchSse(upstream.stream, {
      idleMs: 1000,
      errorEvent: ERROR_EVENT,
      upstreamErrorEvent: "replace",
      onEnd: () => Promise.reject(new Error("settle failed")),
    });
    expect(await readText(stream)).toBe("data: [DONE]\n\n");
  });

  describe("an upstream error event", () => {
    it('with "replace", is not relayed: the stream ends with our own error event', async () => {
      const { stream, onEnd } = watch(["data: 1\n\n", UPSTREAM_ERROR, "data: [DONE]\n\n"]);
      const text = await readText(stream);
      expect(text).toBe(`data: 1\n\n${ERROR_EVENT}`);
      expect(text).not.toContain("PROVIDER-DETAIL");
      expect(onEnd).toHaveBeenCalledExactlyOnceWith("upstream_error");
    });

    it('with "end", is relayed unchanged and ends the stream at once', async () => {
      const { stream, upstream, onEnd } = watch(["data: 1\n\n", UPSTREAM_ERROR, HANG], 5000, "end");
      expect(await readText(stream)).toBe(`data: 1\n\n${UPSTREAM_ERROR}`);
      expect(upstream.cancelled).toBe(true);
      expect(onEnd).toHaveBeenCalledExactlyOnceWith("ended_with_error_event");
    });

    it("is not confused with error text inside event data", async () => {
      const { stream } = watch(['data: {"c":"data: {\\"error\\":1}"}\n\n'], 1000, "end");
      expect(await readText(stream)).toContain(ERROR_EVENT);
    });
  });
});

describe("watchSse with a time limit for the whole stream", () => {
  it("ends a stream that only pings, with the error event", async () => {
    const started = Date.now();
    const pings = Array.from({ length: 50 }, (): Step[] => [10, ": ping\n\n"]).flat();
    const { stream: upstream, state } = scripted(pings);
    const onEnd = vi.fn();
    const stream = watchSse(upstream, {
      idleMs: 1000,
      remainingMs: () => 100 - (Date.now() - started),
      errorEvent: ERROR_EVENT,
      upstreamErrorEvent: "end",
      onEnd,
    });
    const text = await readText(stream);
    expect(Date.now() - started).toBeLessThan(400);
    expect(text.endsWith(ERROR_EVENT)).toBe(true);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith("upstream_error");
    expect(state.cancelled).toBe(true);
  });

  it("goes on from what another reader already took", async () => {
    const reader = scripted(["data: 2\n\n", "data: [DONE]\n\n"]).stream.getReader();
    const held = [
      new TextEncoder().encode("data: 1\n\nda"),
      new TextEncoder().encode("ta: 1b\n\n"),
    ];
    const stream = watchSse(
      { reader, held },
      { idleMs: 1000, errorEvent: ERROR_EVENT, upstreamErrorEvent: "end" },
    );
    expect(await readText(stream)).toBe("data: 1\n\ndata: 1b\n\ndata: 2\n\ndata: [DONE]\n\n");
  });
});
