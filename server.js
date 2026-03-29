#!/usr/bin/env node
"use strict";

const http = require("http");
const https = require("https");
const net = require("net");
const fs = require("fs");
const path = require("path");

const ROOT_DIR = __dirname;
const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 8080);
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const LOG_FILE = path.join(ROOT_DIR, "runtime.log");

const DEFAULT_ALLOWLIST = new Set([
  "api.anthropic.com",
  "api.openai.com",
  "api.deepseek.com",
  "generativelanguage.googleapis.com",
]);
const EXTRA_ALLOWLIST = (process.env.PROXY_ALLOWLIST || "")
  .split(",")
  .map((x) => x.trim())
  .filter(Boolean);
for (const host of EXTRA_ALLOWLIST) DEFAULT_ALLOWLIST.add(host);

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
};
const proxyProbeCache = { key: "", ok: true, ts: 0, msg: "" };
const runtimeLogs = [];
const MAX_LOG_ITEMS = 400;

function pushLog(level, event, details = {}) {
  const item = {
    ts: new Date().toISOString(),
    level,
    event,
    details,
  };
  runtimeLogs.push(item);
  if (runtimeLogs.length > MAX_LOG_ITEMS) runtimeLogs.shift();
  try {
    fs.appendFileSync(LOG_FILE, JSON.stringify(item) + "\n");
  } catch {}
  return item;
}

function readRecentLogs(limit = 80) {
  const n = Math.max(1, Math.min(Number(limit) || 80, 300));
  return runtimeLogs.slice(-n);
}

function getActiveProxyUrl() {
  return (
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    ""
  );
}

function parseProxyEndpoint(proxyUrl) {
  if (!proxyUrl) return null;
  try {
    const u = new URL(proxyUrl);
    const host = u.hostname;
    const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
    if (!host || !port) return null;
    return { host, port };
  } catch {
    return null;
  }
}

function probeTcp(host, port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const finish = (ok, msg = "") => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve({ ok, msg });
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false, "timeout"));
    socket.once("error", (err) => finish(false, err?.code || err?.message || "connect_failed"));
    socket.connect(port, host);
  });
}

async function ensureProxyReachable() {
  const proxyUrl = getActiveProxyUrl();
  if (!proxyUrl) return { ok: true };
  const endpoint = parseProxyEndpoint(proxyUrl);
  if (!endpoint) return { ok: true };

  const cacheKey = `${endpoint.host}:${endpoint.port}`;
  const now = Date.now();
  if (proxyProbeCache.key === cacheKey && now - proxyProbeCache.ts < 5000) {
    return { ok: proxyProbeCache.ok, msg: proxyProbeCache.msg, endpoint: cacheKey, proxyUrl };
  }

  const probe = await probeTcp(endpoint.host, endpoint.port, 900);
  proxyProbeCache.key = cacheKey;
  proxyProbeCache.ok = probe.ok;
  proxyProbeCache.ts = now;
  proxyProbeCache.msg = probe.msg;

  return { ok: probe.ok, msg: probe.msg, endpoint: cacheKey, proxyUrl };
}

function collectErrorCodes(err) {
  const out = [];
  let cur = err;
  let depth = 0;
  while (cur && depth < 5) {
    if (cur.code) out.push(String(cur.code));
    cur = cur.cause;
    depth += 1;
  }
  return out;
}

function findProxyEndpoint(err, fallbackProxyUrl) {
  let cur = err;
  let depth = 0;
  while (cur && depth < 5) {
    if (cur.address && cur.port) return `${cur.address}:${cur.port}`;
    cur = cur.cause;
    depth += 1;
  }
  if (!fallbackProxyUrl) return "";
  try {
    const u = new URL(fallbackProxyUrl);
    return `${u.hostname}:${u.port || (u.protocol === "https:" ? "443" : "80")}`;
  } catch {
    return fallbackProxyUrl.replace(/^https?:\/\//, "");
  }
}

function buildUpstreamErrorPayload(err, targetUrl) {
  const proxyUrl = getActiveProxyUrl();
  const codes = collectErrorCodes(err);
  const codeSet = new Set(codes);
  const endpoint = findProxyEndpoint(err, proxyUrl);
  const rawDetail = err?.message || String(err);

  if (proxyUrl && codeSet.has("ECONNREFUSED")) {
    const message = `本地代理 ${endpoint || proxyUrl} 未启动或不可达`;
    return {
      status: 502,
      payload: {
        error: {
          type: "proxy_unreachable",
          message,
          detail: rawDetail,
        },
        detail: message,
        target: targetUrl.hostname,
        proxy: proxyUrl,
      },
    };
  }

  if (proxyUrl && (codeSet.has("ETIMEDOUT") || codeSet.has("UND_ERR_CONNECT_TIMEOUT"))) {
    const message = `连接本地代理 ${endpoint || proxyUrl} 超时`;
    return {
      status: 504,
      payload: {
        error: {
          type: "proxy_timeout",
          message,
          detail: rawDetail,
        },
        detail: message,
        target: targetUrl.hostname,
        proxy: proxyUrl,
      },
    };
  }

  return {
    status: 502,
    payload: {
      error: {
        type: "upstream_fetch_failed",
        message: "上游服务连接失败",
        detail: rawDetail,
      },
      detail: rawDetail,
      target: targetUrl.hostname,
      proxy: proxyUrl || undefined,
    },
  };
}

async function fetchDirectFallback(targetUrl, requestInit) {
  const urlObj = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  const transport = urlObj.protocol === "http:" ? http : https;
  const headers = { ...(requestInit?.headers || {}) };
  const body = requestInit?.body;

  if (body != null && !("content-length" in Object.fromEntries(Object.keys(headers).map((k) => [String(k).toLowerCase(), true])))) {
    headers["content-length"] = Buffer.byteLength(typeof body === "string" ? body : String(body));
  }

  return new Promise((resolve, reject) => {
    const req = transport.request(
      urlObj,
      {
        method: requestInit?.method || "GET",
        headers,
      },
      (upstreamRes) => {
        resolve({
          status: upstreamRes.statusCode || 502,
          headers: {
            get(name) {
              const key = String(name || "").toLowerCase();
              const val = upstreamRes.headers[key];
              return Array.isArray(val) ? val.join(", ") : val || null;
            },
          },
          body: upstreamRes,
        });
      }
    );

    req.on("error", reject);
    req.setTimeout(15000, () => {
      req.destroy(new Error("direct request timeout"));
    });

    if (body != null && requestInit?.method !== "GET" && requestInit?.method !== "HEAD") {
      req.write(body);
    }
    req.end();
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function analyzeRuntimeError(payload) {
  const msg = String(payload?.error || payload?.message || "").toLowerCase();
  const logs = Array.isArray(payload?.logs) ? payload.logs : [];
  const joinedLogs = logs.map((x) => JSON.stringify(x)).join("\n").toLowerCase();
  const text = `${msg}\n${joinedLogs}`;

  const hints = [];
  if (text.includes("proxy_unreachable") || text.includes("econnrefused") || text.includes("proxy")) {
    hints.push("检测到代理链路异常：请确认本地代理已启动且端口正确（例如 127.0.0.1:7890）。");
  }
  if (text.includes("generativelanguage.googleapis.com") && text.includes("fetch failed")) {
    hints.push("Gemini 目标域名连接失败：可能是代理策略拦截、DNS 失败或网络策略限制。");
  }
  if (text.includes("provider") && text.includes("base url")) {
    hints.push("供应商与 Base URL 可能不匹配：建议清空 Base URL 或切换到对应供应商。");
  }
  if (text.includes("401") || text.includes("403") || text.includes("api key")) {
    hints.push("鉴权失败：请检查 Key 是否有效、是否有权限访问当前模型。");
  }
  if (text.includes("404")) {
    hints.push("端点或模型路径可能错误：请确认供应商与模型名称匹配。");
  }
  if (!hints.length) {
    hints.push("未命中已知错误模式，建议查看最近运行日志并反馈完整错误上下文。");
  }
  return {
    summary: hints[0],
    hints,
  };
}

function readRequestBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function normalizeForwardHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== "object") return out;
  for (const [k, v] of Object.entries(headers)) {
    if (v == null) continue;
    const key = String(k).toLowerCase();
    if (
      key === "host" ||
      key === "content-length" ||
      key === "origin" ||
      key === "referer" ||
      key === "connection"
    ) {
      continue;
    }
    out[key] = String(v);
  }
  return out;
}

function isAllowedTarget(targetUrl) {
  if (targetUrl.protocol !== "https:") return false;
  return DEFAULT_ALLOWLIST.has(targetUrl.hostname);
}

function safeResolvePath(urlPath) {
  const cleanPath = decodeURIComponent(urlPath.split("?")[0]);
  const relPath = cleanPath === "/" ? "/index.html" : cleanPath;
  const absPath = path.resolve(ROOT_DIR, `.${relPath}`);
  if (!absPath.startsWith(ROOT_DIR)) return null;
  return absPath;
}

async function serveStatic(req, res) {
  const filePath = safeResolvePath(req.url || "/");
  if (!filePath) {
    sendJson(res, 403, { error: "Forbidden path" });
    return;
  }
  try {
    const stat = fs.statSync(filePath);
    if (stat.isDirectory()) {
      sendJson(res, 403, { error: "Directory listing is disabled" });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME_TYPES[ext] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": stat.size,
      "Cache-Control": "no-store",
    });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    if ((req.url || "").startsWith("/favicon")) {
      res.writeHead(204);
      res.end();
      return;
    }
    sendJson(res, 404, { error: "File not found" });
  }
}

async function handleProxy(req, res) {
  let raw;
  try {
    raw = await readRequestBody(req);
  } catch (err) {
    sendJson(res, 413, { error: err.message || "Request body read failed" });
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw || "{}");
  } catch {
    sendJson(res, 400, { error: "Invalid JSON payload" });
    return;
  }

  const { url, method = "GET", headers = {}, body = null } = payload || {};
  if (!url || typeof url !== "string") {
    sendJson(res, 400, { error: "`url` is required" });
    return;
  }

  let targetUrl;
  try {
    targetUrl = new URL(url);
  } catch {
    sendJson(res, 400, { error: "Invalid target URL" });
    return;
  }

  if (!isAllowedTarget(targetUrl)) {
    pushLog("warn", "proxy.blocked_host", { host: targetUrl.hostname, url });
    sendJson(res, 403, {
      error: "Blocked target host",
      host: targetUrl.hostname,
      hint: "Use PROXY_ALLOWLIST to add trusted hosts.",
    });
    return;
  }

  const proxyCheck = await ensureProxyReachable();
  if (!proxyCheck.ok) {
    const proxyHint = `本地代理 ${proxyCheck.endpoint || proxyCheck.proxyUrl} 未启动或不可达`;
    pushLog("error", "proxy.unreachable", {
      target: targetUrl.hostname,
      proxy: proxyCheck.proxyUrl || "",
      reason: proxyCheck.msg || "unknown",
    });
    sendJson(res, 502, {
      error: {
        type: "proxy_unreachable",
        message: proxyHint,
        detail: `连接失败: ${proxyCheck.msg || "unknown"}`,
      },
      detail: proxyHint,
      target: targetUrl.hostname,
      proxy: proxyCheck.proxyUrl || "",
    });
    return;
  }

  const upperMethod = String(method || "GET").toUpperCase();
  const requestInit = {
    method: upperMethod,
    headers: normalizeForwardHeaders(headers),
  };
  if (upperMethod !== "GET" && upperMethod !== "HEAD") {
    requestInit.body = typeof body === "string" ? body : body == null ? undefined : JSON.stringify(body);
  }

  let upstream;
  try {
    upstream = await fetch(targetUrl, requestInit);
  } catch (err) {
    pushLog("error", "proxy.fetch_failed", {
      target: targetUrl.hostname,
      detail: err?.message || String(err),
      via: "proxy",
    });
    // 若启用了系统代理，代理失败时再尝试一次直连，避免单点代理故障导致不可用
    if (getActiveProxyUrl()) {
      try {
        upstream = await fetchDirectFallback(targetUrl, requestInit);
        pushLog("warn", "proxy.direct_fallback_ok", {
          target: targetUrl.hostname,
        });
      } catch (err2) {
        const mapped = buildUpstreamErrorPayload(err, targetUrl);
        mapped.payload.direct_fallback = {
          attempted: true,
          error: err2?.message || String(err2),
        };
        pushLog("error", "proxy.direct_fallback_failed", {
          target: targetUrl.hostname,
          detail: err2?.message || String(err2),
        });
        sendJson(res, mapped.status, mapped.payload);
        return;
      }
    } else {
      const mapped = buildUpstreamErrorPayload(err, targetUrl);
      sendJson(res, mapped.status, mapped.payload);
      return;
    }
  }

  const outHeaders = {
    "Cache-Control": "no-store",
    "X-Proxy-Target": targetUrl.hostname,
  };
  const ct = upstream.headers.get("content-type");
  const cc = upstream.headers.get("cache-control");
  if (ct) outHeaders["Content-Type"] = ct;
  if (cc) outHeaders["X-Upstream-Cache-Control"] = cc;
  if (getActiveProxyUrl()) outHeaders["X-Proxy-Fallback"] = "direct-if-needed";
  pushLog("info", "proxy.upstream_response", {
    target: targetUrl.hostname,
    status: upstream.status,
    method: upperMethod,
  });

  res.writeHead(upstream.status, outHeaders);
  if (!upstream.body) {
    res.end();
    return;
  }
  for await (const chunk of upstream.body) {
    res.write(Buffer.from(chunk));
  }
  res.end();
}

const server = http.createServer(async (req, res) => {
  try {
    const url = req.url || "/";
    if (req.method === "GET" && url.startsWith("/api/logs/recent")) {
      const query = new URL(url, `http://${HOST}:${PORT}`);
      const limit = Number(query.searchParams.get("limit") || 80);
      sendJson(res, 200, { logs: readRecentLogs(limit) });
      return;
    }
    if (req.method === "POST" && url === "/api/logs/analyze") {
      const raw = await readRequestBody(req, 512 * 1024);
      let payload = {};
      try {
        payload = JSON.parse(raw || "{}");
      } catch {
        sendJson(res, 400, { error: "Invalid JSON payload" });
        return;
      }
      const merged = {
        ...payload,
        logs: payload.logs || readRecentLogs(120),
      };
      const analysis = analyzeRuntimeError(merged);
      pushLog("info", "logs.analyze", { summary: analysis.summary });
      sendJson(res, 200, analysis);
      return;
    }
    if (req.method === "POST" && url === "/api/proxy") {
      await handleProxy(req, res);
      return;
    }
    if (req.method === "GET" || req.method === "HEAD") {
      await serveStatic(req, res);
      return;
    }
    sendJson(res, 405, { error: "Method not allowed" });
  } catch (err) {
    sendJson(res, 500, { error: "Server error", detail: err.message || String(err) });
  }
});

server.listen(PORT, HOST, () => {
  pushLog("info", "server.start", { host: HOST, port: PORT, proxy: getActiveProxyUrl() || "" });
  console.log(`Design Master server running at http://${HOST}:${PORT}`);
  console.log(`Proxy allowlist: ${Array.from(DEFAULT_ALLOWLIST).join(", ")}`);
});
