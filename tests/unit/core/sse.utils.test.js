import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";

vi.mock("../../../core/middlewares/error.middleware.js", () => ({
  errorHandler: vi.fn((err, req, res) =>
    res.status(502).json({ success: false, error: { key: err.message } }),
  ),
}));

const { createSseReply, wantsEventStream } = await import(
  "../../../core/utils/sse.utils.js"
);

/** Réponse Express minimale : garde ce qui est écrit. */
function fakeRes() {
  const res = new EventEmitter();
  Object.assign(res, {
    locals: {},
    statusCode: null,
    headers: {},
    body: "",
    json: vi.fn(function (data) {
      this.writableEnded = true;
      this.jsonBody = data;
    }),
    writableEnded: false,
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(headers) {
      Object.assign(this.headers, headers);
    },
    flushHeaders: vi.fn(),
    write(text) {
      this.body += text;
    },
    end() {
      this.writableEnded = true;
    },
  });
  return res;
}

describe("core/utils/sse.utils", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("wantsEventStream lit l'en-tête Accept", () => {
    expect(wantsEventStream({ headers: { accept: "text/event-stream" } })).toBe(true);
    expect(wantsEventStream({ headers: { accept: "application/json" } })).toBe(false);
    expect(wantsEventStream({ headers: {} })).toBe(false);
  });

  it("sans événement : réponse JSON classique", () => {
    const res = fakeRes();
    const sse = createSseReply({}, res);

    sse.end({ REPLY: "Salut" });

    expect(res.json).toHaveBeenCalledWith({ REPLY: "Salut" });
    expect(res.flushHeaders).not.toHaveBeenCalled();
  });

  it("événements puis done, dans le flux", () => {
    const res = fakeRes();
    const sse = createSseReply({}, res);

    sse.send("delta", { type: "delta", text: "Sal" });
    sse.end({ REPLY: "Salut" });

    expect(res.headers["Content-Type"]).toMatch(/text\/event-stream/);
    expect(res.body).toBe(
      'event: delta\ndata: {"type":"delta","text":"Sal"}\n\n' +
        'event: done\ndata: {"REPLY":"Salut"}\n\n',
    );
    expect(res.writableEnded).toBe(true);
    expect(res.json).not.toHaveBeenCalled();
  });

  it("battement de cœur : ouvre le flux pendant l'attente", () => {
    const res = fakeRes();
    const sse = createSseReply({}, res, { heartbeatMs: 1000 });

    vi.advanceTimersByTime(1000);
    expect(res.body).toBe(": ping\n\n");

    sse.end({ REPLY: "Salut" });
    expect(res.body).toContain("event: done");
    vi.advanceTimersByTime(5000);
    expect(res.body.match(/ping/g)).toHaveLength(1);
  });

  it("erreur avant le flux : confiée à next (code HTTP)", () => {
    const res = fakeRes();
    const next = vi.fn();
    const sse = createSseReply({}, res);
    const err = new Error("AI_UNAVAILABLE");

    sse.fail(err, next);

    expect(next).toHaveBeenCalledWith(err);
  });

  it("erreur après le début du flux : événement error", () => {
    const res = fakeRes();
    const next = vi.fn();
    const sse = createSseReply({}, res);

    sse.send("delta", { type: "delta", text: "Sal" });
    sse.fail(new Error("AI_UNAVAILABLE"), next);

    expect(next).not.toHaveBeenCalled();
    expect(res.body).toContain(
      'event: error\ndata: {"success":false,"error":{"key":"AI_UNAVAILABLE"}}\n\n',
    );
    expect(res.writableEnded).toBe(true);
  });

  it("client parti : plus rien n'est écrit", () => {
    const res = fakeRes();
    const sse = createSseReply({}, res, { heartbeatMs: 1000 });

    res.emit("close");
    sse.send("delta", { type: "delta", text: "x" });
    vi.advanceTimersByTime(3000);

    expect(res.body).toBe("");
  });
});
