import {
  buildForbiddenResponse,
  evaluateSameOriginGuard,
  isAllowedOrigin,
  isBackupOrPreviewHost,
} from "../../_shared/apiGuard";
import {
  buildProxyCorsHeaders,
  handleVodProxyRequest,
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
  const manifestOnlyEnforced = isBackupOrPreviewHost(reqUrl);
  const signingSecret = getVodProxySigningSecret(
    context.env as Record<string, any>
  );
  const guard = evaluateSameOriginGuard(context.request, reqUrl, true);

  if (reqUrl.searchParams.get("sign") === "1") {
    if (!guard.allowed) {
      return buildForbiddenResponse(reqUrl);
    }
    const targetUrl = (reqUrl.searchParams.get("url") || "").trim();
    const validation = validateProxyTargetUrl(targetUrl);
    if ("reason" in validation) {
      return new Response(JSON.stringify({ error: validation.reason }), {
        status: 400,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          ...buildProxyCorsHeaders(guard.corsOrigin),
        },
      });
    }
    const effectiveMode =
      !manifestOnlyEnforced && reqUrl.searchParams.get("mode") === "full"
        ? "full"
        : "manifest";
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
          ...buildProxyCorsHeaders(guard.corsOrigin),
        },
      }
    );
  }

  let allowedCorsOrigin = guard.corsOrigin;
  if (!guard.allowed) {
    const signedOk =
      canFallbackToVodProxySignature(context.request, reqUrl, isAllowedOrigin) &&
      (await verifyVodProxySignature(
        reqUrl,
        signingSecret,
        manifestOnlyEnforced
      ));
    if (!signedOk) {
      return buildForbiddenResponse(reqUrl);
    }
    allowedCorsOrigin = reqUrl.origin;
  }

  return handleVodProxyRequest({
    targetUrl: reqUrl.searchParams.get("url") || "",
    reqOrigin: reqUrl.origin,
    allowedCorsOrigin,
    rangeHeader: context.request.headers.get("Range"),
    mode: reqUrl.searchParams.get("mode") === "full" ? "full" : "manifest",
    manifestOnlyEnforced,
    signingSecret,
  });
};
