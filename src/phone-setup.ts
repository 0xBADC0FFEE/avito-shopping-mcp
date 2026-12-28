import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { Page } from "playwright";

import { AVITO_ORIGIN } from "./avito-api.js";
import { isBlockPageTitle } from "./block-detection.js";
import { SerialQueue } from "./serial-queue.js";

// Only the temporary setup page is shared. The phone uses an existing, authenticated
// remote browser on the same host (e.g. T3 preview). Never listen on the LAN.
export const PHONE_VIEWPORT = { width: 520, height: 760 };

async function onCheck(page: Page): Promise<boolean> {
  if (page.isClosed()) return false;
  const title = await page.title().catch(() => "");
  return isBlockPageTitle(title) && new URL(page.url()).origin === AVITO_ORIGIN;
}

export async function openPhoneView(page: Page) {
  const key = randomBytes(32).toString("hex");
  const queue = new SerialQueue();
  let origin = "";
  let closed = false;
  const server = createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy",
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; connect-src 'self'; img-src blob:; script-src 'self'; style-src 'unsafe-inline'");
    const deny = (code: number) => res.writeHead(code).end();
    if (closed || "http://" + req.headers.host !== origin) return deny(403);
    if (req.method === "GET" && req.url === "/") {
      return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(HTML);
    }
    if (req.method === "GET" && req.url === "/view.js") {
      return res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }).end(SCRIPT);
    }
    if (req.method !== "POST" || req.headers.origin !== origin || req.headers.authorization !== "Bearer " + key) {
      return deny(403);
    }
    const input = /^\/(down|move|up|scroll)\/(\d{1,3})\/(\d{1,3})$/.exec(req.url ?? "");
    if (!input && req.url !== "/frame") return deny(404);
    void queue.run(async () => {
      if (closed || !(await onCheck(page))) return deny(409);
      if (input) {
        const [, kind, xs, ys] = input;
        const x = Number(xs), y = Number(ys);
        if (x >= PHONE_VIEWPORT.width || y >= PHONE_VIEWPORT.height) return deny(400);
        if (kind === "scroll") {
          await page.mouse.wheel(0, y - 300);
        } else {
          await page.mouse.move(x, y);
          if (kind === "down") await page.mouse.down();
          if (kind === "up") await page.mouse.up();
        }
        return res.writeHead(204).end();
      }
      const frame = await page.screenshot({ type: "jpeg", quality: 83, timeout: 2500 });
      // Never return an image of the destination after successful navigation.
      if (closed || !(await onCheck(page))) return deny(409);
      res.writeHead(200, { "Content-Type": "image/jpeg" }).end(frame);
    }).catch(() => deny(503));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not start local setup view.");
  origin = "http://127.0.0.1:" + address.port;
  return {
    // The secret stays in the fragment, outside request URLs and server logs.
    url: origin + "/#" + key,
    close() {
      closed = true;
      server.close();
      server.closeAllConnections();
    },
  };
}

const HTML = `<!doctype html><html lang="ru"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Проверка Avito для MCP</title>
<style>
body{margin:0;text-align:center;background:#f3f5f7;color:#202833;font:15px system-ui}
nav{display:flex;align-items:center;justify-content:center;gap:8px;height:48px}
button{font:inherit;padding:5px 12px;background:white;border:1px solid #bac5d2;border-radius:8px;cursor:pointer}
img{display:block;margin:auto;width:min(100%,(100dvh - 50px)*${PHONE_VIEWPORT.width}/${PHONE_VIEWPORT.height});touch-action:none;user-select:none}
</style>
<nav><span id="state">Подключение к окну Avito…</span>
<button id="up" aria-label="Выше">↑</button><button id="down" aria-label="Ниже">↓</button></nav>
<img draggable="false" alt=""><script src="/view.js"></script></html>`;

const SCRIPT = `
const key = location.hash.slice(1);
history.replaceState(null, "", "/");
const image = document.querySelector("img"), state = document.querySelector("#state");
const send = path => fetch("/" + path, {method:"POST", headers:{Authorization:"Bearer " + key}});
let held = false, lastMove = 0, pending = Promise.resolve();
function input(path) {
  pending = pending.then(() => send(path)).catch(() => {});
}
function pointer(kind, event) {
  const r = image.getBoundingClientRect();
  const w = image.naturalWidth, h = image.naturalHeight;
  if (!w || !h || !r.width || !r.height) return;
  const x = Math.min(w-1, Math.max(0, Math.floor((event.clientX-r.left)*w/r.width)));
  const y = Math.min(h-1, Math.max(0, Math.floor((event.clientY-r.top)*h/r.height)));
  input(kind + "/" + x + "/" + y);
}
image.onpointerdown = e => {
  if (!e.isPrimary) return;
  image.setPointerCapture(e.pointerId);
  held = true;
  pointer("down", e);
};
image.onpointermove = e => {
  if (!held || !e.isPrimary || Date.now()-lastMove < 24) return;
  lastMove = Date.now();
  pointer("move", e);
};
image.onpointerup = image.onpointercancel = e => {
  if (!held || !e.isPrimary) return;
  held = false;
  pointer("up", e);
};
document.querySelector("#up").onclick = () => input("scroll/0/70");
document.querySelector("#down").onclick = () => input("scroll/0/530");
async function refresh() {
  try {
    const r = await send("frame");
    if (r.status === 403) {state.textContent = "Откройте ссылку из setup"; return;}
    if (r.ok) {
      const url = URL.createObjectURL(await r.blob());
      if (image.src) URL.revokeObjectURL(image.src);
      image.src = url;
      state.textContent = "Пройдите проверку Avito";
    } else {
      image.removeAttribute("src");
      state.textContent = "Ожидаем ответ Avito…";
    }
    setTimeout(refresh, held ? 100 : 330);
  } catch {
    image.removeAttribute("src");
    state.textContent = "Показ окна завершён. Вернитесь в чат";
  }
}
refresh();`;
