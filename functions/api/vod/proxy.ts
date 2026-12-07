import {
  buildForbiddenResponse,
  evaluateSameOriginGuard,
  isAllowedOrigin,
} from "../../_shared/apiGuard";
import {
  buildProxyCorsHeaders,
  handleVodProxyRequest,
  isBlockedSegmentPath,
  validateProxyTargetUrl,
} from "../../_shared/vodProxy";
import {
  canFallbackToVodProxySignature,
  createVodProxySigner,
  getVodProxySigningSecret,
  verifyVodProxySignature,
} from "../../_shared/vodProxySign";

export const onRequestGet: PagesFunction = async (context) => {
  const reqUrl = new URL(context.request.url);
  const manifestOnlyEnforced = true;
  const signingSecret = getVodProxySigningSecret(
    context.env as Record<string, any>
  );
  const preAuth = (context.data as Record<string, any> | undefined)
    ?.vodProxyAuth as { allowedCorsOrigin?: string; verified?: boolean } | undefined;

  if (reqUrl.searchParams.get("sign") === "1") {
    const corsOrigin = preAuth?.verified
      ? preAuth.allowedCorsOrigin || reqUrl.origin
      : (() => {
          const g = evaluateSameOriginGuard(context.request, reqUrl, true);
          return g.allowed ? g.corsOrigin : "";
        })();
    if (!corsOrigin) {
      return buildForbiddenResponse(reqUrl, "guard-forbidden");
    }
    const targetUrl = (reqUrl.searchParams.get("url") || "").trim();
    const validation = validateProxyTargetUrl(targetUrl);
    if ("reason" in validation) {
      return new Response(JSON.stringify({ error: validation.reason }), {
        status: 400,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          ...buildProxyCorsHeaders(corsOrigin),
        },
      });
    }
    if (isBlockedSegmentPath(validation.url.pathname.toLowerCase())) {
      return new Response(JSON.stringify({ error: "Segment proxying disabled" }), {
        status: 403,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Proxy-Reason": "segment-disabled",
          ...buildProxyCorsHeaders(corsOrigin),
        },
      });
    }
    const effectiveMode = "manifest";
    const signer = await createVodProxySigner(signingSecret);
    const signedUrl = signer
      ? await signer.signExactUrl(targetUrl, effectiveMode)
      : `/api/vod/proxy?mode=${effectiveMode}&url=${encodeURIComponent(
          targetUrl
        )}`;
    return new Response(
      JSON.stringify({ url: signedUrl, exp: signer?.exp ?? 0 }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          ...buildProxyCorsHeaders(corsOrigin),
        },
      }
    );
  }

  let allowedCorsOrigin = preAuth?.allowedCorsOrigin || reqUrl.origin;
  if (!preAuth?.verified) {
    const guard = evaluateSameOriginGuard(context.request, reqUrl, true);
    if (!guard.allowed) {
      const signedOk =
        canFallbackToVodProxySignature(context.request, reqUrl, isAllowedOrigin) &&
        (await verifyVodProxySignature(
          reqUrl,
          signingSecret,
          manifestOnlyEnforced
        ));
      if (!signedOk) {
        return buildForbiddenResponse(reqUrl, "guard-forbidden");
      }
      allowedCorsOrigin = reqUrl.origin;
    } else {
      allowedCorsOrigin = guard.corsOrigin;
    }
  }

  return handleVodProxyRequest({
    targetUrl: reqUrl.searchParams.get("url") || "",
    reqOrigin: reqUrl.origin,
    allowedCorsOrigin,
    rangeHeader: context.request.headers.get("Range"),
    mode: "manifest",
    manifestOnlyEnforced,
    signingSecret,
  });
};
