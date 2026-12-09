// 确定性 fetch 打桩：拦截 globalThis.fetch，把上游请求路由到本地 fixture。
// 任何未登记的请求都会返回 599 JSON（而不是真的出网），用例可通过 calls 断言请求体。
export function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
}

export function binaryResponse(bytes, contentType = "application/octet-stream", status = 200) {
  return new Response(bytes, { status, headers: { "content-type": contentType } });
}

/**
 * routes: [{ method, match, respond }]
 *  - method: "GET" | "POST" ...
 *  - match: 字符串前缀，或 (url) => RegExpMatchArray|null
 *  - respond: (ctx) => Response
 */
export function installFetchFixture(routes) {
  const realFetch = globalThis.fetch;
  const calls = [];

  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const method = String(init.method ?? (typeof input === "string" ? "GET" : input.method) ?? "GET").toUpperCase();
    const headers = {};
    for (const [k, v] of Object.entries(init.headers ?? {})) headers[String(k).toLowerCase()] = String(v);
    const call = { url, method, headers, body: init.body };
    calls.push(call);

    for (const route of routes) {
      if (route.method !== method) continue;
      let matched = null;
      if (typeof route.match === "string") {
        if (url.startsWith(route.match)) matched = [];
      } else {
        matched = route.match(url);
      }
      if (matched) return route.respond({ ...call, match: matched });
    }
    return jsonResponse({ error: `unexpected upstream request: ${method} ${url}` }, 599);
  };

  return {
    calls,
    restore() {
      globalThis.fetch = realFetch;
    },
    callsTo(fragment) {
      return calls.filter((c) => c.url.includes(fragment));
    }
  };
}
