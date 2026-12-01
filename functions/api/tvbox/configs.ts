export const onRequestGet: PagesFunction = async () => {
  return Response.json(
    {
      configs: [],
      sites: [],
    },
    { headers: { "Cache-Control": "no-store" } }
  );
};
