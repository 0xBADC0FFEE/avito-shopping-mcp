import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AvitoBrowserSession, RATE_LIMIT_BACKOFF_MINUTES } from "../src/browser-session.js";
import type { RuntimeConfig } from "../src/config.js";
import { SessionStore } from "../src/session-store.js";
import type { PersistedSession } from "../src/session-store.js";
import { textFixture } from "./fixture.js";

const MS_PER_MINUTE = 60_000;
const PROBE_URL = "https://www.avito.ru/web/1/slocations?limit=1&q=x";

const avito = vi.hoisted(() => ({
  evaluate: vi.fn(),
  goto: vi.fn(async () => null),
  title: vi.fn(async () => "Авито"),
  waitForFunction: vi.fn(async () => undefined),
  newContext: vi.fn(),
  closeContext: vi.fn(async () => undefined),
  waitForLoadState: vi.fn(async () => undefined),
}));

vi.mock("playwright", () => {
  const page = {
    goto: avito.goto,
    title: avito.title,
    waitForTimeout: async () => undefined,
    waitForLoadState: avito.waitForLoadState,
    waitForFunction: avito.waitForFunction,
    url: () => "https://www.avito.ru/",
    isClosed: () => false,
    evaluate: avito.evaluate,
  };
  const context = {
    newPage: async () => page,
    close: avito.closeContext,
    storageState: async () => ({ cookies: [], origins: [] }),
  };
  const browser = {
    newContext: avito.newContext.mockResolvedValue(context),
    close: async () => undefined,
    isConnected: () => true,
    on: () => browser,
  };
  return { chromium: { launch: async () => browser }, errors: { TimeoutError: Error } };
});

function storedSession(createdAt: Date): PersistedSession {
  return {
    schemaVersion: 1,
    createdAt: createdAt.toISOString(),
    browserChannel: "chrome",
    userAgent: "test",
    storageState: { cookies: [], origins: [] },
  };
}

describe("AvitoBrowserSession rate-limit backoff", () => {
  let stateDir: string;
  let store: SessionStore;
  let session: AvitoBrowserSession;
  let config: RuntimeConfig;

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), "avito-mcp-"));
    config = {
      browserChannel: "chrome",
      stateDir,
      stateFile: join(stateDir, "session.json"),
      requestTimeoutMs: 1_000,
      minimumRequestIntervalMs: 1,
      idleTimeoutMs: MS_PER_MINUTE,
      navigationTimeoutMs: 1_000,
    };
    store = new SessionStore(config.stateFile);
    await store.save(storedSession(new Date(Date.now() - MS_PER_MINUTE)));
    session = new AvitoBrowserSession(config);
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.clearAllMocks();
    avito.title.mockReset();
    avito.evaluate.mockReset();
    avito.evaluate.mockResolvedValueOnce({ status: 429, text: textFixture("block-403-too-many-requests.json"), url: PROBE_URL });
  });

  afterEach(async () => {
    await session.close();
    vi.restoreAllMocks();
    await rm(stateDir, { recursive: true, force: true });
  });

  it("fails fast after a rate limit without contacting Avito", async () => {
    await expect(session.requestJson(PROBE_URL)).rejects.toMatchObject({ code: "AVITO_RATE_LIMITED" });

    await expect(session.requestJson(PROBE_URL)).rejects.toMatchObject({
      code: "AVITO_RATE_LIMITED",
      message: expect.stringContaining(`${RATE_LIMIT_BACKOFF_MINUTES} more minutes`),
    });
    expect(avito.evaluate).toHaveBeenCalledTimes(1);
  });

  it("waits for a transient browser check before the first request without reloading", async () => {
    avito.title.mockResolvedValueOnce("Доступ ограничен: проверка безопасности").mockResolvedValueOnce("Авито");
    avito.evaluate.mockReset().mockResolvedValueOnce({ status: 200, text: "{}", url: PROBE_URL });
    await expect(session.requestJson(PROBE_URL)).resolves.toEqual({});
    expect(avito.waitForFunction).toHaveBeenCalledOnce();
    expect(avito.goto).toHaveBeenCalledOnce();
    expect(avito.evaluate).toHaveBeenCalledOnce();
  });

  it("does not treat a blank page as a confirmed rate limit", async () => {
    avito.title.mockResolvedValueOnce("").mockResolvedValueOnce("");
    await expect(session.requestJson(PROBE_URL)).rejects.toMatchObject({ code: "REQUEST_FAILED" });
    expect(avito.evaluate).not.toHaveBeenCalled();
    avito.evaluate.mockReset().mockResolvedValueOnce({ status: 200, text: "{}", url: PROBE_URL });
    await expect(session.requestJson(PROBE_URL)).resolves.toEqual({});
  });

  it.each(["<html>private</html>", "{}", "null", '{"status":"bad"}'])(
    "keeps the previous session when a 200 probe returns an invalid catalog (%#)",
    async (body) => {
      const previous = await store.load();
      avito.evaluate.mockReset().mockResolvedValueOnce({ status: 200, text: body, url: PROBE_URL });
      await expect(session.setup(1_000)).rejects.toMatchObject({ code: "AVITO_RESPONSE_INVALID" });
      expect(await store.load()).toEqual(previous);
    },
  );

  it("saves a session when a search returns a valid empty catalog", async () => {
    avito.evaluate.mockReset()
      .mockResolvedValueOnce({ status: 200, text: '{"totalCount":0,"catalog":{"items":[]}}', url: PROBE_URL })
      .mockResolvedValueOnce("updated");
    await expect(session.setup(1_000)).resolves.toMatchObject({ stored: true });
    expect((await store.load()).userAgent).toBe("updated");
  });

  it.each([true, false])("handles a check appearing after a reload (phone mode %s)", async (phoneSetup) => {
    config.phoneSetup = phoneSetup;
    avito.title
      .mockResolvedValueOnce("Авито")
      .mockResolvedValueOnce("")
      .mockResolvedValueOnce("Доступ ограничен: проблема с IP")
      .mockResolvedValueOnce("Доступ ограничен: проблема с IP")
      .mockResolvedValueOnce("Авито");
    avito.evaluate.mockReset()
      .mockResolvedValueOnce({ status: 439, text: "", url: PROBE_URL })
      .mockResolvedValueOnce({ status: 200, text: '{"totalCount":0,"catalog":{"items":[]}}', url: PROBE_URL })
      .mockResolvedValueOnce("updated");
    const report = vi.fn();
    await expect(session.setup(1_000, report)).resolves.toMatchObject({ stored: true });
    const links = report.mock.calls.filter(([message]) => message.includes("http://127.0.0.1:"));
    expect(links).toHaveLength(phoneSetup ? 1 : 0);
    expect(avito.goto).toHaveBeenCalledTimes(2);
  });

  it("stops before an API call and backs off if the home page itself requires verification", async () => {
    avito.title.mockResolvedValueOnce("Доступ ограничен: проблема с IP");
    await expect(session.requestJson(PROBE_URL)).rejects.toMatchObject({
      code: "AVITO_RATE_LIMITED",
      message: expect.stringContaining("avito-shopping-mcp setup"),
    });
    await expect(session.requestJson(PROBE_URL)).rejects.toMatchObject({ code: "AVITO_RATE_LIMITED" });
    expect(avito.evaluate).not.toHaveBeenCalled();
    expect(avito.goto).toHaveBeenCalledTimes(1);
    expect(avito.closeContext).toHaveBeenCalledTimes(1);
  });

  it("does not retry the API when a browser check leads to an access restriction", async () => {
    avito.evaluate.mockReset().mockResolvedValueOnce({ status: 439, text: "", url: PROBE_URL });
    avito.title.mockResolvedValueOnce("Авито").mockResolvedValueOnce("Доступ ограничен");
    await expect(session.requestJson(PROBE_URL)).rejects.toMatchObject({ code: "AVITO_RATE_LIMITED" });
    expect(avito.evaluate).toHaveBeenCalledTimes(1);
  });

  it("does not retry a request interrupted by navigation to an access check", async () => {
    avito.evaluate.mockReset().mockRejectedValueOnce(new Error("Execution context was destroyed"));
    avito.title.mockResolvedValueOnce("Авито").mockResolvedValueOnce("Доступ ограничен");
    await expect(session.requestJson(PROBE_URL)).rejects.toMatchObject({ code: "AVITO_RATE_LIMITED" });
    expect(avito.evaluate).toHaveBeenCalledTimes(1);
  });

  it("reuses a live context only until another setup saves a new session", async () => {
    avito.evaluate.mockReset().mockResolvedValue({ status: 200, text: "{}", url: PROBE_URL });
    await session.requestJson(PROBE_URL);
    await session.requestJson(PROBE_URL);
    expect(avito.newContext).toHaveBeenCalledTimes(1);

    await store.save({ ...storedSession(new Date()), userAgent: "new session" });
    await expect(session.requestJson(PROBE_URL)).resolves.toEqual({});
    expect(avito.closeContext).toHaveBeenCalledTimes(1);
    expect(avito.newContext).toHaveBeenCalledTimes(2);
    expect(avito.newContext).toHaveBeenLastCalledWith(expect.objectContaining({ userAgent: "new session" }));
    expect(avito.evaluate).toHaveBeenCalledTimes(3);
  });

  it("uses a replacement session even if the backoff expired before the next call", async () => {
    await expect(session.requestJson(PROBE_URL)).rejects.toMatchObject({ code: "AVITO_RATE_LIMITED" });
    await store.save({ ...storedSession(new Date(Date.now() + 1)), userAgent: "new session" });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + RATE_LIMIT_BACKOFF_MINUTES * MS_PER_MINUTE);
    avito.evaluate.mockResolvedValueOnce({ status: 200, text: "{}", url: PROBE_URL });

    await expect(session.requestJson(PROBE_URL)).resolves.toEqual({});
    expect(avito.newContext).toHaveBeenLastCalledWith(expect.objectContaining({ userAgent: "new session" }));
    expect(avito.evaluate).toHaveBeenCalledTimes(2);
  });

  it("reports a browser-side failure as a failed request with its reason", async () => {
    avito.evaluate.mockReset();
    avito.evaluate.mockRejectedValueOnce(new Error("page.evaluate: Target page, context or browser has been closed\nCall log: …"));

    await expect(session.requestJson(PROBE_URL)).rejects.toMatchObject({
      code: "REQUEST_FAILED",
      message: "Avito request failed: page.evaluate: Target page, context or browser has been closed",
    });
  });

  it("retries once after the page navigates away mid-request", async () => {
    avito.evaluate.mockReset();
    avito.evaluate
      .mockRejectedValueOnce(new Error("page.evaluate: Execution context was destroyed, most likely because of a navigation"))
      .mockResolvedValueOnce({ status: 200, text: "{}", url: PROBE_URL });

    await expect(session.requestJson(PROBE_URL)).resolves.toEqual({});
    expect(avito.evaluate).toHaveBeenCalledTimes(2);
    expect(avito.waitForLoadState).toHaveBeenCalledWith("load", expect.anything());
  });

  it("waits for the home page network to go idle before the first request", async () => {
    avito.evaluate.mockReset();
    avito.waitForLoadState.mockRejectedValueOnce(new Error("Timeout exceeded"));
    avito.evaluate.mockResolvedValueOnce({ status: 200, text: "{}", url: PROBE_URL });

    await expect(session.requestJson(PROBE_URL)).resolves.toEqual({});
    expect(avito.waitForLoadState).toHaveBeenCalledWith("networkidle", expect.anything());
  });

  it("resumes once a newer session is stored", async () => {
    await expect(session.requestJson(PROBE_URL)).rejects.toMatchObject({ code: "AVITO_RATE_LIMITED" });
    await store.save(storedSession(new Date(Date.now() + 1)));
    avito.evaluate.mockResolvedValueOnce({ status: 200, text: "{}", url: PROBE_URL });

    await expect(session.requestJson(PROBE_URL)).resolves.toEqual({});
  });
});
