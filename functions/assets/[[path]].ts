interface AssetsEnv {
  ASSETS?: {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  };
}

export const onRequest: PagesFunction<AssetsEnv> = async (context) => {
  const method = context.request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return new Response("Method not allowed", {
      status: 405,
      headers: {
        Allow: "GET, HEAD",
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow, noarchive",
      },
    });
  }

  const assetsBinding = context.env?.ASSETS;
  if (!assetsBinding || typeof assetsBinding.fetch !== "function") {
    return context.next();
  }

  const res = await assetsBinding.fetch(context.request);
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  const pathname = new URL(context.request.url).pathname.toLowerCase();

  let hasMimeMismatch = false;
  if (pathname.endsWith(".js") || pathname.endsWith(".mjs")) {
    hasMimeMismatch = !ct.includes("javascript");
  } else if (pathname.endsWith(".css")) {
    hasMimeMismatch = !ct.includes("text/css");
  } else if (pathname.endsWith(".wasm")) {
    hasMimeMismatch = !ct.includes("wasm");
  } else if (pathname.endsWith(".json") || pathname.endsWith(".map")) {
    hasMimeMismatch = !ct.includes("json");
  }

  // Cloudflare Pages falls back to 200 index.html (text/html) when a requested hashed
  // asset is missing on a rolling deployment; never allow HTML or mismatched MIME to be cached on /assets/*.
  if (res.status === 404 || ct.includes("text/html") || hasMimeMismatch) {
    try {
      await res.body?.cancel();
    } catch {}
    return new Response(method === "HEAD" ? null : "Asset not found", {
      status: 404,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow, noarchive",
      },
    });
  }

  const headers = new Headers(res.headers);
  if (res.status === 200 || res.status === 304) {
    headers.set("Cache-Control", "public, max-age=31536000, immutable");
  } else {
    headers.set("Cache-Control", "no-store");
  }
  headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");

  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
};
