import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openPhoneView } from "../src/phone-setup.js";

describe("manual access check", () => {
  let view: Awaited<ReturnType<typeof openPhoneView>>;
  const mouse = { move: vi.fn(), up: vi.fn(), down: vi.fn(), wheel: vi.fn() };
  const page = { url: vi.fn(), title: vi.fn(), screenshot: vi.fn(), isClosed: () => false, mouse };
  let origin: string;
  let headers: Record<string, string>;
  const post = (path: string, extra = {}) => fetch(origin + path, { method: "POST", headers: { ...headers, ...extra } });

  beforeEach(async () => {
    vi.clearAllMocks();
    page.url.mockReturnValue("https://www.avito.ru/");
    page.title.mockResolvedValue("Доступ ограничен: проблема с IP");
    page.screenshot.mockResolvedValue(Buffer.from("test frame"));
    view = await openPhoneView(page as unknown as Page);
    const url = new URL(view.url);
    origin = url.origin;
    headers = { origin, authorization: "Bearer " + url.hash.slice(1) };
  });
  afterEach(() => view.close());

  it("binds only to loopback and requires both a secret and matching Origin", async () => {
    expect(new URL(view.url).hostname).toBe("127.0.0.1");
    expect((await post("/frame", { authorization: "" })).status).toBe(403);
    expect((await post("/frame", { origin: "https://example.com" })).status).toBe(403);
    expect(page.screenshot).not.toHaveBeenCalled();
    expect(await (await post("/frame")).text()).toBe("test frame");
    expect(await (await fetch(origin)).text()).not.toContain(new URL(view.url).hash.slice(1));
  });

  it("limits controls to the setup viewport and rejects commands on other pages", async () => {
    expect((await post("/down/520/5")).status).toBe(400);
    expect((await post("/down/12/23")).status).toBe(204);
    expect(mouse.move).toHaveBeenCalledWith(12, 23);
    expect(mouse.down).toHaveBeenCalledOnce();
    page.url.mockReturnValue("https://example.com/");
    expect((await post("/down/5/5")).status).toBe(409);
    page.url.mockReturnValue("https://www.avito.ru/");
    page.title.mockResolvedValue("Авито");
    expect((await post("/down/5/5")).status).toBe(409);
    expect(mouse.down).toHaveBeenCalledOnce();
  });

  it("discards an image if the page changed during capture", async () => {
    page.title.mockResolvedValueOnce("Доступ ограничен").mockResolvedValue("Авито");
    const response = await post("/frame");
    expect(response.status).toBe(409);
    expect(await response.text()).toBe("");
  });
});
