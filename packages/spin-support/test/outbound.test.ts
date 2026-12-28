import { describe, expect, it, vi } from "vitest";
import { outboundFetch } from "../src/outbound.ts";

const URL = "http://ledger.test/v1/reservations";

describe("outboundFetch", () => {
  it("lets the event loop turn once before it sends a request with a body", async () => {
    const send = vi.fn(() => Promise.resolve(new Response("ok")));
    const pending = outboundFetch(send)(URL, { method: "POST", body: "{}" });
    await Promise.resolve(); // microtasks alone are not a turn
    expect(send).not.toHaveBeenCalled();
    expect(await (await pending).text()).toBe("ok");
    expect(send).toHaveBeenCalledExactlyOnceWith(URL, { method: "POST", body: "{}" });
  });

  it("sends a request without a body at once", () => {
    const send = vi.fn(() => Promise.resolve(new Response("ok")));
    void outboundFetch(send)(URL);
    expect(send).toHaveBeenCalledOnce();
  });

  it("passes a failed connection on to the caller", async () => {
    const send = () => Promise.reject(new TypeError("connection refused"));
    await expect(outboundFetch(send)(URL, { method: "POST", body: "{}" })).rejects.toThrow(
      "connection refused",
    );
  });
});
