import { errorBody } from "@llm-router/contracts";
import { describe, expect, it, vi } from "vitest";
import { isEventStream, sseErrorEvent, watchSse } from "../src/stream.ts";
import { BREAK, HANG, readText, scripted } from "./helpers.ts";

const ERROR_EVENT = `data: ${JSON.stringify(errorBody("UPSTREAM_ERROR", "req-12345678"))}\n\n`;

function watch(steps: Parameters<typeof scripted>[0], idleMs = 1000) {
  const upstream = scripted(steps);
  const onEnd = vi.fn();
  const stream = watchSse(upstream.stream, { idleMs, requestId: "req-12345678", onEnd });
  return { stream, upstream: upstream.state, onEnd };
}

describe("sseErrorEvent", () => {
  it("carries the full error object for the request", () => {
    expect(sseErrorEvent("req-12345678")).toBe(ERROR_EVENT);
  });
});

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
  it("passes chunks through byte for byte and ends cleanly after [DONE]", async () => {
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
        watchSse(source, { idleMs: 1000, requestId: "req-12345678" }),
      ).arrayBuffer(),
    );
    expect(output).toEqual(bytes);
  });

  it("recognises [DONE] split across two chunks", async () => {
    const { stream, onEnd } = watch(['data: {"a":1}\n\n', "data: [DO", "NE]\n\n"]);
    expect(await readText(stream)).toBe('data: {"a":1}\n\ndata: [DONE]\n\n');
    expect(onEnd).toHaveBeenCalledWith("completed");
  });

  it("recognises [DONE] without the optional space and with CRLF line endings", async () => {
    const { stream, onEnd } = watch(["data:[DONE]\r\n\r\n"]);
    expect(await readText(stream)).toBe("data:[DONE]\r\n\r\n");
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

  it("closes a partial event before appending the error event", async () => {
    const { stream } = watch(['data: {"a":1}\n\ndata: {"b"']);
    expect(await readText(stream)).toBe(`data: {"a":1}\n\ndata: {"b"\n\n${ERROR_EVENT}`);
  });

  it("appends the error event when the upstream connection breaks", async () => {
    const { stream, onEnd } = watch(['data: {"a":1}\n\n', BREAK]);
    expect(await readText(stream)).toBe(`data: {"a":1}\n\n${ERROR_EVENT}`);
    expect(onEnd).toHaveBeenCalledWith("upstream_error");
  });

  it("on an idle gap, appends the error event, closes and cancels the upstream", async () => {
    const { stream, upstream, onEnd } = watch(['data: {"a":1}\n\n', HANG], 30);
    const started = Date.now();
    expect(await readText(stream)).toBe(`data: {"a":1}\n\n${ERROR_EVENT}`);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(upstream.cancelled).toBe(true);
    expect(onEnd).toHaveBeenCalledWith("upstream_error");
  });

  it("does not time out while chunks keep arriving within the idle limit", async () => {
    const { stream, onEnd } = watch(["data: 1\n\n", 20, "data: 2\n\n", 20, "data: [DONE]\n\n"], 60);
    expect(await readText(stream)).toBe("data: 1\n\ndata: 2\n\ndata: [DONE]\n\n");
    expect(onEnd).toHaveBeenCalledWith("completed");
  });

  it("closes cleanly when the upstream goes idle after [DONE]", async () => {
    const { stream, upstream, onEnd } = watch(["data: [DONE]\n\n", HANG], 30);
    expect(await readText(stream)).toBe("data: [DONE]\n\n");
    expect(upstream.cancelled).toBe(true);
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
});
