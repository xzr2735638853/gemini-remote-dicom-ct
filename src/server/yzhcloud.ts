import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { decodeDicomBuffer, type DecodedDicomSlice } from "./dicom-codec.js";

export interface CloudSeriesInfo {
  seriesNumber: string;
  seriesInstanceUid: string;
  description: string;
  sliceCount: number;
  sliceThickness: number | null;
  instanceIds: string[];
  dcmUrls: string[];
  isThinCandidate: boolean;
}

export interface CloudStudyInfo {
  studyKey: string;
  sourceUrl: string;
  orgId: string;
  studyInstanceUid: string;
  modality: string;
  studyDate: string;
  checkItems: string;
  patientSex: string;
  patientAge: string;
  wadoBaseUrl: string;
  series: CloudSeriesInfo[];
  recommendedThinSeriesNumber: string;
  fetchedAt: string;
}

const CACHE_ROOT = path.resolve(
  process.env.DICOM_CACHE_DIR ??
    (process.env.VERCEL
      ? "/tmp/dicom_cache"
      : path.join(process.cwd(), "data", "dicom_cache")),
);

// 内存中保存已解析的检查元数据与近期解码的切片（加速调窗与滑块切换）
const studyCache = new Map<string, CloudStudyInfo>();
const decodedSliceCache = new Map<string, DecodedDicomSlice>();
const MAX_DECODED_CACHE = 40;

export function sanitizeInputUrl(raw: string): string {
  const trimmed = raw.trim().replace(/^\[+/, "").replace(/\]+$/, "").trim();
  const match = trimmed.match(/https?:\/\/[^\s\]\)>"']+/i);
  if (!match) {
    throw new Error(`未能在输入中识别出有效的 http(s) 云影像链接：${raw}`);
  }
  return match[0];
}

function upgradeToHttpsIfCos(url: string): string {
  if (url.startsWith("http://") && url.includes("myqcloud.com")) {
    return url.replace(/^http:\/\//, "https://");
  }
  return url;
}

function parseRawSeries(
  wadoBase: string,
  presignedMap: Record<string, string[]> | null,
  rawList: Array<Record<string, unknown>>,
): CloudSeriesInfo[] {
  const result: CloudSeriesInfo[] = [];

  for (const item of rawList) {
    const seriesNumber = String(item.series_number ?? "").trim();
    if (!seriesNumber) continue;

    const rawIdsStr = String(item.instance_ids ?? "1").replace(/,+$/, "");
    const rawTokens = rawIdsStr
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    const cleanedIds = rawTokens
      .map((t) => t.replace(/\|png$/i, "").replace(/\|jpg$/i, ""))
      .sort((a, b) => Number(a) - Number(b));

    const presignedUrls = presignedMap?.[seriesNumber] ?? null;
    const dcmUrls: string[] = [];
    const finalIds: string[] = [];

    for (const id of cleanedIds) {
      if (cleanedIds.length > 1 && id === "0") continue;
      let dcmUrl = "";
      if (presignedUrls) {
        const found = presignedUrls.find(
          (u) => u.includes(`${seriesNumber}.${id}`) && u.includes("dcm"),
        );
        if (found) dcmUrl = found;
      }
      if (!dcmUrl) {
        dcmUrl = `${upgradeToHttpsIfCos(wadoBase)}/${seriesNumber}.${id}.dcm`;
      }
      finalIds.push(id);
      dcmUrls.push(dcmUrl);
    }

    const thicknessNum = Number(item.slice_thickness);
    const sliceThickness =
      Number.isFinite(thicknessNum) && thicknessNum > 0 ? thicknessNum : null;

    const rawDesc = String(item.series_description ?? "").trim();
    const description = !rawDesc || rawDesc === "NA" ? `序列 ${seriesNumber}` : rawDesc;

    result.push({
      seriesNumber,
      seriesInstanceUid: String(item.series_instance_uid ?? ""),
      description,
      sliceCount: finalIds.length,
      sliceThickness,
      instanceIds: finalIds,
      dcmUrls,
      isThinCandidate: false,
    });
  }

  // 自动识别薄层序列：排除定位像（<=2张或层厚>20mm），优先选层厚最薄且层数最多的序列
  const diagnostic = result.filter(
    (s) => s.sliceCount > 2 && (s.sliceThickness === null || s.sliceThickness <= 20),
  );
  const candidates = diagnostic.length > 0 ? diagnostic : result;
  candidates.sort((a, b) => {
    const ta = a.sliceThickness ?? 999;
    const tb = b.sliceThickness ?? 999;
    if (Math.abs(ta - tb) > 0.05) return ta - tb;
    return b.sliceCount - a.sliceCount;
  });

  if (candidates[0]) {
    candidates[0].isThinCandidate = true;
  }

  return result;
}

export async function resolveYzhCloudStudy(rawUrl: string): Promise<CloudStudyInfo> {
  const url = sanitizeInputUrl(rawUrl);
  const key = crypto.createHash("sha256").update(url).digest("hex").slice(0, 12);

  const cached = studyCache.get(key);
  if (cached) {
    return cached;
  }

  const parsedUrl = new URL(url);
  if (!parsedUrl.hostname.includes("yzhcloud.com")) {
    throw new Error(
      `当前云影像解析器支持 m.yzhcloud.com 链接，收到域名：${parsedUrl.hostname}`,
    );
  }

  // 1. 请求云影像入口页，跟随重定向并获取 HTML 与 Cookie
  const pageRes = await fetch(url, {
    redirect: "follow",
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    },
  });
  if (!pageRes.ok) {
    throw new Error(`打开云影像页面失败（HTTP ${pageRes.status}）`);
  }
  const html = await pageRes.text();
  const finalOrigin = new URL(pageRes.url).origin;

  const orgMatch = html.match(/var\s+_org_id\s*=\s*['"]([^'"]+)['"]/);
  const uidMatch = html.match(/var\s+_study_instance_uid\s*=\s*['"]([^'"]+)['"]/);
  const apiMatch = html.match(/var\s+_url_study_details\s*=\s*['"]([^'"]+)['"]/);

  const orgId = orgMatch?.[1] ?? parsedUrl.searchParams.get("org_id") ?? "";
  const studyInstanceUid = uidMatch?.[1] ?? "";
  const apiPath =
    apiMatch?.[1] ?? "/w_viewer_pcchat/index.php/home/index/ajax_get_patient_study";

  if (!orgId || !studyInstanceUid) {
    throw new Error("未能从云影像页面解析出 org_id 或 study_instance_uid（链接可能已过期或需要额外验证）。");
  }

  // 2. 拉取检查与序列详情 JSON
  const detailUrl = `${finalOrigin}${apiPath}?study_instance_uid=${encodeURIComponent(
    studyInstanceUid,
  )}&org_id=${encodeURIComponent(orgId)}`;

  const detailRes = await fetch(detailUrl, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      Referer: pageRes.url,
    },
  });
  if (!detailRes.ok) {
    throw new Error(`获取云影像检查元数据失败（HTTP ${detailRes.status}）`);
  }
  const studyJson = (await detailRes.json()) as Record<string, unknown>;
  const wadoBase = String(studyJson.wado ?? "").replace(/\/+$/, "");
  if (!wadoBase) {
    throw new Error("云影像接口未返回有效的 WADO 存储地址。");
  }

  let presignedMap: Record<string, string[]> | null = null;
  if (typeof studyJson._presigned_urls === "string" && studyJson._presigned_urls.trim()) {
    try {
      presignedMap = JSON.parse(studyJson._presigned_urls) as Record<string, string[]>;
    } catch {
      presignedMap = null;
    }
  }

  const rawSeries = Array.isArray(studyJson.series)
    ? (studyJson.series as Array<Record<string, unknown>>)
    : [];

  const series = parseRawSeries(wadoBase, presignedMap, rawSeries);
  if (series.length === 0) {
    throw new Error("该云影像检查中未找到任何可用序列。");
  }

  const thinSeries = series.find((s) => s.isThinCandidate) ?? series[0];

  const study: CloudStudyInfo = {
    studyKey: key,
    sourceUrl: url,
    orgId,
    studyInstanceUid,
    modality: String(studyJson.modality ?? "CT"),
    studyDate: String(studyJson.study_date ?? ""),
    checkItems: String(studyJson.checkitems ?? "未标注检查项目"),
    patientSex: String(studyJson.patient_sex ?? "未知"),
    patientAge: String(studyJson.patient_age ?? "未知"),
    wadoBaseUrl: upgradeToHttpsIfCos(wadoBase),
    series,
    recommendedThinSeriesNumber: thinSeries.seriesNumber,
    fetchedAt: new Date().toISOString(),
  };

  studyCache.set(key, study);
  studyCache.set(studyInstanceUid, study);
  return study;
}

export async function getStudyByKeyOrUrl(studyKeyOrUrl: string): Promise<CloudStudyInfo> {
  const trimmed = studyKeyOrUrl.trim();
  const cached = studyCache.get(trimmed);
  if (cached) return cached;
  return resolveYzhCloudStudy(trimmed);
}

export function getLatestStudy(): CloudStudyInfo | undefined {
  let latest: CloudStudyInfo | undefined;
  for (const s of studyCache.values()) {
    if (!latest || s.fetchedAt > latest.fetchedAt) {
      latest = s;
    }
  }
  return latest;
}

export function pickSeries(study: CloudStudyInfo, seriesNumber?: string): CloudSeriesInfo {
  if (seriesNumber) {
    const found = study.series.find((s) => s.seriesNumber === String(seriesNumber).trim());
    if (found) return found;
  }
  return (
    study.series.find((s) => s.seriesNumber === study.recommendedThinSeriesNumber) ??
    study.series[0]
  );
}

function getSliceDiskPath(study: CloudStudyInfo, seriesNumber: string, instanceId: string): string {
  const safeStudy = study.studyInstanceUid.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
  return path.join(CACHE_ROOT, safeStudy, `Se_${seriesNumber}`, `${seriesNumber}.${instanceId}.dcm`);
}

export async function fetchSliceBuffer(
  study: CloudStudyInfo,
  series: CloudSeriesInfo,
  oneBasedSliceIndex: number,
): Promise<{ buffer: Uint8Array; instanceId: string; sliceIndex: number; diskPath: string }> {
  const clamped = Math.max(1, Math.min(series.sliceCount, Math.round(oneBasedSliceIndex)));
  const idx = clamped - 1;
  const instanceId = series.instanceIds[idx];
  const url = series.dcmUrls[idx];
  const diskPath = getSliceDiskPath(study, series.seriesNumber, instanceId);

  if (fs.existsSync(diskPath)) {
    const cachedBuf = fs.readFileSync(diskPath);
    if (cachedBuf.length > 256) {
      return { buffer: new Uint8Array(cachedBuf), instanceId, sliceIndex: clamped, diskPath };
    }
  }

  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    },
  });
  if (!res.ok) {
    throw new Error(`下载 DICOM 层面 #${clamped} 失败（HTTP ${res.status}）: ${url}`);
  }
  const arrBuf = await res.arrayBuffer();
  const u8 = new Uint8Array(arrBuf);

  fs.mkdirSync(path.dirname(diskPath), { recursive: true });
  fs.writeFileSync(diskPath, u8);

  return { buffer: u8, instanceId, sliceIndex: clamped, diskPath };
}

export async function getDecodedSlice(
  study: CloudStudyInfo,
  series: CloudSeriesInfo,
  oneBasedSliceIndex: number,
): Promise<{ decoded: DecodedDicomSlice; instanceId: string; sliceIndex: number; diskPath: string }> {
  const clamped = Math.max(1, Math.min(series.sliceCount, Math.round(oneBasedSliceIndex)));
  const cacheKey = `${study.studyKey}:${series.seriesNumber}:${clamped}`;
  const existing = decodedSliceCache.get(cacheKey);
  const instanceId = series.instanceIds[clamped - 1];
  const diskPath = getSliceDiskPath(study, series.seriesNumber, instanceId);

  if (existing) {
    return { decoded: existing, instanceId, sliceIndex: clamped, diskPath };
  }

  const fetched = await fetchSliceBuffer(study, series, clamped);
  const decoded = decodeDicomBuffer(fetched.buffer);

  if (decodedSliceCache.size >= MAX_DECODED_CACHE) {
    const oldestKey = decodedSliceCache.keys().next().value;
    if (oldestKey) decodedSliceCache.delete(oldestKey);
  }
  decodedSliceCache.set(cacheKey, decoded);

  return { decoded, instanceId: fetched.instanceId, sliceIndex: fetched.sliceIndex, diskPath };
}

export async function downloadFullSeries(
  study: CloudStudyInfo,
  series: CloudSeriesInfo,
  concurrency = 10,
): Promise<{
  directory: string;
  totalSlices: number;
  downloadedNow: number;
  fromCache: number;
  totalBytes: number;
}> {
  const safeStudy = study.studyInstanceUid.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
  const dir = path.join(CACHE_ROOT, safeStudy, `Se_${series.seriesNumber}`);
  fs.mkdirSync(dir, { recursive: true });

  let downloadedNow = 0;
  let fromCache = 0;
  let totalBytes = 0;
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < series.sliceCount) {
      const myIdx = cursor++;
      const sliceNum = myIdx + 1;
      const instanceId = series.instanceIds[myIdx];
      const diskPath = path.join(dir, `${series.seriesNumber}.${instanceId}.dcm`);

      if (fs.existsSync(diskPath)) {
        const stat = fs.statSync(diskPath);
        if (stat.size > 256) {
          fromCache++;
          totalBytes += stat.size;
          continue;
        }
      }

      const fetched = await fetchSliceBuffer(study, series, sliceNum);
      downloadedNow++;
      totalBytes += fetched.buffer.byteLength;
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, series.sliceCount) }, () => worker());
  await Promise.all(workers);

  return {
    directory: dir,
    totalSlices: series.sliceCount,
    downloadedNow,
    fromCache,
    totalBytes,
  };
}
