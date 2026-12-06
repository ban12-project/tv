interface SkipRange {
  start: number;
  end: number;
}

const MAX_PLAYLIST_PARSE_DEPTH = 2;
const MANIFEST_LINE_BREAK = /\r\n|\r|\n/;
const MANIFEST_TAG_PREFIX = "#";
const DEFAULT_MEDIA_FINGERPRINT_PROBE_BYTES = 65_536;
const DEFAULT_MEDIA_FINGERPRINT_PROBE_WINDOW_SECONDS = 120;
const DEFAULT_MEDIA_FINGERPRINT_LOOKBACK_SECONDS = 30;
const BASELINE_SAMPLE_LIMIT = 12;
const MAX_BASELINE_SAMPLES_PER_SHORT_BLOCK = 2;
const DISCONTINUITY_PROBE_LIMIT = 40;
const MIN_ANOMALY_SEGMENTS = 2;
const MAX_ANOMALY_SEGMENTS = 25;
const INITIAL_CANDIDATE_PROBE_SEGMENTS = 3;
const MAX_AD_BLOCK_DURATION_SECONDS = 60;
const MAX_CUE_OUT_SLACK_RATIO = 2;
const MAX_CUE_OUT_SLACK_SECONDS = 15;
const DOMINANT_TIMELINE_SHARE_THRESHOLD = 0.7;
const FOREIGN_ISLAND_MAX_TIMELINE_SHARE = 0.25;
const MIN_DOMINANT_TIMELINE_SECONDS = 30;
const MAX_TAIL_SEGMENT_BRIDGE_SECONDS = 1.25;
const MEDIA_FINGERPRINT_PROBE_CACHE_LIMIT = 500;
const MEDIA_FINGERPRINT_PROBE_CONCURRENCY = 6;
const MEDIA_FINGERPRINT_PROBE_TIMEOUT_MS = 8_000;
const INITIAL_TS_PAYLOAD_BUFFER_BYTES = 64 * 1024;
const BITRATE_ANOMALY_RATIO = 0.35;
const MIN_STRONG_ANOMALY_SECONDS = 1.5;
const DEFAULT_RESOLUTION_PROBE_BYTES = DEFAULT_MEDIA_FINGERPRINT_PROBE_BYTES;
const H264_HIGH_PROFILES = new Set([
  100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135,
]);
const mediaFingerprintProbeCache = new Map<string, SegmentFingerprint | null>();
const ADTS_SAMPLE_RATES = [
  96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000,
  12_000, 11_025, 8_000, 7_350,
];

export interface ParseManifestOptions {
  signal?: AbortSignal;
  timelineStart?: number;
  playbackTime?: number;
  enableMediaFingerprintProbe?: boolean;
  mediaFingerprintProbeByteLength?: number;
  enableResolutionProbe?: boolean;
  resolutionProbeByteLength?: number;
  probeWindowSeconds?: number;
  probeLookbackSeconds?: number;
  maxTotalProbeDurationMs?: number;
}

export interface ParsePlaylistTextOptions {
  timelineStart?: number;
  playlistUrl?: string;
  signal?: AbortSignal;
  playbackTime?: number;
  enableMediaFingerprintProbe?: boolean;
  mediaFingerprintProbeByteLength?: number;
  enableResolutionProbe?: boolean;
  resolutionProbeByteLength?: number;
  probeWindowSeconds?: number;
  probeLookbackSeconds?: number;
  maxTotalProbeDurationMs?: number;
}

export interface StrippedAdSegmentRange {
  originalStart: number;
  originalEnd: number;
  strippedCutTime: number;
  duration: number;
}

export interface PlaylistRewriteResult {
  playlistText: string;
  stripped: boolean;
  strippedRanges: StrippedAdSegmentRange[];
  rawRanges: SkipRange[];
  remainingRawRanges: SkipRange[];
  hasUnprobedCandidates: boolean;
}

export interface SkipRangeParseStatusResult {
  ranges: SkipRange[];
  hasUnprobedCandidates: boolean;
}

interface ByteRangeSpec {
  length: number;
  offset: number;
}

interface SegmentTimelineEntry {
  start: number;
  end: number;
  url: string;
  byteRange?: ByteRangeSpec | null;
  startsAfterDiscontinuity: boolean;
  discontinuityGroup: number;
  keyId: string | null;
  mapUri: string | null;
}

interface DiscontinuityBlock {
  groupIndex: number;
  startIndex: number;
  endIndex: number;
  start: number;
  end: number;
  duration: number;
  segments: SegmentTimelineEntry[];
  urlFamilyKey: string;
  keyId: string | null;
  mapUri: string | null;
}

interface PlaylistParseResult {
  ranges: SkipRange[];
  segments: SegmentTimelineEntry[];
}

interface VideoResolution {
  width: number;
  height: number;
}

interface H264CodecInfo extends VideoResolution {
  profileIdc: number;
  constraintFlags: number;
  levelIdc: number;
  spsHash: string;
  ppsHash: string | null;
}

interface AacAudioInfo {
  profile: number;
  sampleRate: number;
  channelConfig: number;
}

interface TsStreamInfo {
  pid: number;
  streamType: number;
}

interface TsProgramInfo {
  programNumber: number | null;
  pmtPid: number | null;
  pcrPid: number | null;
  videoPid: number | null;
  audioPid: number | null;
  streams: TsStreamInfo[];
}

interface SegmentFingerprint {
  resolution: VideoResolution | null;
  h264CodecKey: string | null;
  spsHash: string | null;
  ppsHash: string | null;
  audioKey: string | null;
  programLayoutKey: string | null;
  bitrateKbps: number | null;
  urlFamilyKey: string;
}

interface FingerprintBaseline {
  resolution: VideoResolution | null;
  h264CodecKey: string | null;
  spsHash: string | null;
  ppsHash: string | null;
  audioKey: string | null;
  programLayoutKey: string | null;
  bitrateKbps: number | null;
  urlFamilyKey: string | null;
}

interface SegmentAnomalyEvidence {
  strong: number;
  weak: number;
}

function toFiniteNumber(raw: string | undefined): number | null {
  if (!raw) return null;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseTagAttributes(value: string): Record<string, string> {
  const result: Record<string, string> = {};
  const attributeText = value.replace(/^\s*:\s*/, "");
  if (!attributeText) return result;

  const attributes: string[] = [];
  let quote: string | null = null;
  let current = "";
  let escaped = false;

  for (let index = 0; index < attributeText.length; index++) {
    const char = attributeText[index];

    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }

    if (char === "\\" && quote !== null) {
      current += char;
      escaped = true;
      continue;
    }

    if (char === '"' || char === "'") {
      quote = quote === char ? null : char;
    }

    if (char === "," && quote === null) {
      attributes.push(current);
      current = "";
      continue;
    }

    current += char;
  }

  if (current) {
    attributes.push(current);
  }

  for (const attribute of attributes) {
    const separatorIndex = attribute.indexOf("=");
    if (separatorIndex < 1) continue;

    const key = attribute.slice(0, separatorIndex).trim();
    const rawValue = attribute.slice(separatorIndex + 1).trim();
    if (!key || rawValue === undefined) continue;

    const quoteChar = rawValue[0];
    const isQuoted =
      (quoteChar === '"' || quoteChar === "'") &&
      rawValue.slice(-1) === quoteChar;
    const normalized = isQuoted
      ? rawValue.slice(1, -1).replace(/\\(["'\\])/g, "$1")
      : rawValue;
    result[key] = normalized;
  }

  return result;
}

function isAdLikeDaterange(attributes: Record<string, string>): boolean {
  const classValue = attributes.CLASS ?? "";
  const normalizedClass = classValue.toLowerCase();
  const classWords = normalizedClass.split(/[^a-z0-9]+/);
  const attributeText = Object.entries(attributes)
    .map(([key, value]) => `${key} ${value}`.toLowerCase())
    .join(" ");

  const adKeywords = [
    "ad",
    "advert",
    "commercial",
    "sponsor",
    "interstitial",
    "promo",
  ];

  return (
    adKeywords.some((keyword) => classWords.includes(keyword)) ||
    /\bad(s|vert(s|isement)?)?\b/.test(attributeText) ||
    /\bcommercial\b/.test(attributeText) ||
    /scte35/.test(attributeText)
  );
}

function mergeSkipRanges(ranges: SkipRange[]): SkipRange[] {
  const normalized = ranges
    .map((range) => ({
      start: Math.max(0, range.start),
      end: Math.max(0, range.end),
    }))
    .filter((range) => range.end > range.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: SkipRange[] = [];
  for (const range of normalized) {
    const last = merged[merged.length - 1];
    if (!last) {
      merged.push(range);
      continue;
    }

    const epsilon = 0.05;
    if (range.start <= last.end + epsilon) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push(range);
    }
  }

  return merged;
}

function resolutionKey(resolution: VideoResolution): string {
  return `${resolution.width}x${resolution.height}`;
}

function sameResolution(
  left: VideoResolution | null,
  right: VideoResolution | null,
): boolean {
  return (
    left !== null &&
    right !== null &&
    left.width === right.width &&
    left.height === right.height
  );
}

function getModalResolution(
  resolutions: (VideoResolution | null)[],
): VideoResolution | null {
  const counts = new Map<
    string,
    { resolution: VideoResolution; count: number }
  >();
  for (const resolution of resolutions) {
    if (!resolution) continue;

    const key = resolutionKey(resolution);
    const existing = counts.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(key, { resolution, count: 1 });
    }
  }

  let best: { resolution: VideoResolution; count: number } | null = null;
  for (const value of counts.values()) {
    if (!best || value.count > best.count) {
      best = value;
    }
  }

  return best?.resolution ?? null;
}

function getModalValue<T>(values: (T | null)[]): T | null {
  const counts = new Map<string, { value: T; count: number }>();
  for (const value of values) {
    if (value === null) continue;

    const key = String(value);
    const existing = counts.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(key, { value, count: 1 });
    }
  }

  let best: { value: T; count: number } | null = null;
  for (const count of counts.values()) {
    if (!best || count.count > best.count) {
      best = count;
    }
  }

  return best?.value ?? null;
}

function getMedianNumber(values: (number | null)[]): number | null {
  const sorted = values
    .filter(
      (value): value is number => value !== null && Number.isFinite(value),
    )
    .sort((a, b) => a - b);
  if (sorted.length === 0) return null;

  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

function hashBytes(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }

  return hash.toString(16).padStart(8, "0");
}

function getUrlFamilyKey(url: string): string {
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split("/").filter(Boolean);
    parts.pop();
    return `${parsed.host}/${parts.join("/")}`;
  } catch {
    const [path] = url.split(/[?#]/, 1);
    const slashIndex = path.lastIndexOf("/");
    return slashIndex > -1 ? path.slice(0, slashIndex) : "";
  }
}

function getContentRangeTotalBytes(contentRange: string | null): number | null {
  if (!contentRange) return null;

  const match = contentRange.match(/\/(\d+)$/);
  if (!match) return null;

  const total = Number.parseInt(match[1], 10);
  return Number.isFinite(total) && total > 0 ? total : null;
}

function parseCueDurationFromLine(line: string, prefix: string): number | null {
  const raw = line.substring(prefix.length).trim().replace(/^:/, "");
  const attrs = parseTagAttributes(raw);
  const durationFromAttrs =
    toFiniteNumber(getTagAttribute(attrs, "DURATION")) ??
    toFiniteNumber(getTagAttribute(attrs, "TOTAL-DURATION")) ??
    toFiniteNumber(getTagAttribute(attrs, "TOTAL_DURATION"));
  if (durationFromAttrs !== null) return durationFromAttrs;

  const match = raw.match(/^[\s]*([0-9]+(?:\.[0-9]+)?)/);
  if (match && !raw.includes("/")) {
    return toFiniteNumber(match[1]);
  }

  if (raw.includes("/")) {
    const segments = raw.trim().split("/");
    const lastSegment = segments[segments.length - 1];
    return toFiniteNumber(lastSegment);
  }

  return null;
}

function getTagAttribute(
  attributes: Record<string, string>,
  name: string,
): string | undefined {
  const normalizedName = name.toLowerCase();
  const found = Object.entries(attributes).find(
    ([key]) => key.toLowerCase() === normalizedName,
  );

  return found?.[1];
}

function parseCueOutContTiming(line: string): {
  duration: number | null;
  elapsed: number | null;
} {
  const raw = line
    .substring("#EXT-X-CUE-OUT-CONT".length)
    .trim()
    .replace(/^:/, "");
  const attrs = parseTagAttributes(raw);
  const duration =
    toFiniteNumber(getTagAttribute(attrs, "DURATION")) ??
    toFiniteNumber(getTagAttribute(attrs, "TOTAL-DURATION")) ??
    toFiniteNumber(getTagAttribute(attrs, "TOTAL_DURATION"));
  const elapsed =
    toFiniteNumber(getTagAttribute(attrs, "ELAPSEDTIME")) ??
    toFiniteNumber(getTagAttribute(attrs, "ELAPSED"));

  if (duration !== null || elapsed !== null) {
    return { duration, elapsed };
  }

  const slashMatch = raw.match(
    /^\s*([0-9]+(?:\.[0-9]+)?)\s*\/\s*([0-9]+(?:\.[0-9]+)?)/,
  );
  if (slashMatch) {
    return {
      elapsed: toFiniteNumber(slashMatch[1]),
      duration: toFiniteNumber(slashMatch[2]),
    };
  }

  return { duration: null, elapsed: null };
}

class BitReader {
  private bitOffset = 0;

  private readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  readBit(): number {
    if (this.bitOffset >= this.bytes.length * 8) {
      throw new Error("Unexpected end of bitstream");
    }

    const byte = this.bytes[this.bitOffset >> 3];
    const bit = (byte >> (7 - (this.bitOffset & 7))) & 1;
    this.bitOffset += 1;
    return bit;
  }

  readBits(length: number): number {
    let value = 0;
    for (let index = 0; index < length; index++) {
      value = (value << 1) | this.readBit();
    }
    return value;
  }

  readUnsignedExpGolomb(): number {
    let zeroCount = 0;
    while (this.readBit() === 0) {
      zeroCount += 1;
    }

    const suffix = zeroCount > 0 ? this.readBits(zeroCount) : 0;
    return 2 ** zeroCount - 1 + suffix;
  }

  readSignedExpGolomb(): number {
    const value = this.readUnsignedExpGolomb();
    const sign = value % 2 === 0 ? -1 : 1;
    return sign * Math.ceil(value / 2);
  }
}

function removeEmulationPreventionBytes(bytes: Uint8Array): Uint8Array {
  const result = new Uint8Array(bytes.length);
  let resultIndex = 0;
  for (let index = 0; index < bytes.length; index++) {
    if (
      index >= 2 &&
      bytes[index] === 0x03 &&
      bytes[index - 1] === 0x00 &&
      bytes[index - 2] === 0x00
    ) {
      continue;
    }
    result[resultIndex] = bytes[index];
    resultIndex += 1;
  }

  return result.subarray(0, resultIndex);
}

function skipScalingList(reader: BitReader, size: number) {
  let lastScale = 8;
  let nextScale = 8;

  for (let index = 0; index < size; index++) {
    if (nextScale !== 0) {
      const deltaScale = reader.readSignedExpGolomb();
      nextScale = (lastScale + deltaScale + 256) % 256;
    }
    lastScale = nextScale === 0 ? lastScale : nextScale;
  }
}

function parseH264SpsInfo(nal: Uint8Array): H264CodecInfo | null {
  try {
    const data = removeEmulationPreventionBytes(nal.subarray(1));
    const reader = new BitReader(data);
    const profileIdc = reader.readBits(8);
    const constraintFlags = reader.readBits(8);
    const levelIdc = reader.readBits(8);
    reader.readUnsignedExpGolomb();

    let chromaFormatIdc = 1;
    if (H264_HIGH_PROFILES.has(profileIdc)) {
      chromaFormatIdc = reader.readUnsignedExpGolomb();
      if (chromaFormatIdc === 3) {
        reader.readBit();
      }
      reader.readUnsignedExpGolomb();
      reader.readUnsignedExpGolomb();
      reader.readBit();
      const seqScalingMatrixPresent = reader.readBit() === 1;
      if (seqScalingMatrixPresent) {
        const scalingListCount = chromaFormatIdc === 3 ? 12 : 8;
        for (let index = 0; index < scalingListCount; index++) {
          if (reader.readBit() === 1) {
            skipScalingList(reader, index < 6 ? 16 : 64);
          }
        }
      }
    }

    reader.readUnsignedExpGolomb();
    const picOrderCntType = reader.readUnsignedExpGolomb();
    if (picOrderCntType === 0) {
      reader.readUnsignedExpGolomb();
    } else if (picOrderCntType === 1) {
      reader.readBit();
      reader.readSignedExpGolomb();
      reader.readSignedExpGolomb();
      const cycleCount = reader.readUnsignedExpGolomb();
      for (let index = 0; index < cycleCount; index++) {
        reader.readSignedExpGolomb();
      }
    }

    reader.readUnsignedExpGolomb();
    reader.readBit();
    const picWidthInMbsMinus1 = reader.readUnsignedExpGolomb();
    const picHeightInMapUnitsMinus1 = reader.readUnsignedExpGolomb();
    const frameMbsOnlyFlag = reader.readBit();
    if (frameMbsOnlyFlag === 0) {
      reader.readBit();
    }
    reader.readBit();

    let frameCropLeftOffset = 0;
    let frameCropRightOffset = 0;
    let frameCropTopOffset = 0;
    let frameCropBottomOffset = 0;
    const frameCroppingFlag = reader.readBit();
    if (frameCroppingFlag === 1) {
      frameCropLeftOffset = reader.readUnsignedExpGolomb();
      frameCropRightOffset = reader.readUnsignedExpGolomb();
      frameCropTopOffset = reader.readUnsignedExpGolomb();
      frameCropBottomOffset = reader.readUnsignedExpGolomb();
    }

    const width = (picWidthInMbsMinus1 + 1) * 16;
    const height =
      (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16;
    let cropUnitX = 1;
    let cropUnitY = 2 - frameMbsOnlyFlag;
    if (chromaFormatIdc === 1) {
      cropUnitX = 2;
      cropUnitY = 2 * (2 - frameMbsOnlyFlag);
    } else if (chromaFormatIdc === 2) {
      cropUnitX = 2;
      cropUnitY = 2 - frameMbsOnlyFlag;
    }

    const parsedWidth =
      width - (frameCropLeftOffset + frameCropRightOffset) * cropUnitX;
    const parsedHeight =
      height - (frameCropTopOffset + frameCropBottomOffset) * cropUnitY;

    return {
      width: parsedWidth,
      height: parsedHeight,
      profileIdc,
      constraintFlags,
      levelIdc,
      spsHash: hashBytes(trimTrailingZeroBytes(nal)),
      ppsHash: null,
    };
  } catch {
    return null;
  }
}

function trimTrailingZeroBytes(bytes: Uint8Array): Uint8Array {
  let end = bytes.length;
  while (end > 1 && bytes[end - 1] === 0x00) {
    end -= 1;
  }
  return end === bytes.length ? bytes : bytes.subarray(0, end);
}

function getNalStartCodeLength(
  bytes: Uint8Array,
  index: number,
): number | null {
  if (
    index < bytes.length - 2 &&
    bytes[index] === 0x00 &&
    bytes[index + 1] === 0x00 &&
    bytes[index + 2] === 0x01
  ) {
    return 3;
  }

  if (
    index < bytes.length - 3 &&
    bytes[index] === 0x00 &&
    bytes[index + 1] === 0x00 &&
    bytes[index + 2] === 0x00 &&
    bytes[index + 3] === 0x01
  ) {
    return 4;
  }

  return null;
}

function parseNalInfo(
  bytes: Uint8Array,
  nalStart: number,
  nalEnd: number,
): {
  h264: H264CodecInfo | null;
  ppsHash: string | null;
} | null {
  if (nalStart >= nalEnd) return null;

  const nalType = bytes[nalStart] & 0x1f;
  if (nalType === 7) {
    return {
      h264: parseH264SpsInfo(bytes.subarray(nalStart, nalEnd)),
      ppsHash: null,
    };
  }
  if (nalType === 8) {
    return {
      h264: null,
      ppsHash: hashBytes(
        trimTrailingZeroBytes(bytes.subarray(nalStart, nalEnd)),
      ),
    };
  }

  return {
    h264: null,
    ppsHash: null,
  };
}

function findH264CodecInfo(bytes: Uint8Array): H264CodecInfo | null {
  let pendingNalStart: number | null = null;
  let h264: H264CodecInfo | null = null;
  let ppsHash: string | null = null;

  const applyNal = (nalStart: number, nalEnd: number) => {
    const parsed = parseNalInfo(bytes, nalStart, nalEnd);
    if (!parsed) {
      return {
        h264: null,
        ppsHash: null,
      };
    }

    return parsed;
  };

  for (let index = 0; index < bytes.length - 2; index++) {
    const startCodeLength = getNalStartCodeLength(bytes, index);
    if (startCodeLength === null) continue;

    if (pendingNalStart !== null) {
      const parsed = applyNal(pendingNalStart, index);
      h264 ??= parsed.h264;
      ppsHash ??= parsed.ppsHash;
      if (h264 && ppsHash) break;
    }

    pendingNalStart = index + startCodeLength;
    index += startCodeLength - 1;
  }

  if (pendingNalStart !== null && (!h264 || !ppsHash)) {
    const parsed = applyNal(pendingNalStart, bytes.length);
    h264 ??= parsed.h264;
    ppsHash ??= parsed.ppsHash;
  }

  const parsedH264 = h264;
  if (parsedH264 === null) return null;

  return { ...parsedH264, ppsHash };
}
function getTsPacketPayloadOffset(
  bytes: Uint8Array,
  packetOffset: number,
): number | null {
  const packetSize = 188;
  const adaptationFieldControl = (bytes[packetOffset + 3] >> 4) & 0x03;
  if (adaptationFieldControl !== 1 && adaptationFieldControl !== 3) return null;

  let payloadOffset = packetOffset + 4;
  if (adaptationFieldControl === 3) {
    payloadOffset += 1 + bytes[payloadOffset];
  }
  if (payloadOffset >= packetOffset + packetSize) return null;

  return payloadOffset;
}

function getTsPacketPid(bytes: Uint8Array, packetOffset: number): number {
  return ((bytes[packetOffset + 1] & 0x1f) << 8) | bytes[packetOffset + 2];
}

function readPsiSection(
  bytes: Uint8Array,
  packetOffset: number,
): Uint8Array | null {
  const payloadOffset = getTsPacketPayloadOffset(bytes, packetOffset);
  if (payloadOffset === null) return null;

  const payloadUnitStartIndicator = (bytes[packetOffset + 1] & 0x40) !== 0;
  const sectionOffset = payloadUnitStartIndicator
    ? payloadOffset + 1 + bytes[payloadOffset]
    : payloadOffset;
  if (sectionOffset + 3 > packetOffset + 188) return null;

  const sectionLength =
    ((bytes[sectionOffset + 1] & 0x0f) << 8) | bytes[sectionOffset + 2];
  const sectionEnd = sectionOffset + 3 + sectionLength;
  if (sectionEnd > packetOffset + 188) return null;

  return bytes.subarray(sectionOffset, sectionEnd);
}

function parsePatProgram(section: Uint8Array): {
  programNumber: number;
  pmtPid: number;
} | null {
  if (section[0] !== 0x00 || section.length < 12) return null;

  const sectionLength = ((section[1] & 0x0f) << 8) | section[2];
  const entriesEnd = Math.min(section.length, 3 + sectionLength - 4);
  for (let offset = 8; offset + 4 <= entriesEnd; offset += 4) {
    const programNumber = (section[offset] << 8) | section[offset + 1];
    if (programNumber === 0) continue;

    return {
      programNumber,
      pmtPid: ((section[offset + 2] & 0x1f) << 8) | section[offset + 3],
    };
  }

  return null;
}

function parsePmtInfo(
  section: Uint8Array,
): Pick<TsProgramInfo, "audioPid" | "pcrPid" | "streams" | "videoPid"> | null {
  if (section[0] !== 0x02 || section.length < 16) return null;

  const sectionLength = ((section[1] & 0x0f) << 8) | section[2];
  const pcrPid = ((section[8] & 0x1f) << 8) | section[9];
  const programInfoLength = ((section[10] & 0x0f) << 8) | section[11];
  let offset = 12 + programInfoLength;
  const entriesEnd = Math.min(section.length, 3 + sectionLength - 4);
  let videoPid: number | null = null;
  let audioPid: number | null = null;
  const streams: TsStreamInfo[] = [];

  while (offset + 5 <= entriesEnd) {
    const streamType = section[offset];
    const elementaryPid =
      ((section[offset + 1] & 0x1f) << 8) | section[offset + 2];
    const esInfoLength =
      ((section[offset + 3] & 0x0f) << 8) | section[offset + 4];
    streams.push({ pid: elementaryPid, streamType });
    if (videoPid === null && streamType === 0x1b) {
      videoPid = elementaryPid;
    } else if (audioPid === null && streamType === 0x0f) {
      audioPid = elementaryPid;
    }
    offset += 5 + esInfoLength;
  }

  return { audioPid, pcrPid, streams, videoPid };
}

function findTsSyncOffset(bytes: Uint8Array): number {
  const packetSize = 188;
  const maxStart = Math.min(packetSize - 1, bytes.length - 1);
  for (let offset = 0; offset <= maxStart; offset++) {
    if (bytes[offset] !== 0x47) continue;
    if (
      offset + packetSize >= bytes.length ||
      bytes[offset + packetSize] === 0x47
    ) {
      return offset;
    }
  }
  return 0;
}

function findTsProgramInfo(bytes: Uint8Array): TsProgramInfo {
  const packetSize = 188;
  let pmtPid: number | null = null;
  let programNumber: number | null = null;
  const syncOffset = findTsSyncOffset(bytes);

  for (
    let offset = syncOffset;
    offset + packetSize <= bytes.length;
    offset += packetSize
  ) {
    if (bytes[offset] !== 0x47) continue;

    const pid = getTsPacketPid(bytes, offset);
    const section = readPsiSection(bytes, offset);
    if (!section) continue;

    if (pid === 0x0000) {
      const program = parsePatProgram(section);
      if (program) {
        programNumber = program.programNumber;
        pmtPid = program.pmtPid;
      }
    } else if (pmtPid !== null && pid === pmtPid) {
      const pmt = parsePmtInfo(section);
      if (pmt) {
        return { programNumber, pmtPid, ...pmt };
      }
    }
  }

  return {
    audioPid: null,
    pcrPid: null,
    programNumber,
    pmtPid,
    streams: [],
    videoPid: null,
  };
}

function getProgramLayoutKey(program: TsProgramInfo): string | null {
  if (program.streams.length === 0) return null;

  const streams = program.streams
    .slice()
    .sort((a, b) => a.pid - b.pid)
    .map((stream) => `${stream.streamType.toString(16)}@${stream.pid}`)
    .join(",");
  return [
    `program=${program.programNumber ?? "?"}`,
    `pmt=${program.pmtPid ?? "?"}`,
    `pcr=${program.pcrPid ?? "?"}`,
    streams,
  ].join("|");
}

function extractTsPayload(bytes: Uint8Array, pid: number | null): Uint8Array {
  let payload = new Uint8Array(
    Math.max(1, Math.min(bytes.length, INITIAL_TS_PAYLOAD_BUFFER_BYTES)),
  );
  let payloadIndex = 0;
  const packetSize = 188;
  const syncOffset = findTsSyncOffset(bytes);

  const appendPayload = (chunk: Uint8Array) => {
    const requiredLength = payloadIndex + chunk.length;
    if (requiredLength > payload.length) {
      let nextLength = payload.length;
      while (nextLength < requiredLength) {
        nextLength *= 2;
      }
      const nextPayload = new Uint8Array(Math.min(nextLength, bytes.length));
      nextPayload.set(payload);
      payload = nextPayload;
    }
    payload.set(chunk, payloadIndex);
    payloadIndex += chunk.length;
  };

  for (
    let offset = syncOffset;
    offset + packetSize <= bytes.length;
    offset += packetSize
  ) {
    if (bytes[offset] !== 0x47) continue;
    if (pid !== null && getTsPacketPid(bytes, offset) !== pid) {
      continue;
    }

    let payloadOffset = getTsPacketPayloadOffset(bytes, offset);
    if (payloadOffset === null) continue;

    const payloadUnitStartIndicator = (bytes[offset + 1] & 0x40) !== 0;
    if (
      payloadUnitStartIndicator &&
      payloadOffset + 9 < offset + packetSize &&
      bytes[payloadOffset] === 0x00 &&
      bytes[payloadOffset + 1] === 0x00 &&
      bytes[payloadOffset + 2] === 0x01
    ) {
      payloadOffset += 9 + bytes[payloadOffset + 8];
    }
    if (payloadOffset >= offset + packetSize) continue;

    const chunk = bytes.subarray(payloadOffset, offset + packetSize);
    appendPayload(chunk);
  }

  return payload.subarray(0, payloadIndex);
}

function findAacAudioInfo(bytes: Uint8Array): AacAudioInfo | null {
  for (let index = 0; index + 7 <= bytes.length; index++) {
    if (bytes[index] !== 0xff || (bytes[index + 1] & 0xf0) !== 0xf0) {
      continue;
    }

    const sampleRateIndex = (bytes[index + 2] & 0x3c) >> 2;
    const sampleRate = ADTS_SAMPLE_RATES[sampleRateIndex];
    if (!sampleRate) continue;

    return {
      profile: ((bytes[index + 2] & 0xc0) >> 6) + 1,
      sampleRate,
      channelConfig:
        ((bytes[index + 2] & 0x01) << 2) | ((bytes[index + 3] & 0xc0) >> 6),
    };
  }

  return null;
}

function getH264CodecKey(h264: H264CodecInfo | null): string | null {
  if (!h264) return null;

  return [
    h264.width,
    h264.height,
    h264.profileIdc,
    h264.constraintFlags,
    h264.levelIdc,
  ].join("x");
}

function getAacAudioKey(audio: AacAudioInfo | null): string | null {
  if (!audio) return null;

  return [audio.profile, audio.sampleRate, audio.channelConfig].join("x");
}

function buildSegmentFingerprint(
  bytes: Uint8Array,
  options: {
    duration: number;
    totalBytes: number | null;
    url: string;
  },
): SegmentFingerprint | null {
  const program = findTsProgramInfo(bytes);
  const videoPayload =
    program.videoPid !== null
      ? extractTsPayload(bytes, program.videoPid)
      : null;
  const audioPayload =
    program.audioPid !== null
      ? extractTsPayload(bytes, program.audioPid)
      : null;
  const h264 = videoPayload ? findH264CodecInfo(videoPayload) : null;
  const audio = audioPayload ? findAacAudioInfo(audioPayload) : null;
  const duration = Math.max(0, options.duration);
  const bitrateKbps =
    options.totalBytes !== null && duration > 0
      ? (options.totalBytes * 8) / duration / 1000
      : null;

  if (!h264 && !audio && program.streams.length === 0 && bitrateKbps === null) {
    return null;
  }

  return {
    resolution: h264 ? { width: h264.width, height: h264.height } : null,
    h264CodecKey: getH264CodecKey(h264),
    spsHash: h264?.spsHash ?? null,
    ppsHash: h264?.ppsHash ?? null,
    audioKey: getAacAudioKey(audio),
    programLayoutKey: getProgramLayoutKey(program),
    bitrateKbps,
    urlFamilyKey: getUrlFamilyKey(options.url),
  };
}

function createTimeoutSignal(
  parentSignal: AbortSignal | undefined,
  budgetSignal?: AbortSignal,
): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const abortFromParent = () => controller.abort(parentSignal?.reason);
  const abortFromBudget = () => controller.abort(budgetSignal?.reason);

  if (parentSignal?.aborted) {
    abortFromParent();
  } else {
    parentSignal?.addEventListener("abort", abortFromParent, { once: true });
  }

  if (budgetSignal?.aborted) {
    abortFromBudget();
  } else {
    budgetSignal?.addEventListener("abort", abortFromBudget, { once: true });
  }

  const timeout = setTimeout(() => {
    controller.abort();
  }, MEDIA_FINGERPRINT_PROBE_TIMEOUT_MS);

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timeout);
      parentSignal?.removeEventListener("abort", abortFromParent);
      budgetSignal?.removeEventListener("abort", abortFromBudget);
    },
  };
}

async function readPartialResponseBytes(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    return new Uint8Array(buffer.slice(0, maxBytes));
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalRead = 0;

  try {
    while (totalRead < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - totalRead;
      const slice =
        value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      totalRead += slice.byteLength;
      if (totalRead >= maxBytes) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  if (totalRead === 0) return null;
  const combined = new Uint8Array(totalRead);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function probeSegmentFingerprint(
  segment: SegmentTimelineEntry,
  options: {
    signal?: AbortSignal;
    budgetSignal?: AbortSignal;
    byteLength: number;
    cache: Map<string, SegmentFingerprint | null>;
  },
): Promise<SegmentFingerprint | null> {
  const cacheKey = segment.byteRange
    ? `${segment.url}#bytes=${segment.byteRange.offset}+${segment.byteRange.length}`
    : segment.url;

  if (options.cache.has(cacheKey)) {
    const cached = options.cache.get(cacheKey) ?? null;
    options.cache.delete(cacheKey);
    options.cache.set(cacheKey, cached);
    return cached;
  }

  if (options.signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  if (options.budgetSignal?.aborted) {
    return null;
  }

  const rangeStart = segment.byteRange?.offset ?? 0;
  const maxProbeLength = segment.byteRange
    ? Math.min(options.byteLength, segment.byteRange.length)
    : options.byteLength;
  const rangeEnd = rangeStart + Math.max(0, maxProbeLength - 1);

  const timeoutSignal = createTimeoutSignal(
    options.signal,
    options.budgetSignal,
  );
  try {
    const response = await fetch(segment.url, {
      headers: {
        Range: `bytes=${rangeStart}-${rangeEnd}`,
      },
      signal: timeoutSignal.signal,
    });

    if (!response.ok) {
      options.cache.set(cacheKey, null);
      return null;
    }

    let bytes: Uint8Array | null = null;
    let totalBytes: number | null = segment.byteRange?.length ?? null;

    if (response.status === 206) {
      totalBytes ??= getContentRangeTotalBytes(
        response.headers.get("Content-Range"),
      );
      bytes = new Uint8Array(await response.arrayBuffer());
    } else if (response.status === 200) {
      const contentLength = Number.parseInt(
        response.headers.get("Content-Length") ?? "",
        10,
      );
      totalBytes ??=
        Number.isFinite(contentLength) && contentLength > 0
          ? contentLength
          : null;
      bytes = await readPartialResponseBytes(
        response,
        rangeStart + maxProbeLength,
      );
      if (bytes && rangeStart > 0) {
        bytes =
          bytes.byteLength > rangeStart ? bytes.subarray(rangeStart) : null;
      }
    } else {
      await response.body?.cancel();
      options.cache.set(cacheKey, null);
      return null;
    }

    if (!bytes || bytes.byteLength === 0) {
      options.cache.set(cacheKey, null);
      return null;
    }

    const fingerprint = buildSegmentFingerprint(bytes, {
      duration: segment.end - segment.start,
      totalBytes,
      url: segment.url,
    });
    options.cache.set(cacheKey, fingerprint);
    if (options.cache.size > MEDIA_FINGERPRINT_PROBE_CACHE_LIMIT) {
      const firstKey = options.cache.keys().next().value;
      if (firstKey) {
        options.cache.delete(firstKey);
      }
    }
    return fingerprint;
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      if (options.signal?.aborted) {
        throw err;
      }
      if (options.budgetSignal?.aborted) {
        // Total startup probe budget expired: do not poison the cache so
        // background follow-up probing can inspect this segment later.
        return null;
      }
      options.cache.set(cacheKey, null);
      return null;
    }
    if (options.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    if (options.budgetSignal?.aborted) {
      return null;
    }
    options.cache.set(cacheKey, null);
    return null;
  } finally {
    timeoutSignal.cleanup();
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  mapper: (item: T) => Promise<R>,
  stopSignal?: AbortSignal,
): Promise<(R | undefined)[]> {
  const results = new Array<R | undefined>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        if (stopSignal?.aborted) {
          break;
        }
        const currentIndex = nextIndex;
        nextIndex += 1;
        results[currentIndex] = await mapper(items[currentIndex]);
      }
    }),
  );

  return results;
}

function resolveSegmentUrl(line: string, playlistUrl?: string): string {
  if (!playlistUrl) return line;
  try {
    return new URL(line, playlistUrl).toString();
  } catch {
    return line;
  }
}

function getNormalizedSegmentToken(url: string): string {
  const withoutQuery = url.split(/[?#]/, 1)[0];
  const slashIndex = withoutQuery.lastIndexOf("/");
  return slashIndex > -1 ? withoutQuery.slice(slashIndex + 1) : withoutQuery;
}

function buildDiscontinuityBlocks(
  segments: SegmentTimelineEntry[],
): DiscontinuityBlock[] {
  if (segments.length === 0) return [];

  const blocks: DiscontinuityBlock[] = [];
  let blockStartIndex = 0;

  const pushBlock = (startIndex: number, endIndex: number) => {
    const blockSegments = segments.slice(startIndex, endIndex + 1);
    if (blockSegments.length === 0) return;

    const first = blockSegments[0];
    const last = blockSegments[blockSegments.length - 1];
    const familyKey =
      getModalValue(blockSegments.map((seg) => getUrlFamilyKey(seg.url))) ??
      getUrlFamilyKey(first.url);
    const keyId = getModalValue(blockSegments.map((seg) => seg.keyId));
    const mapUri = getModalValue(blockSegments.map((seg) => seg.mapUri));

    blocks.push({
      groupIndex: first.discontinuityGroup,
      startIndex,
      endIndex,
      start: first.start,
      end: last.end,
      duration: Math.max(0, last.end - first.start),
      segments: blockSegments,
      urlFamilyKey: familyKey,
      keyId,
      mapUri,
    });
  };

  for (let index = 1; index < segments.length; index++) {
    if (
      segments[index].discontinuityGroup !==
      segments[index - 1].discontinuityGroup
    ) {
      pushBlock(blockStartIndex, index - 1);
      blockStartIndex = index;
    }
  }
  pushBlock(blockStartIndex, segments.length - 1);

  return blocks;
}

function getDominantTimelineKey(
  blocks: DiscontinuityBlock[],
  totalDuration: number,
  extractor: (block: DiscontinuityBlock) => string | null,
): {
  dominantKey: string | null;
  durationsByKey: Map<string, number>;
} {
  const durationsByKey = new Map<string, number>();
  for (const block of blocks) {
    const key = extractor(block);
    if (key === null) continue;
    durationsByKey.set(key, (durationsByKey.get(key) ?? 0) + block.duration);
  }

  let dominantKey: string | null = null;
  let dominantDuration = 0;
  for (const [key, duration] of durationsByKey.entries()) {
    if (duration > dominantDuration) {
      dominantDuration = duration;
      dominantKey = key;
    }
  }

  if (
    dominantKey === null ||
    totalDuration < MIN_DOMINANT_TIMELINE_SECONDS ||
    dominantDuration / totalDuration < DOMINANT_TIMELINE_SHARE_THRESHOLD
  ) {
    return { dominantKey: null, durationsByKey };
  }

  return { dominantKey, durationsByKey };
}

function inferStructuralDiscontinuitySkipRanges(
  segments: SegmentTimelineEntry[],
): SkipRange[] {
  const blocks = buildDiscontinuityBlocks(segments);
  if (blocks.length < 2) return [];

  const totalDuration = blocks.reduce((sum, block) => sum + block.duration, 0);
  if (totalDuration <= 0) return [];

  const ranges: SkipRange[] = [];
  const { dominantKey: dominantUrlFamily, durationsByKey: urlFamilyDurations } =
    getDominantTimelineKey(blocks, totalDuration, (block) =>
      block.urlFamilyKey.length > 0 ? block.urlFamilyKey : null,
    );
  const { dominantKey: dominantKeyId, durationsByKey: keyIdDurations } =
    getDominantTimelineKey(
      blocks,
      totalDuration,
      (block) => block.keyId ?? "NONE",
    );
  const { dominantKey: dominantMapUri, durationsByKey: mapUriDurations } =
    getDominantTimelineKey(
      blocks,
      totalDuration,
      (block) => block.mapUri ?? "NONE",
    );

  // Track repeated short discontinuity block signatures (e.g. identical spliced ad segments)
  const blockUrlSignatures = new Map<string, DiscontinuityBlock[]>();
  for (const block of blocks) {
    if (
      block.duration <= 0 ||
      block.duration > MAX_AD_BLOCK_DURATION_SECONDS ||
      block.duration >= totalDuration * 0.25 ||
      block.segments.length > MAX_ANOMALY_SEGMENTS
    ) {
      continue;
    }

    const signature =
      block.segments.length >= MIN_ANOMALY_SEGMENTS
        ? block.segments
            .map((segment) => getNormalizedSegmentToken(segment.url))
            .join("|")
        : block.segments
            .map((segment) => segment.url.split(/[?#]/, 1)[0])
            .join("|");
    if (!signature) continue;

    const list = blockUrlSignatures.get(signature);
    if (list) {
      list.push(block);
    } else {
      blockUrlSignatures.set(signature, [block]);
    }
  }

  for (const repeatedBlocks of blockUrlSignatures.values()) {
    if (repeatedBlocks.length < 2) continue;
    const repeatedTotalDuration = repeatedBlocks.reduce(
      (sum, block) => sum + block.duration,
      0,
    );
    if (repeatedTotalDuration / totalDuration <= 0.3) {
      for (const block of repeatedBlocks) {
        ranges.push({ start: block.start, end: block.end });
      }
    }
  }

  for (const block of blocks) {
    if (
      block.duration <= 0 ||
      block.duration > MAX_AD_BLOCK_DURATION_SECONDS ||
      block.segments.length > MAX_ANOMALY_SEGMENTS
    ) {
      continue;
    }

    // Foreign URL directory island between discontinuities
    if (
      dominantUrlFamily !== null &&
      block.urlFamilyKey.length > 0 &&
      block.urlFamilyKey !== dominantUrlFamily
    ) {
      const familyDuration = urlFamilyDurations.get(block.urlFamilyKey) ?? 0;
      if (familyDuration / totalDuration <= FOREIGN_ISLAND_MAX_TIMELINE_SHARE) {
        ranges.push({ start: block.start, end: block.end });
        continue;
      }
    }

    // Foreign #EXT-X-KEY island between discontinuities (e.g. unencrypted ad in AES-128 VOD)
    const blockKeyId = block.keyId ?? "NONE";
    if (dominantKeyId !== null && blockKeyId !== dominantKeyId) {
      const keyDuration = keyIdDurations.get(blockKeyId) ?? 0;
      if (keyDuration / totalDuration <= FOREIGN_ISLAND_MAX_TIMELINE_SHARE) {
        ranges.push({ start: block.start, end: block.end });
        continue;
      }
    }

    // Foreign #EXT-X-MAP init segment island between discontinuities
    const blockMapUri = block.mapUri ?? "NONE";
    if (dominantMapUri !== null && blockMapUri !== dominantMapUri) {
      const mapDuration = mapUriDurations.get(blockMapUri) ?? 0;
      if (mapDuration / totalDuration <= FOREIGN_ISLAND_MAX_TIMELINE_SHARE) {
        ranges.push({ start: block.start, end: block.end });
      }
    }
  }

  return mergeSkipRanges(ranges);
}

function resolveByteRangeTag(
  line: string,
  resolvedUri: string,
  nextOffsetByUri: Map<string, number>,
): ByteRangeSpec | null {
  const match = line.match(/^#EXT-X-BYTERANGE\s*:\s*(\d+)(?:@(\d+))?\s*$/i);
  if (!match) return null;

  const length = Number.parseInt(match[1], 10);
  if (!Number.isFinite(length) || length <= 0) return null;

  let offset: number;
  if (match[2] !== undefined) {
    offset = Number.parseInt(match[2], 10);
    if (!Number.isFinite(offset) || offset < 0) return null;
  } else {
    const implicitOffset = nextOffsetByUri.get(resolvedUri);
    if (implicitOffset === undefined) return null;
    offset = implicitOffset;
  }

  nextOffsetByUri.set(resolvedUri, offset + length);
  return { length, offset };
}

function parsePlaylistText(
  text: string,
  options: ParsePlaylistTextOptions = {},
): PlaylistParseResult {
  const lines = text.split(MANIFEST_LINE_BREAK).map((line) => line.trim());
  if (lines.length === 0) return { ranges: [], segments: [] };

  let currentTime = options.timelineStart ?? 0;
  let pendingSegmentDuration: number | null = null;
  let pendingByteRangeLine: string | null = null;
  let programDateTimeAnchorMs: number | null = null;
  let programDateTimeAnchorTimeline: number | null = null;
  let activeCueOutStart: number | null = null;
  let activeCueOutDuration = Number.NaN;
  let pendingDiscontinuity = false;
  let currentDiscontinuityGroup = 0;
  let currentKeyId: string | null = null;
  let currentMapUri: string | null = null;
  let hasEndList = false;
  const discontinuityBoundaries: number[] = [];
  const ranges: SkipRange[] = [];
  const segments: SegmentTimelineEntry[] = [];
  const activeDaterangeStarts = new Map<string, number>();
  const nextByteRangeOffsetByUri = new Map<string, number>();

  const findBoundedOpenRangeEnd = (start: number, fallbackEnd: number) => {
    const nextDiscontinuity = discontinuityBoundaries.find(
      (boundary) =>
        boundary > start && boundary - start <= MAX_AD_BLOCK_DURATION_SECONDS,
    );
    if (nextDiscontinuity !== undefined) {
      return nextDiscontinuity;
    }
    if (fallbackEnd - start <= MAX_AD_BLOCK_DURATION_SECONDS) {
      return fallbackEnd;
    }
    return start;
  };

  const closeCueOut = (
    end: number,
    closeOptions?: { explicitCueIn?: boolean; isEof?: boolean },
  ) => {
    if (activeCueOutStart === null) return;
    const explicitCueIn = closeOptions?.explicitCueIn ?? false;
    const isEof = closeOptions?.isEof ?? false;
    let cueOutEnd = end;

    if (Number.isFinite(activeCueOutDuration) && activeCueOutDuration > 0) {
      const actualDuration = end - activeCueOutStart;
      const maxAllowedDuration = Math.max(
        activeCueOutDuration * MAX_CUE_OUT_SLACK_RATIO,
        activeCueOutDuration + MAX_CUE_OUT_SLACK_SECONDS,
      );
      if (explicitCueIn && actualDuration <= maxAllowedDuration) {
        cueOutEnd = end;
      } else {
        cueOutEnd = Math.min(activeCueOutStart + activeCueOutDuration, end);
      }
    } else if (isEof && hasEndList) {
      cueOutEnd = findBoundedOpenRangeEnd(activeCueOutStart, end);
    }

    if (cueOutEnd > activeCueOutStart) {
      ranges.push({ start: activeCueOutStart, end: cueOutEnd });
    }
    activeCueOutStart = null;
    activeCueOutDuration = Number.NaN;
  };

  const closeDaterange = (id: string, end: number, isEof = false) => {
    const start = activeDaterangeStarts.get(id);
    if (start === undefined) return;
    const resolvedEnd =
      isEof && hasEndList ? findBoundedOpenRangeEnd(start, end) : end;
    if (resolvedEnd > start) {
      ranges.push({ start, end: resolvedEnd });
    }
    activeDaterangeStarts.delete(id);
  };

  const mapProgramDateTimeToTimeline = (rawDate: string | undefined) => {
    if (
      !rawDate ||
      programDateTimeAnchorMs === null ||
      programDateTimeAnchorTimeline === null
    ) {
      return null;
    }

    const dateMs = Date.parse(rawDate);
    if (!Number.isFinite(dateMs)) return null;

    return (
      programDateTimeAnchorTimeline + (dateMs - programDateTimeAnchorMs) / 1000
    );
  };

  for (const line of lines) {
    if (!line || line.startsWith("#")) {
      if (!line) {
        continue;
      }

      if (line.startsWith("#EXTINF")) {
        const raw = line.replace(/^#EXTINF:/, "");
        const commaIndex = raw.indexOf(",");
        const durationText = commaIndex > -1 ? raw.slice(0, commaIndex) : raw;
        pendingSegmentDuration = toFiniteNumber(durationText);
        continue;
      }

      if (line.startsWith("#EXT-X-ENDLIST")) {
        hasEndList = true;
        continue;
      }

      if (line.startsWith("#EXT-X-KEY")) {
        const attrs = parseTagAttributes(line.replace(/^#EXT-X-KEY/, ""));
        const method = (
          getTagAttribute(attrs, "METHOD") ?? "NONE"
        ).toUpperCase();
        if (method === "NONE") {
          currentKeyId = null;
        } else {
          const uri = getTagAttribute(attrs, "URI") ?? "";
          currentKeyId = `${method}:${uri}`;
        }
        continue;
      }

      if (line.startsWith("#EXT-X-MAP")) {
        const attrs = parseTagAttributes(line.replace(/^#EXT-X-MAP/, ""));
        currentMapUri = getTagAttribute(attrs, "URI") ?? null;
        continue;
      }

      if (line.startsWith("#EXT-X-BYTERANGE")) {
        pendingByteRangeLine = line;
        continue;
      }

      if (line.startsWith("#EXT-X-PROGRAM-DATE-TIME")) {
        const raw = line.replace(/^#EXT-X-PROGRAM-DATE-TIME:/, "");
        const dateMs = Date.parse(raw);
        if (Number.isFinite(dateMs)) {
          programDateTimeAnchorMs = dateMs;
          programDateTimeAnchorTimeline = currentTime;
        } else {
          programDateTimeAnchorMs = null;
          programDateTimeAnchorTimeline = null;
        }
        continue;
      }

      if (line.startsWith("#EXT-X-DISCONTINUITY")) {
        if (!line.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE")) {
          programDateTimeAnchorMs = null;
          programDateTimeAnchorTimeline = null;
          pendingDiscontinuity = true;
          if (segments.length > 0) {
            currentDiscontinuityGroup += 1;
            discontinuityBoundaries.push(currentTime);
          }
        }
        continue;
      }

      if (line.startsWith("#EXT-X-CUE-OUT-CONT")) {
        const { duration, elapsed } = parseCueOutContTiming(line);
        if (duration !== null && Number.isFinite(duration)) {
          activeCueOutDuration = duration;
        }
        if (elapsed !== null && Number.isFinite(elapsed)) {
          activeCueOutStart = currentTime - elapsed;
        } else if (activeCueOutStart === null) {
          activeCueOutStart = currentTime;
        }
        continue;
      }

      if (line.startsWith("#EXT-X-CUE-OUT")) {
        closeCueOut(currentTime);
        const duration = parseCueDurationFromLine(line, "#EXT-X-CUE-OUT");
        activeCueOutStart = currentTime;
        activeCueOutDuration = duration ?? Number.NaN;
        continue;
      }

      if (line.startsWith("#EXT-X-CUE-SPAN")) {
        const duration = parseCueDurationFromLine(line, "#EXT-X-CUE-SPAN");
        if (duration !== null && duration > 0) {
          ranges.push({ start: currentTime, end: currentTime + duration });
        }
        continue;
      }

      if (line.startsWith("#EXT-X-CUE-IN")) {
        closeCueOut(currentTime, { explicitCueIn: true });
        continue;
      }

      if (line.startsWith("#EXT-X-DATERANGE")) {
        const attrs = parseTagAttributes(line.replace(/^#EXT-X-DATERANGE/, ""));
        const id = attrs.ID;
        const isClosingExisting = Boolean(id && activeDaterangeStarts.has(id));
        if (!isAdLikeDaterange(attrs) && !isClosingExisting) {
          continue;
        }

        const duration =
          toFiniteNumber(attrs.DURATION) ??
          toFiniteNumber(attrs["PLANNED-DURATION"]);
        const startDate = attrs["START-DATE"];
        const endDate = attrs["END-DATE"];
        const mappedStart = mapProgramDateTimeToTimeline(startDate);
        const rangeStart = mappedStart ?? currentTime;

        if (isClosingExisting && id && attrs["SCTE35-IN"]) {
          closeDaterange(id, currentTime);
          continue;
        }

        if (duration !== null && Number.isFinite(duration)) {
          ranges.push({
            start: rangeStart,
            end: rangeStart + duration,
          });
          if (id) activeDaterangeStarts.delete(id);
          continue;
        }

        if (startDate && endDate) {
          const startMs = Date.parse(startDate);
          const endMs = Date.parse(endDate);
          if (
            Number.isFinite(startMs) &&
            Number.isFinite(endMs) &&
            endMs > startMs
          ) {
            const mappedEnd = mapProgramDateTimeToTimeline(endDate);
            ranges.push({
              start: rangeStart,
              end: mappedEnd ?? rangeStart + (endMs - startMs) / 1000,
            });
            if (id) activeDaterangeStarts.delete(id);
            continue;
          }
        }

        if (id) {
          if (activeDaterangeStarts.has(id)) {
            closeDaterange(id, currentTime);
          } else {
            activeDaterangeStarts.set(id, rangeStart);
          }
        }
        continue;
      }

      continue;
    }

    if (pendingSegmentDuration !== null) {
      const start = currentTime;
      currentTime += pendingSegmentDuration;
      const resolvedUrl = resolveSegmentUrl(line, options.playlistUrl);
      const byteRange = pendingByteRangeLine
        ? resolveByteRangeTag(
            pendingByteRangeLine,
            resolvedUrl,
            nextByteRangeOffsetByUri,
          )
        : null;
      segments.push({
        start,
        end: currentTime,
        url: resolvedUrl,
        byteRange,
        startsAfterDiscontinuity: pendingDiscontinuity,
        discontinuityGroup: currentDiscontinuityGroup,
        keyId: currentKeyId,
        mapUri: currentMapUri,
      });
      pendingSegmentDuration = null;
      pendingByteRangeLine = null;
      pendingDiscontinuity = false;
    }
  }

  closeCueOut(currentTime, { isEof: true });

  activeDaterangeStarts.forEach((_start, id) => {
    closeDaterange(id, currentTime, true);
  });

  const structuralRanges = inferStructuralDiscontinuitySkipRanges(segments);

  return {
    ranges: mergeSkipRanges([...ranges, ...structuralRanges]),
    segments,
  };
}

function isMediaFingerprintProbeEnabled(
  options: ParsePlaylistTextOptions,
): boolean {
  return (
    options.enableMediaFingerprintProbe ??
    options.enableResolutionProbe ??
    false
  );
}

function getMediaFingerprintProbeByteLength(
  options: ParsePlaylistTextOptions,
): number {
  return (
    options.mediaFingerprintProbeByteLength ??
    options.resolutionProbeByteLength ??
    DEFAULT_RESOLUTION_PROBE_BYTES
  );
}

function buildFingerprintBaseline(
  fingerprints: (SegmentFingerprint | null)[],
): FingerprintBaseline | null {
  const usable = fingerprints.filter(
    (fingerprint): fingerprint is SegmentFingerprint => fingerprint !== null,
  );
  if (usable.length < MIN_ANOMALY_SEGMENTS) return null;

  return {
    resolution: getModalResolution(
      usable.map((fingerprint) => fingerprint.resolution),
    ),
    h264CodecKey: getModalValue(
      usable.map((fingerprint) => fingerprint.h264CodecKey),
    ),
    spsHash: getModalValue(usable.map((fingerprint) => fingerprint.spsHash)),
    ppsHash: getModalValue(usable.map((fingerprint) => fingerprint.ppsHash)),
    audioKey: getModalValue(usable.map((fingerprint) => fingerprint.audioKey)),
    programLayoutKey: getModalValue(
      usable.map((fingerprint) => fingerprint.programLayoutKey),
    ),
    bitrateKbps: getMedianNumber(
      usable.map((fingerprint) => fingerprint.bitrateKbps),
    ),
    urlFamilyKey: getModalValue(
      usable.map((fingerprint) => fingerprint.urlFamilyKey),
    ),
  };
}

function compareNullableValue(
  left: string | null,
  right: string | null,
): boolean {
  return left !== null && right !== null && left !== right;
}

function getSegmentAnomalyEvidence(
  fingerprint: SegmentFingerprint | null,
  baseline: FingerprintBaseline,
): SegmentAnomalyEvidence {
  if (!fingerprint) return { strong: 0, weak: 0 };

  let strong = 0;
  let weak = 0;
  if (!sameResolution(fingerprint.resolution, baseline.resolution)) {
    if (fingerprint.resolution && baseline.resolution) {
      strong += 1;
    }
  }
  if (compareNullableValue(fingerprint.h264CodecKey, baseline.h264CodecKey)) {
    strong += 1;
  }
  if (compareNullableValue(fingerprint.spsHash, baseline.spsHash)) {
    strong += 1;
  }
  if (compareNullableValue(fingerprint.ppsHash, baseline.ppsHash)) {
    // Chunked VOD encoders frequently vary pic_init_qp in PPS across segments
    // while keeping SPS, resolution, codec, audio, and PID layout identical.
    weak += 1;
  }
  if (compareNullableValue(fingerprint.audioKey, baseline.audioKey)) {
    strong += 1;
  }
  if (
    compareNullableValue(
      fingerprint.programLayoutKey,
      baseline.programLayoutKey,
    )
  ) {
    strong += 1;
  }
  if (
    fingerprint.bitrateKbps !== null &&
    baseline.bitrateKbps !== null &&
    baseline.bitrateKbps > 0 &&
    Math.abs(fingerprint.bitrateKbps - baseline.bitrateKbps) /
      baseline.bitrateKbps >=
      BITRATE_ANOMALY_RATIO
  ) {
    weak += 1;
  }
  if (compareNullableValue(fingerprint.urlFamilyKey, baseline.urlFamilyKey)) {
    weak += 1;
  }

  return { strong, weak };
}

function isAnomalousSegment(evidence: SegmentAnomalyEvidence): boolean {
  return evidence.strong > 0 || evidence.weak >= 2;
}

function overlapsSkipRanges(
  start: number,
  end: number,
  ranges: SkipRange[],
): boolean {
  const epsilon = 0.01;
  return ranges.some(
    (range) => start < range.end - epsilon && end > range.start + epsilon,
  );
}

function selectBaselineSegments(
  segments: SegmentTimelineEntry[],
  blocks: DiscontinuityBlock[],
  playbackTime: number,
  excludedRanges: SkipRange[],
): SegmentTimelineEntry[] {
  const totalDuration = blocks.reduce((sum, block) => sum + block.duration, 0);
  const { dominantKey: dominantUrlFamily } = getDominantTimelineKey(
    blocks,
    totalDuration,
    (block) => (block.urlFamilyKey.length > 0 ? block.urlFamilyKey : null),
  );
  const { dominantKey: dominantKeyId } = getDominantTimelineKey(
    blocks,
    totalDuration,
    (block) => block.keyId ?? "NONE",
  );

  const isEligibleSegment = (segment: SegmentTimelineEntry) => {
    if (overlapsSkipRanges(segment.start, segment.end, excludedRanges)) {
      return false;
    }
    if (
      dominantUrlFamily !== null &&
      getUrlFamilyKey(segment.url) !== dominantUrlFamily
    ) {
      return false;
    }
    if (dominantKeyId !== null && (segment.keyId ?? "NONE") !== dominantKeyId) {
      return false;
    }
    return true;
  };

  if (blocks.length >= 2) {
    const candidateBlocks = blocks
      .map((block) => ({
        block,
        eligibleSegments: block.segments.filter(isEligibleSegment),
      }))
      .filter((entry) => entry.eligibleSegments.length > 0);

    // Long blocks (> 60s) are guaranteed main content; otherwise sample at most
    // 2 segments per block across multiple blocks to prevent any single ad block
    // from poisoning the modal baseline.
    const sortedBlocks = candidateBlocks.slice().sort((left, right) => {
      const leftLong =
        left.block.duration > MAX_AD_BLOCK_DURATION_SECONDS ? 1 : 0;
      const rightLong =
        right.block.duration > MAX_AD_BLOCK_DURATION_SECONDS ? 1 : 0;
      if (leftLong !== rightLong) return rightLong - leftLong;

      const leftBefore = left.block.end <= playbackTime ? 1 : 0;
      const rightBefore = right.block.end <= playbackTime ? 1 : 0;
      if (leftBefore !== rightBefore) return rightBefore - leftBefore;

      const leftDistance =
        left.block.end <= playbackTime
          ? playbackTime - left.block.end
          : Math.max(0, left.block.start - playbackTime);
      const rightDistance =
        right.block.end <= playbackTime
          ? playbackTime - right.block.end
          : Math.max(0, right.block.start - playbackTime);
      return (
        leftDistance - rightDistance ||
        right.block.duration - left.block.duration
      );
    });

    const selected: SegmentTimelineEntry[] = [];
    for (const { block, eligibleSegments } of sortedBlocks) {
      if (selected.length >= BASELINE_SAMPLE_LIMIT) break;

      const isLongBlock =
        block.duration > MAX_AD_BLOCK_DURATION_SECONDS ||
        eligibleSegments.length > MAX_ANOMALY_SEGMENTS ||
        candidateBlocks.length <= 2;
      const perBlockLimit = isLongBlock
        ? BASELINE_SAMPLE_LIMIT - selected.length
        : Math.min(
            MAX_BASELINE_SAMPLES_PER_SHORT_BLOCK,
            BASELINE_SAMPLE_LIMIT - selected.length,
          );

      const orderedSegments =
        block.end <= playbackTime
          ? eligibleSegments
              .filter((seg) => seg.end <= playbackTime)
              .slice(-perBlockLimit)
          : eligibleSegments.slice(0, perBlockLimit);
      for (const seg of orderedSegments) {
        selected.push(seg);
        if (selected.length >= BASELINE_SAMPLE_LIMIT) break;
      }
    }

    if (selected.length >= MIN_ANOMALY_SEGMENTS) {
      return selected;
    }
  }

  const eligibleAll = segments.filter(isEligibleSegment);
  const previous = eligibleAll
    .filter((segment) => segment.end <= playbackTime)
    .slice(-BASELINE_SAMPLE_LIMIT);
  if (previous.length >= MIN_ANOMALY_SEGMENTS) {
    return previous;
  }

  return eligibleAll.slice(0, BASELINE_SAMPLE_LIMIT);
}

function hasCandidateDiscontinuityBlocks(
  blocks: DiscontinuityBlock[],
  existingRanges: SkipRange[],
): boolean {
  if (blocks.length < 2) return false;
  return blocks.some((block) => {
    const isCandidate =
      block.groupIndex > 0 ||
      (block.groupIndex === 0 &&
        block.duration <= MAX_AD_BLOCK_DURATION_SECONDS);
    if (!isCandidate) return false;
    if (
      block.duration > MAX_AD_BLOCK_DURATION_SECONDS ||
      block.segments.length > MAX_ANOMALY_SEGMENTS
    ) {
      return false;
    }
    return !overlapsSkipRanges(block.start, block.end, existingRanges);
  });
}

async function inferMediaFingerprintSkipRanges(
  segments: SegmentTimelineEntry[],
  options: ParsePlaylistTextOptions,
  existingRanges: SkipRange[] = [],
): Promise<{ ranges: SkipRange[]; hasUnprobedCandidates: boolean }> {
  if (segments.length === 0) {
    return { ranges: [], hasUnprobedCandidates: false };
  }

  const blocks = buildDiscontinuityBlocks(segments);
  if (blocks.length < 2) {
    return { ranges: [], hasUnprobedCandidates: false };
  }

  if (!isMediaFingerprintProbeEnabled(options)) {
    return {
      ranges: [],
      hasUnprobedCandidates: hasCandidateDiscontinuityBlocks(
        blocks,
        existingRanges,
      ),
    };
  }

  const signal = options.signal;
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  const byteLength = getMediaFingerprintProbeByteLength(options);
  const playbackTime = Math.max(0, options.playbackTime ?? 0);
  const lookbackSeconds = Math.max(
    0,
    options.probeLookbackSeconds ?? DEFAULT_MEDIA_FINGERPRINT_LOOKBACK_SECONDS,
  );
  const windowSeconds = Math.max(
    0,
    options.probeWindowSeconds ??
      DEFAULT_MEDIA_FINGERPRINT_PROBE_WINDOW_SECONDS,
  );
  const probeStartTime =
    playbackTime > 0 ? Math.max(0, playbackTime - lookbackSeconds) : 0;
  const probeEndTime = playbackTime + windowSeconds;
  const maxTotalProbeDurationMs = options.maxTotalProbeDurationMs;
  const probeStartedAt =
    typeof performance !== "undefined" ? performance.now() : Date.now();
  const hasFiniteBudget =
    maxTotalProbeDurationMs !== undefined &&
    Number.isFinite(maxTotalProbeDurationMs);
  const isDeadlineExceeded = () => {
    if (!hasFiniteBudget) {
      return false;
    }
    const now =
      typeof performance !== "undefined" ? performance.now() : Date.now();
    return now - probeStartedAt >= maxTotalProbeDurationMs;
  };

  const candidateBlocks: DiscontinuityBlock[] = [];
  for (const block of blocks) {
    const isCandidateDiscontinuityBlock =
      block.groupIndex > 0 ||
      (block.groupIndex === 0 &&
        blocks.length >= 2 &&
        block.duration <= MAX_AD_BLOCK_DURATION_SECONDS);
    if (!isCandidateDiscontinuityBlock) continue;
    if (
      block.duration > MAX_AD_BLOCK_DURATION_SECONDS ||
      block.segments.length > MAX_ANOMALY_SEGMENTS
    ) {
      continue;
    }
    if (overlapsSkipRanges(block.start, block.end, existingRanges)) {
      continue;
    }
    candidateBlocks.push(block);
  }

  if (candidateBlocks.length === 0) {
    return { ranges: [], hasUnprobedCandidates: false };
  }

  const inWindowCandidates = candidateBlocks.filter(
    (block) => block.end > probeStartTime && block.start <= probeEndTime,
  );
  let hasUnprobedCandidates =
    inWindowCandidates.length < candidateBlocks.length;
  if (inWindowCandidates.length === 0) {
    return { ranges: [], hasUnprobedCandidates };
  }

  if (hasFiniteBudget && maxTotalProbeDurationMs <= 0) {
    return { ranges: [], hasUnprobedCandidates: true };
  }

  const baselineSegments = selectBaselineSegments(
    segments,
    blocks,
    playbackTime,
    existingRanges,
  );
  if (baselineSegments.length < MIN_ANOMALY_SEGMENTS) {
    return { ranges: [], hasUnprobedCandidates };
  }

  const budgetController = hasFiniteBudget ? new AbortController() : undefined;
  let budgetExpired = false;
  const budgetTimer =
    budgetController && hasFiniteBudget
      ? setTimeout(() => {
          budgetExpired = true;
          budgetController.abort();
        }, maxTotalProbeDurationMs)
      : undefined;

  const probe = (segment: SegmentTimelineEntry) =>
    probeSegmentFingerprint(segment, {
      signal,
      budgetSignal: budgetController?.signal,
      byteLength,
      cache: mediaFingerprintProbeCache,
    });

  try {
    const baselineFingerprints = await mapWithConcurrency(
      baselineSegments,
      MEDIA_FINGERPRINT_PROBE_CONCURRENCY,
      probe,
      budgetController?.signal,
    );
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const baseline = buildFingerprintBaseline(
      baselineFingerprints.map((item) => item ?? null),
    );
    if (!baseline) {
      return { ranges: [], hasUnprobedCandidates: true };
    }

    const ranges: SkipRange[] = [...existingRanges];
    let checkedDiscontinuities = 0;

    for (const block of inWindowCandidates) {
      if (budgetExpired || isDeadlineExceeded()) {
        hasUnprobedCandidates = true;
        break;
      }

      checkedDiscontinuities += 1;
      if (checkedDiscontinuities > DISCONTINUITY_PROBE_LIMIT) {
        hasUnprobedCandidates = true;
        break;
      }

      const candidateSegments = block.segments;
      const initialCount = Math.min(
        candidateSegments.length,
        INITIAL_CANDIDATE_PROBE_SEGMENTS,
      );
      const initialFingerprints = await mapWithConcurrency(
        candidateSegments.slice(0, initialCount),
        MEDIA_FINGERPRINT_PROBE_CONCURRENCY,
        probe,
        budgetController?.signal,
      );
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      const firstFingerprint = initialFingerprints[0] ?? null;
      if ((budgetExpired || isDeadlineExceeded()) && !firstFingerprint) {
        hasUnprobedCandidates = true;
        break;
      }

      const firstEvidence = getSegmentAnomalyEvidence(
        firstFingerprint,
        baseline,
      );
      if (!isAnomalousSegment(firstEvidence)) {
        if (budgetExpired || isDeadlineExceeded()) {
          hasUnprobedCandidates = true;
          break;
        }
        continue;
      }

      const remainingFingerprints =
        candidateSegments.length > initialCount &&
        !budgetExpired &&
        !isDeadlineExceeded()
          ? await mapWithConcurrency(
              candidateSegments.slice(initialCount),
              MEDIA_FINGERPRINT_PROBE_CONCURRENCY,
              probe,
              budgetController?.signal,
            )
          : [];
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      const blockCutShortByBudget =
        (budgetExpired || isDeadlineExceeded()) &&
        candidateSegments.length > initialCount;
      if (blockCutShortByBudget) {
        hasUnprobedCandidates = true;
      }

      const candidateFingerprints = [
        ...initialFingerprints.map((item) => item ?? null),
        ...remainingFingerprints.map((item) => item ?? null),
      ];
      const anomalySegments: SegmentTimelineEntry[] = [];
      let hasStrongAnomaly = false;

      for (
        let probeIndex = 0;
        probeIndex < candidateSegments.length;
        probeIndex++
      ) {
        const currentSegment = candidateSegments[probeIndex];
        const fingerprint = candidateFingerprints[probeIndex] ?? null;
        const evidence = getSegmentAnomalyEvidence(fingerprint, baseline);

        if (isAnomalousSegment(evidence)) {
          hasStrongAnomaly ||= evidence.strong > 0;
          anomalySegments.push(currentSegment);
          continue;
        }

        // Bridge a short tail segment (< 1.25s) at the end of an anomalous
        // discontinuity block when it does not match the main content's SPS hash.
        const isLastSegmentInBlock =
          probeIndex === candidateSegments.length - 1;
        const tailDuration = currentSegment.end - currentSegment.start;
        const matchesBaselineSps =
          fingerprint?.spsHash !== null &&
          fingerprint?.spsHash !== undefined &&
          baseline.spsHash !== null &&
          fingerprint.spsHash === baseline.spsHash;
        if (
          isLastSegmentInBlock &&
          anomalySegments.length >= MIN_ANOMALY_SEGMENTS &&
          tailDuration <= MAX_TAIL_SEGMENT_BRIDGE_SECONDS &&
          !matchesBaselineSps
        ) {
          anomalySegments.push(currentSegment);
        }
        break;
      }

      if (anomalySegments.length > 0) {
        const first = anomalySegments[0];
        const last = anomalySegments[anomalySegments.length - 1];
        const anomalyDuration = last.end - first.start;
        const abutsPreviousAnomaly = ranges.some(
          (range) => Math.abs(range.end - first.start) <= 0.05,
        );

        if (
          anomalySegments.length >= MIN_ANOMALY_SEGMENTS ||
          (hasStrongAnomaly && anomalyDuration >= MIN_STRONG_ANOMALY_SECONDS) ||
          (abutsPreviousAnomaly && hasStrongAnomaly)
        ) {
          ranges.push({ start: first.start, end: last.end });
        }
      }

      if (budgetExpired || isDeadlineExceeded()) {
        hasUnprobedCandidates = true;
        break;
      }
    }

    return {
      ranges: mergeSkipRanges(ranges),
      hasUnprobedCandidates,
    };
  } finally {
    if (budgetTimer !== undefined) {
      clearTimeout(budgetTimer);
    }
  }
}

async function buildSkipRangesFromPlaylistTextWithStatus(
  text: string,
  options: ParsePlaylistTextOptions = {},
): Promise<SkipRangeParseStatusResult> {
  const result = parsePlaylistText(text, options);
  const mediaFingerprintResult = await inferMediaFingerprintSkipRanges(
    result.segments,
    options,
    result.ranges,
  );

  return {
    ranges: mergeSkipRanges([
      ...result.ranges,
      ...mediaFingerprintResult.ranges,
    ]),
    hasUnprobedCandidates: mediaFingerprintResult.hasUnprobedCandidates,
  };
}

async function buildSkipRangesFromPlaylistText(
  text: string,
  options: ParsePlaylistTextOptions = {},
): Promise<SkipRange[]> {
  const result = await buildSkipRangesFromPlaylistTextWithStatus(text, options);
  return result.ranges;
}

interface ActiveKeyTag {
  rawLine: string;
  rawAttrs: string;
  method: string;
  hasExplicitIv: boolean;
}

interface ParsedRewriteSegment {
  start: number;
  end: number;
  duration: number;
  originalSn: number;
  extinfLine: string;
  uriLine: string;
  byteRangeLine: string | null;
  startsAfterDiscontinuity: boolean;
  activeKey: ActiveKeyTag | null;
  activeMapLine: string | null;
  segmentTags: string[];
  stripped: boolean;
}

function isAdCueTagLine(line: string): boolean {
  if (
    line.startsWith("#EXT-X-CUE-OUT") ||
    line.startsWith("#EXT-X-CUE-IN") ||
    line.startsWith("#EXT-X-CUE-SPAN")
  ) {
    return true;
  }
  if (line.startsWith("#EXT-X-DATERANGE")) {
    const attrs = parseTagAttributes(line.replace(/^#EXT-X-DATERANGE/, ""));
    return isAdLikeDaterange(attrs);
  }
  return false;
}

function subtractRanges(
  source: SkipRange,
  removed: { start: number; end: number }[],
): SkipRange[] {
  let remaining: SkipRange[] = [{ start: source.start, end: source.end }];
  for (const cut of removed) {
    const next: SkipRange[] = [];
    for (const piece of remaining) {
      if (cut.end <= piece.start || cut.start >= piece.end) {
        next.push(piece);
        continue;
      }
      if (cut.start > piece.start) {
        next.push({ start: piece.start, end: cut.start });
      }
      if (cut.end < piece.end) {
        next.push({ start: cut.end, end: piece.end });
      }
    }
    remaining = next;
  }
  return remaining.filter((piece) => piece.end - piece.start > 0.1);
}

export function mapOriginalTimeToStrippedTime(
  time: number,
  strippedRanges: StrippedAdSegmentRange[],
): number {
  if (!Number.isFinite(time) || time <= 0) return 0;
  if (strippedRanges.length === 0) return time;

  let removedBefore = 0;
  for (const range of strippedRanges) {
    if (time <= range.originalStart) {
      break;
    }
    if (time < range.originalEnd) {
      return Math.max(0, range.strippedCutTime);
    }
    removedBefore += range.duration;
  }

  return Math.max(0, time - removedBefore);
}

export function mapStrippedTimeToOriginalTime(
  time: number,
  strippedRanges: StrippedAdSegmentRange[],
): number {
  if (!Number.isFinite(time) || time < 0) return 0;
  if (strippedRanges.length === 0) return time;

  let originalTime = time;
  for (const range of strippedRanges) {
    if (range.strippedCutTime <= time + 1e-6) {
      originalTime += range.duration;
    } else {
      break;
    }
  }

  return originalTime;
}

export function stripSkipRangesFromPlaylistText(
  text: string,
  ranges: SkipRange[],
  options: { timelineStart?: number; playlistUrl?: string } = {},
): Omit<PlaylistRewriteResult, "rawRanges" | "hasUnprobedCandidates"> {
  const normalizedRanges = mergeSkipRanges(ranges);
  const unchanged = {
    playlistText: text,
    stripped: false,
    strippedRanges: [] as StrippedAdSegmentRange[],
    remainingRawRanges: normalizedRanges,
  };

  if (normalizedRanges.length === 0) {
    return unchanged;
  }

  const lines = text
    .split(MANIFEST_LINE_BREAK)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return unchanged;

  const isMasterPlaylist = lines.some((line) =>
    line.startsWith("#EXT-X-STREAM-INF"),
  );
  const hasEndList = lines.some((line) => line.startsWith("#EXT-X-ENDLIST"));
  if (isMasterPlaylist || !hasEndList) {
    return unchanged;
  }

  let mediaSequence = 0;
  let segmentIndex = 0;
  let currentTime = options.timelineStart ?? 0;
  let seenFirstSegmentOrSegmentTag = false;
  let pendingDuration: number | null = null;
  let pendingExtinfLine: string | null = null;
  let pendingByteRangeLine: string | null = null;
  let pendingDiscontinuity = false;
  let pendingSegmentTags: string[] = [];
  let currentKey: ActiveKeyTag | null = null;
  let currentMapLine: string | null = null;
  const headerLines: string[] = [];
  const parsedSegments: ParsedRewriteSegment[] = [];
  const nextByteRangeOffsetByUri = new Map<string, number>();

  for (const line of lines) {
    if (line.startsWith("#")) {
      if (line.startsWith("#EXT-X-ENDLIST")) {
        continue;
      }

      if (isAdCueTagLine(line)) {
        continue;
      }

      if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
        const parsedSeq = Number.parseInt(
          line.slice("#EXT-X-MEDIA-SEQUENCE:".length).trim(),
          10,
        );
        if (Number.isFinite(parsedSeq) && parsedSeq >= 0) {
          mediaSequence = parsedSeq;
        }
        headerLines.push(line);
        continue;
      }

      if (line.startsWith("#EXT-X-KEY")) {
        seenFirstSegmentOrSegmentTag = true;
        const rawAttrs = line.replace(/^#EXT-X-KEY\s*:\s*/, "").trim();
        const attrs = parseTagAttributes(rawAttrs);
        const method = (
          getTagAttribute(attrs, "METHOD") ?? "NONE"
        ).toUpperCase();
        const hasExplicitIv = getTagAttribute(attrs, "IV") !== undefined;
        currentKey = {
          rawLine: line,
          rawAttrs,
          method,
          hasExplicitIv,
        };
        continue;
      }

      if (line.startsWith("#EXT-X-MAP")) {
        seenFirstSegmentOrSegmentTag = true;
        currentMapLine = line;
        continue;
      }

      if (
        line.startsWith("#EXT-X-DISCONTINUITY") &&
        !line.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE")
      ) {
        seenFirstSegmentOrSegmentTag = true;
        pendingDiscontinuity = true;
        continue;
      }

      if (line.startsWith("#EXTINF")) {
        seenFirstSegmentOrSegmentTag = true;
        const raw = line.replace(/^#EXTINF:/, "");
        const commaIndex = raw.indexOf(",");
        const durationText = commaIndex > -1 ? raw.slice(0, commaIndex) : raw;
        pendingDuration = toFiniteNumber(durationText);
        pendingExtinfLine = line;
        continue;
      }

      if (line.startsWith("#EXT-X-BYTERANGE")) {
        seenFirstSegmentOrSegmentTag = true;
        pendingByteRangeLine = line;
        continue;
      }

      if (
        line.startsWith("#EXT-X-PROGRAM-DATE-TIME") ||
        line.startsWith("#EXT-X-BITRATE")
      ) {
        seenFirstSegmentOrSegmentTag = true;
        pendingSegmentTags.push(line);
        continue;
      }

      if (!seenFirstSegmentOrSegmentTag) {
        headerLines.push(line);
      } else {
        pendingSegmentTags.push(line);
      }
      continue;
    }

    if (pendingDuration !== null && pendingExtinfLine !== null) {
      const start = currentTime;
      const duration = Math.max(0, pendingDuration);
      const end = start + duration;
      currentTime = end;

      let overlap = 0;
      for (const range of normalizedRanges) {
        const overlapStart = Math.max(start, range.start);
        const overlapEnd = Math.min(end, range.end);
        if (overlapEnd > overlapStart) {
          overlap += overlapEnd - overlapStart;
        }
      }
      const stripped = duration > 0 && overlap > Math.min(0.2, duration * 0.5);

      let byteRangeLine: string | null = null;
      if (pendingByteRangeLine !== null) {
        const resolvedUri = resolveSegmentUrl(line, options.playlistUrl);
        const resolvedByteRange = resolveByteRangeTag(
          pendingByteRangeLine,
          resolvedUri,
          nextByteRangeOffsetByUri,
        );
        if (!resolvedByteRange) {
          return unchanged;
        }
        byteRangeLine = `#EXT-X-BYTERANGE:${resolvedByteRange.length}@${resolvedByteRange.offset}`;
      }

      parsedSegments.push({
        start,
        end,
        duration,
        originalSn: mediaSequence + segmentIndex,
        extinfLine: pendingExtinfLine,
        uriLine: line,
        byteRangeLine,
        startsAfterDiscontinuity: pendingDiscontinuity,
        activeKey: currentKey,
        activeMapLine: currentMapLine,
        segmentTags: pendingSegmentTags,
        stripped,
      });

      segmentIndex += 1;
      pendingDuration = null;
      pendingExtinfLine = null;
      pendingByteRangeLine = null;
      pendingDiscontinuity = false;
      pendingSegmentTags = [];
    }
  }

  const keptSegmentCount = parsedSegments.filter((seg) => !seg.stripped).length;
  const strippedSegmentCount = parsedSegments.length - keptSegmentCount;
  if (keptSegmentCount === 0 || strippedSegmentCount === 0) {
    return unchanged;
  }

  const outputLines: string[] = [...headerLines];
  const strippedRanges: StrippedAdSegmentRange[] = [];
  let emittedKeptCount = 0;
  let totalStrippedSegments = 0;
  let keptDurationSoFar = options.timelineStart ?? 0;
  let needDiscontinuityBeforeNextKept = false;
  let lastEmittedMapLine: string | null = null;
  let lastEmittedKeySignature = "NONE";

  for (const segment of parsedSegments) {
    if (segment.stripped) {
      totalStrippedSegments += 1;
      if (emittedKeptCount > 0) {
        needDiscontinuityBeforeNextKept = true;
      }

      const lastStripped = strippedRanges[strippedRanges.length - 1];
      if (
        lastStripped &&
        segment.start <= lastStripped.originalEnd + 0.05 &&
        Math.abs(lastStripped.strippedCutTime - keptDurationSoFar) <= 0.001
      ) {
        lastStripped.originalEnd = Math.max(
          lastStripped.originalEnd,
          segment.end,
        );
        lastStripped.duration =
          lastStripped.originalEnd - lastStripped.originalStart;
      } else {
        strippedRanges.push({
          originalStart: segment.start,
          originalEnd: segment.end,
          strippedCutTime: keptDurationSoFar,
          duration: segment.end - segment.start,
        });
      }
      continue;
    }

    if (
      emittedKeptCount > 0 &&
      (needDiscontinuityBeforeNextKept || segment.startsAfterDiscontinuity)
    ) {
      outputLines.push("#EXT-X-DISCONTINUITY");
      needDiscontinuityBeforeNextKept = false;
    }

    if (segment.activeMapLine !== lastEmittedMapLine) {
      if (segment.activeMapLine) {
        outputLines.push(segment.activeMapLine);
      }
      lastEmittedMapLine = segment.activeMapLine;
    }

    if (
      segment.activeKey &&
      segment.activeKey.method !== "NONE" &&
      !segment.activeKey.hasExplicitIv &&
      totalStrippedSegments > 0
    ) {
      const ivHex = segment.originalSn.toString(16).padStart(32, "0");
      const synthesizedKeyLine = `#EXT-X-KEY:${segment.activeKey.rawAttrs},IV=0x${ivHex}`;
      outputLines.push(synthesizedKeyLine);
      lastEmittedKeySignature = synthesizedKeyLine;
    } else {
      const nextKeySignature = segment.activeKey?.rawLine ?? "NONE";
      if (nextKeySignature !== lastEmittedKeySignature) {
        if (
          segment.activeKey &&
          !(
            lastEmittedKeySignature === "NONE" &&
            segment.activeKey.method === "NONE"
          )
        ) {
          outputLines.push(segment.activeKey.rawLine);
        }
        lastEmittedKeySignature = nextKeySignature;
      }
    }

    if (segment.segmentTags.length > 0) {
      outputLines.push(...segment.segmentTags);
    }
    if (segment.byteRangeLine) {
      outputLines.push(segment.byteRangeLine);
    }
    outputLines.push(segment.extinfLine);
    outputLines.push(segment.uriLine);
    emittedKeptCount += 1;
    keptDurationSoFar += segment.duration;
  }

  outputLines.push("#EXT-X-ENDLIST");

  const strippedBounds = strippedRanges.map((range) => ({
    start: range.originalStart,
    end: range.originalEnd,
  }));
  const remainingRawRanges = mergeSkipRanges(
    normalizedRanges.flatMap((range) =>
      subtractRanges(range, strippedBounds).map((piece) => ({
        start: mapOriginalTimeToStrippedTime(piece.start, strippedRanges),
        end: mapOriginalTimeToStrippedTime(piece.end, strippedRanges),
      })),
    ),
  );

  return {
    playlistText: outputLines.join("\n"),
    stripped: true,
    strippedRanges,
    remainingRawRanges,
  };
}

export async function rewritePlaylistWithoutAds(
  text: string,
  options: ParsePlaylistTextOptions & { stripAds?: boolean } = {},
): Promise<PlaylistRewriteResult> {
  const { ranges: rawRanges, hasUnprobedCandidates } =
    await buildSkipRangesFromPlaylistTextWithStatus(text, options);

  if (options.stripAds === false || rawRanges.length === 0) {
    return {
      playlistText: text,
      stripped: false,
      strippedRanges: [],
      rawRanges,
      remainingRawRanges: rawRanges,
      hasUnprobedCandidates,
    };
  }

  const strippedResult = stripSkipRangesFromPlaylistText(text, rawRanges, {
    timelineStart: options.timelineStart,
    playlistUrl: options.playlistUrl,
  });

  return {
    ...strippedResult,
    rawRanges,
    hasUnprobedCandidates,
  };
}

async function fetchManifestText(
  url: string,
  signal?: AbortSignal,
): Promise<string> {
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`Unable to fetch manifest: ${response.status}`);
  }

  return response.text();
}

function resolveManifestUrl(url: string): string {
  try {
    return new URL(url).toString();
  } catch (err) {
    if (typeof window !== "undefined") {
      return new URL(url, window.location.href).toString();
    }

    throw err;
  }
}

function findVariantPlaylistUrls(lines: string[], baseUrl: string): string[] {
  const variantUrls: string[] = [];
  const resolvedBaseUrl = resolveManifestUrl(baseUrl);

  for (let index = 0; index < lines.length; index++) {
    if (!lines[index].startsWith("#EXT-X-STREAM-INF")) continue;

    for (
      let candidateIndex = index + 1;
      candidateIndex < lines.length;
      candidateIndex++
    ) {
      const candidate = lines[candidateIndex];
      if (!candidate) continue;

      if (!candidate.startsWith(MANIFEST_TAG_PREFIX)) {
        variantUrls.push(new URL(candidate, resolvedBaseUrl).toString());
        break;
      }
    }
  }

  return variantUrls;
}

export async function fetchResolvedMediaPlaylist(
  manifestUrl: string,
  signal?: AbortSignal,
): Promise<{ playlistText: string; playlistUrl: string } | null> {
  const resolveWithDepth = async (
    url: string,
    depth: number,
  ): Promise<{ playlistText: string; playlistUrl: string } | null> => {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const text = await fetchManifestText(url, signal);
    const lines = text.split(MANIFEST_LINE_BREAK).map((line) => line.trim());
    if (lines.length === 0) return null;

    const variantUrls = findVariantPlaylistUrls(lines, url);
    if (variantUrls.length > 0 && depth > 0) {
      let lastError: unknown;
      for (const variantUrl of variantUrls) {
        try {
          return await resolveWithDepth(variantUrl, depth - 1);
        } catch (err) {
          if (err instanceof DOMException && err.name === "AbortError") {
            throw err;
          }
          lastError = err;
        }
      }

      if (lastError) {
        throw lastError;
      }

      return null;
    }

    return { playlistText: text, playlistUrl: url };
  };

  return resolveWithDepth(
    resolveManifestUrl(manifestUrl),
    MAX_PLAYLIST_PARSE_DEPTH,
  );
}

export async function parseAdSkipRangesFromManifest(
  manifestUrl: string,
  options: ParseManifestOptions = {},
): Promise<SkipRange[]> {
  const resolved = await fetchResolvedMediaPlaylist(
    manifestUrl,
    options.signal,
  );
  if (!resolved) return [];

  return buildSkipRangesFromPlaylistText(resolved.playlistText, {
    timelineStart: options.timelineStart,
    playlistUrl: resolved.playlistUrl,
    signal: options.signal,
    playbackTime: options.playbackTime,
    enableMediaFingerprintProbe: options.enableMediaFingerprintProbe,
    mediaFingerprintProbeByteLength: options.mediaFingerprintProbeByteLength,
    enableResolutionProbe: options.enableResolutionProbe,
    resolutionProbeByteLength: options.resolutionProbeByteLength,
    probeWindowSeconds: options.probeWindowSeconds,
    probeLookbackSeconds: options.probeLookbackSeconds,
    maxTotalProbeDurationMs: options.maxTotalProbeDurationMs,
  });
}

export function parseAdSkipRangesFromPlaylistText(
  text: string,
  options: ParsePlaylistTextOptions = {},
): SkipRange[] {
  return parsePlaylistText(text, options).ranges;
}

export async function parseAdSkipRangesFromPlaylistTextWithSideChannel(
  text: string,
  options: ParsePlaylistTextOptions = {},
): Promise<SkipRange[]> {
  return buildSkipRangesFromPlaylistText(text, options);
}

export async function parseAdSkipRangesFromPlaylistTextWithStatus(
  text: string,
  options: ParsePlaylistTextOptions = {},
): Promise<SkipRangeParseStatusResult> {
  return buildSkipRangesFromPlaylistTextWithStatus(text, options);
}

export type { SkipRange };
