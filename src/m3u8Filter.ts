export interface StripM3u8AdsResult {
  content: string;
  removedCount: number;
  removedDuration: number;
}

export function stripM3u8Ads(
  content: string,
  _baseUrl?: string
): StripM3u8AdsResult {
  return {
    content,
    removedCount: 0,
    removedDuration: 0,
  };
}
