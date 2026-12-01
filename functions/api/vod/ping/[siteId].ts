import { configureVodSitesFromEnv, pingVodSite } from "../../../_shared/tvboxService";

export const onRequestGet: PagesFunction = async (context) => {
  configureVodSitesFromEnv(context.env as Record<string, any>);
  const siteId = String(context.params.siteId || "");
  if (!siteId) {
    return Response.json(
      { ok: false, error: "Missing site ID" },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  const status = await pingVodSite(siteId);
  return Response.json(status, {
    headers: { "Cache-Control": "no-store" },
  });
};
