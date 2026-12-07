import {
  fetchTmdb,
  getTmdbKey,
  isValidGenreParam,
  resolveTmdbGenre,
} from "../../../_shared/tmdb";

export const onRequestGet: PagesFunction = async (context) => {
  const typeParam = String(context.params.type || "");
  const type: "tv" | "movie" = typeParam === "tv" ? "tv" : "movie";
  const url = new URL(context.request.url);
  const currentYear = new Date().getUTCFullYear();
  const rawYear = url.searchParams.get("year")?.trim();
  const year = rawYear ? rawYear : String(currentYear);
  if (!/^(19|20)\d{2}$/.test(year)) {
    return Response.json(
      { error: "Invalid year" },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }
  const genre = url.searchParams.get("genre")?.trim() || "";
  if (!isValidGenreParam(genre)) {
    return Response.json(
      { error: "Invalid genre" },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }
  const apiKey = getTmdbKey(context.env);

  const yearParam =
    type === "tv"
      ? `first_air_date_year=${encodeURIComponent(year)}`
      : `primary_release_year=${encodeURIComponent(year)}`;

  const genreLower = genre.toLowerCase();
  const isHk = genreLower === "hk";
  const isCn = genreLower === "cn";
  const isRegional = isHk || isCn;
  let genreParam = "";
  if (isHk) {
    genreParam = "&with_origin_country=HK";
  } else if (isCn) {
    genreParam = "&with_origin_country=CN%7CHK%7CTW";
  } else if (genre && genre !== "all") {
    const resolvedGenre = resolveTmdbGenre(type, genre);
    genreParam = `&with_genres=${encodeURIComponent(resolvedGenre)}`;
  }

  const minVotes = isRegional ? 1 : 3;
  const discoverMinVotes = isRegional ? 1 : 10;

  try {
    const data = await fetchTmdb(
      `/discover/${type}?sort_by=popularity.desc&vote_count.gte=${discoverMinVotes}&${yearParam}${genreParam}`,
      type,
      apiKey,
      minVotes
    );
    const hasResults = Array.isArray(data?.results) && data.results.length > 0;
    const isPastYear = Number(year) < currentYear;
    const cacheControl = !hasResults
      ? "public, max-age=0, s-maxage=60"
      : isPastYear
      ? "public, max-age=3600, s-maxage=86400, stale-while-revalidate=86400"
      : type === "movie"
      ? "public, max-age=1800, s-maxage=21600, stale-while-revalidate=86400"
      : "public, max-age=1800, s-maxage=7200, stale-while-revalidate=86400";
    return Response.json(data, {
      headers: {
        "Cache-Control": cacheControl,
      },
    });
  } catch (err: any) {
    console.error(err);
    return Response.json({ error: "Failed to fetch from TMDB" }, { status: 500 });
  }
};
