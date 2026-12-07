import {
  TMDB_BASE_URL,
  filterReleasedMedia,
  getTmdbKey,
} from "./tmdb.js";
import {
  filterItemsByServerAvailability,
  hasJapaneseOrKoreanScript,
  isChineseTitle,
  parseSeasonInfo,
  resolveFallbackParentTitlesFromVod,
  toSimplifiedChinese,
} from "./tvboxService.js";

export function extractTrailingYear(rawQuery: string): {
  cleanTitle: string;
  targetYear?: string;
} {
  const trimmed = rawQuery.trim();
  const match = trimmed.match(/^(.*?)\s*[（(]?((?:19|20)\d{2})[)）]?\s*$/);
  if (!match) return { cleanTitle: trimmed };
  const candidateTitle = match[1].replace(/[:：\-\s]+$/, "").trim();
  if (!candidateTitle || /^\d+$/.test(candidateTitle)) {
    return { cleanTitle: trimmed };
  }
  return { cleanTitle: candidateTitle, targetYear: match[2] };
}

export function computeSearchRelevance(
  item: any,
  query: string,
  cleanQuery: string,
  targetYear?: string
): number {
  const titles = [
    item.title,
    item.name,
    item.zh_title,
    item.original_title,
    item.original_name,
  ]
    .filter(Boolean)
    .map((s) => toSimplifiedChinese(String(s)).toLowerCase().trim());

  const q = toSimplifiedChinese(query).toLowerCase().trim();
  const cleanQ = toSimplifiedChinese(cleanQuery).toLowerCase().trim();
  const normQ = q.replace(/[:：\s\-_]/g, "");
  const normCleanQ = cleanQ.replace(/[:：\s\-_]/g, "");

  let score = 0;

  const itemYearStr = String(
    item.release_date || item.first_air_date || ""
  ).slice(0, 4);

  const hasExactFullTitle = titles.some((t) => {
    const normT = t.replace(/[:：\s\-_]/g, "");
    return normT === normQ;
  });

  const hasExactCleanTitle = Boolean(normCleanQ) && titles.some((t) => {
    const normT = t.replace(/[:：\s\-_]/g, "");
    return normT === normCleanQ;
  });

  const startsWithQuery = titles.some((t) => {
    const normT = t.replace(/[:：\s\-_]/g, "");
    return normT.startsWith(normQ) || (normCleanQ && normT.startsWith(normCleanQ));
  });

  const containsQuery = titles.some((t) => {
    const normT = t.replace(/[:：\s\-_]/g, "");
    return normT.includes(normQ) || (normCleanQ && normT.includes(normCleanQ));
  });

  if (hasExactFullTitle) {
    score += 2000;
  } else if (hasExactCleanTitle) {
    score += !targetYear || !itemYearStr || itemYearStr === targetYear ? 2000 : 800;
  } else if (startsWithQuery) {
    score += 1000;
  } else if (containsQuery) {
    score += 600;
  } else if (item.fromZhSearch) {
    score += 350;
  } else if (typeof item.overview === "string" && item.overview) {
    const overviewLower = item.overview.toLowerCase();
    if (overviewLower.includes(q) || (cleanQ && overviewLower.includes(cleanQ))) {
      score += 150;
    }
  }

  score += Math.min(Number(item.popularity) || 0, 200) * 1.5;
  score += Math.min(Number(item.vote_count) || 0, 10000) * 0.03;

  if (targetYear && itemYearStr === targetYear) {
    score += 500;
  }
  const year = Number(itemYearStr);
  if (year >= 2000) {
    score += 50;
  }

  return score;
}

async function fetchAndScoreTmdbCandidates(
  fetchConfigs: { url: string; isZh: boolean }[],
  query: string,
  cleanQuery: string,
  isZhQuery: boolean,
  targetYear?: string
): Promise<any[]> {
  const responses = await Promise.allSettled<any>(
    fetchConfigs.map((cfg) =>
      fetch(cfg.url, { signal: AbortSignal.timeout(4500) }).then((r) => r.json())
    )
  );

  const zhMap = new Map<string, string>();
  const enMap = new Map<string, string>();
  const rawCandidateMap = new Map<string, any>();

  responses.forEach((res, i) => {
    if (res.status !== "fulfilled" || !Array.isArray(res.value?.results)) return;
    const isFromZhEndpoint = fetchConfigs[i].isZh;

    for (const item of res.value.results) {
      if (!item || typeof item.id !== "number") continue;
      if (item.media_type !== "movie" && item.media_type !== "tv") continue;

      const key = `${item.media_type}:${item.id}`;
      const t = item.title || item.name;
      if (t) {
        if (isChineseTitle(t)) {
          zhMap.set(key, toSimplifiedChinese(t.trim()));
        } else if (
          (!isFromZhEndpoint || !hasJapaneseOrKoreanScript(t)) &&
          !enMap.has(key)
        ) {
          enMap.set(key, t.trim());
        }
      }

      if (!rawCandidateMap.has(key)) {
        rawCandidateMap.set(key, {
          ...item,
          fromZhSearch: isFromZhEndpoint,
        });
      } else if (isFromZhEndpoint) {
        rawCandidateMap.get(key).fromZhSearch = true;
      }
    }
  });

  const rawResults: any[] = [];
  for (const item of rawCandidateMap.values()) {
    const key = `${item.media_type}:${item.id}`;
    const zhTitle =
      zhMap.get(key) ||
      (isZhQuery && isChineseTitle(String(item.title || item.name || ""))
        ? toSimplifiedChinese(item.title || item.name)
        : undefined);
    const enTitle =
      enMap.get(key) ||
      item.original_title ||
      item.original_name ||
      item.title ||
      item.name;

    rawResults.push({
      ...item,
      title: item.title !== undefined ? enTitle || item.title : undefined,
      name: item.name !== undefined ? enTitle || item.name : undefined,
      zh_title: zhTitle,
    });
  }

  rawResults.sort(
    (a, b) =>
      computeSearchRelevance(b, query, cleanQuery, targetYear) -
      computeSearchRelevance(a, query, cleanQuery, targetYear)
  );

  return rawResults;
}

export async function searchTmdbWithVodAvailability(
  query: string,
  apiKey: string
): Promise<any[]> {
  if (!query || !apiKey) return [];

  const isZhQuery = /[\u4e00-\u9fff]/.test(query);
  const simpQuery = isZhQuery ? toSimplifiedChinese(query) : query;
  const cleanQuery = query.replace(/[:：]+$/, "").trim();
  const { cleanTitle: yearStrippedTitle, targetYear } =
    extractTrailingYear(cleanQuery);
  const effectiveCleanQuery =
    targetYear && yearStrippedTitle ? yearStrippedTitle : cleanQuery;
  const compactQuery = effectiveCleanQuery.replace(/[:：\s]+/g, "").trim();

  const fetchConfigs: { url: string; isZh: boolean }[] = [
    {
      url: `${TMDB_BASE_URL}/search/multi?query=${encodeURIComponent(query)}&page=1&api_key=${apiKey}`,
      isZh: false,
    },
    {
      url: `${TMDB_BASE_URL}/search/multi?query=${encodeURIComponent(query)}&page=1&language=zh-CN&api_key=${apiKey}`,
      isZh: true,
    },
    {
      url: `${TMDB_BASE_URL}/search/multi?query=${encodeURIComponent(query)}&page=2&language=zh-CN&api_key=${apiKey}`,
      isZh: true,
    },
  ];
  if (!isZhQuery) {
    fetchConfigs.push({
      url: `${TMDB_BASE_URL}/search/multi?query=${encodeURIComponent(query)}&page=2&api_key=${apiKey}`,
      isZh: false,
    });
  }

  if (isZhQuery) {
    fetchConfigs.push({
      url: `${TMDB_BASE_URL}/search/multi?query=${encodeURIComponent(query)}&page=3&language=zh-CN&api_key=${apiKey}`,
      isZh: true,
    });
    if (simpQuery && simpQuery !== query) {
      fetchConfigs.push({
        url: `${TMDB_BASE_URL}/search/multi?query=${encodeURIComponent(simpQuery)}&page=1&language=zh-CN&api_key=${apiKey}`,
        isZh: true,
      });
    }
  }

  if (effectiveCleanQuery && effectiveCleanQuery !== query) {
    fetchConfigs.push(
      {
        url: `${TMDB_BASE_URL}/search/multi?query=${encodeURIComponent(effectiveCleanQuery)}&page=1&api_key=${apiKey}`,
        isZh: false,
      },
      {
        url: `${TMDB_BASE_URL}/search/multi?query=${encodeURIComponent(effectiveCleanQuery)}&page=1&language=zh-CN&api_key=${apiKey}`,
        isZh: true,
      }
    );
  }

  const shouldProbeCompact =
    isZhQuery ||
    /[:：]/.test(effectiveCleanQuery) ||
    /[a-z]\s+\d|\d\s+[a-z]/i.test(effectiveCleanQuery);
  if (
    shouldProbeCompact &&
    compactQuery &&
    compactQuery !== query &&
    compactQuery !== effectiveCleanQuery
  ) {
    fetchConfigs.push(
      {
        url: `${TMDB_BASE_URL}/search/multi?query=${encodeURIComponent(compactQuery)}&page=1&api_key=${apiKey}`,
        isZh: false,
      },
      {
        url: `${TMDB_BASE_URL}/search/multi?query=${encodeURIComponent(compactQuery)}&page=1&language=zh-CN&api_key=${apiKey}`,
        isZh: true,
      }
    );
  }

  const seasonBaseQuery = parseSeasonInfo(effectiveCleanQuery).baseTitle;
  if (
    seasonBaseQuery &&
    seasonBaseQuery.length >= 2 &&
    seasonBaseQuery !== query &&
    seasonBaseQuery !== effectiveCleanQuery &&
    seasonBaseQuery !== compactQuery
  ) {
    const seasonIsZh = /[\u4e00-\u9fff]/.test(seasonBaseQuery);
    fetchConfigs.push({
      url: `${TMDB_BASE_URL}/search/multi?query=${encodeURIComponent(seasonBaseQuery)}${
        seasonIsZh ? "&language=zh-CN" : ""
      }&page=1&api_key=${apiKey}`,
      isZh: seasonIsZh,
    });
  }

  const cappedFetchConfigs = fetchConfigs.slice(0, 6);
  const rawResults = await fetchAndScoreTmdbCandidates(
    cappedFetchConfigs,
    simpQuery,
    effectiveCleanQuery,
    isZhQuery,
    targetYear
  );

  const releasedCandidates = filterReleasedMedia(rawResults, 1).slice(0, 18);
  // Share one subrequest budget across pass 1 and fallback pass 2 to stay under Cloudflare's 50-subrequest limit
  const searchBudget = {
    used: 0,
    max: Math.max(12, Math.min(30, 44 - cappedFetchConfigs.length)),
  };
  let verified = await filterItemsByServerAvailability(
    releasedCandidates,
    "movie",
    apiKey,
    12,
    searchBudget
  );

  if (
    verified.length === 0 &&
    releasedCandidates.length <= 10 &&
    searchBudget.used + 3 <= searchBudget.max
  ) {
    searchBudget.used += 3;
    const fallbackTitles = await resolveFallbackParentTitlesFromVod(
      effectiveCleanQuery
    );
    if (fallbackTitles.length > 0) {
      const primaryFallback = fallbackTitles[0];
      const fallbackConfigs = fallbackTitles.slice(0, 1).flatMap((ft) => [
        {
          url: `${TMDB_BASE_URL}/search/multi?query=${encodeURIComponent(ft)}&page=1&api_key=${apiKey}`,
          isZh: false,
        },
        {
          url: `${TMDB_BASE_URL}/search/multi?query=${encodeURIComponent(ft)}&page=1&language=zh-CN&api_key=${apiKey}`,
          isZh: true,
        },
      ]);
      const fallbackRaw = await fetchAndScoreTmdbCandidates(
        fallbackConfigs,
        primaryFallback,
        primaryFallback,
        true
      );
      const fallbackReleased = filterReleasedMedia(fallbackRaw, 1).slice(0, 6);
      if (fallbackReleased.length > 0) {
        verified = await filterItemsByServerAvailability(
          fallbackReleased,
          "movie",
          apiKey,
          12,
          searchBudget
        );
      }
    }
  }

  return verified;
}

export { getTmdbKey };
