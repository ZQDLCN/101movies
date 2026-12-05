import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const targetPath = path.resolve(process.cwd(), "src/m3u8Filter.ts");

function loadPrivateFilterSource() {
  const chunkKeys = [];
  for (let i = 1; i <= 9; i++) {
    const val = process.env[`M3U8_FILTER_GZ_${i}`];
    if (typeof val === "string" && val.trim().length > 0) {
      chunkKeys.push(val.trim());
    } else {
      break;
    }
  }

  if (chunkKeys.length > 0) {
    const buf = Buffer.from(chunkKeys.join(""), "base64");
    return zlib.gunzipSync(buf).toString("utf8");
  }

  const rawB64 = process.env.M3U8_FILTER_SOURCE_B64;
  if (typeof rawB64 === "string" && rawB64.trim().length > 0) {
    return Buffer.from(rawB64.trim(), "base64").toString("utf8");
  }

  return null;
}

const source = loadPrivateFilterSource();
if (source) {
  if (!source.includes("export function stripM3u8Ads")) {
    throw new Error("Invalid private m3u8Filter payload: missing stripM3u8Ads");
  }
  fs.writeFileSync(targetPath, source, "utf8");
  console.log("[adfilter] Applied private m3u8Filter overlay");
}
