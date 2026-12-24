/**
 * Streaming Loudness Normalization & Headroom Engine.
 *
 * Models playback normalization gain, ceiling headroom, limiter engagement,
 * and lossy-codec true-peak risk across 8 real playback environments:
 *   1. Bandcamp / CD / Vinyl Reference (0.0 dB, unnormalized)
 *   2. Spotify (Normal, default, -14.0 LUFS, headroom-capped turn-up to -1.0 dBTP)
 *   3. Spotify (Loud, -11.0 LUFS, engages Spotify's limiter at -1 dB sample peak when boosting)
 *   4. Apple Music (Sound Check, approx. -16.0 LUFS, -1.0 dBTP ADM spec)
 *   5. YouTube (-14.0 LUFS, turn-down only)
 *   6. Tidal (-14.0 LUFS, turn-down only)
 *   7. Amazon Music (-14.0 LUFS, turns loud music down; quieter music is shown unchanged)
 *   8. Deezer (-15.0 LUFS, headroom-capped turn-up to -1.0 dBTP)
 */

export const CODEC_SAFE_TRUE_PEAK_DBTP = -1.0;
export const HOT_MASTER_TRUE_PEAK_DBTP = -2.0;

/**
 * Documented platform normalization specifications.
 * Ordered with Bandcamp / Raw first (key 1), followed by the 7 streaming profiles (keys 2-8).
 */
export const STREAMING_PLATFORMS = Object.freeze([
  Object.freeze({
    id: "bandcamp",
    keyIndex: 1,
    name: "Bandcamp / CD / Vinyl Ref",
    shortName: "Raw / Bandcamp",
    targetLufs: null,
    mode: "unnormalized",
    modeLabel: "No normalization (0.0 dB)",
    ceilingDbtp: -1.0,
    maxRecommendedTruePeakDbtp: -1.0,
    description: "Plays at raw master loudness without automatic platform gain adjustment.",
  }),
  Object.freeze({
    id: "spotify-normal",
    keyIndex: 2,
    name: "Spotify (Normal)",
    shortName: "Spotify Normal",
    targetLufs: -14.0,
    mode: "headroom-limited",
    modeLabel: "Down freely, up to -1 dBTP",
    ceilingDbtp: -1.0,
    maxRecommendedTruePeakDbtp: -1.0,
    description:
      "Default Spotify normalization (-14 LUFS). Turns loud tracks down; turns quiet tracks up only until True Peak reaches -1.0 dBTP without engaging a limiter.",
  }),
  Object.freeze({
    id: "spotify-loud",
    keyIndex: 3,
    name: "Spotify (Loud)",
    shortName: "Spotify Loud",
    targetLufs: -11.0,
    mode: "limited-boost",
    modeLabel: "Boosts to -11, limiter at -1 dB",
    ceilingDbtp: -1.0,
    maxRecommendedTruePeakDbtp: -2.0,
    description:
      "Spotify Loud setting (-11 LUFS). Turns loud masters down; boosts quieter tracks toward -11 LUFS and Spotify's limiter engages when boosted sample peaks pass -1 dB (support.spotify.com, loudness normalization).",
  }),
  Object.freeze({
    id: "apple-music",
    keyIndex: 4,
    name: "Apple Music (Sound Check)",
    shortName: "Apple Music",
    targetLufs: -16.0,
    mode: "headroom-limited",
    modeLabel: "Approx. -16 LUFS, safe ceiling",
    ceilingDbtp: -1.0,
    maxRecommendedTruePeakDbtp: -1.0,
    description:
      "Apple Music Sound Check (approx. -16 LUFS reference). Turns louder masters down and expects <= -1.0 dBTP raw headroom per Apple Digital Masters spec.",
  }),
  Object.freeze({
    id: "youtube",
    keyIndex: 5,
    name: "YouTube",
    shortName: "YouTube",
    targetLufs: -14.0,
    mode: "turn-down-only",
    modeLabel: "Turn-down only (never boosts)",
    ceilingDbtp: -1.0,
    maxRecommendedTruePeakDbtp: -1.0,
    description:
      "YouTube loudness normalization (-14 LUFS). Turns louder masters down, and leaves masters quieter than -14 LUFS untouched at 0.0 dB.",
  }),
  Object.freeze({
    id: "tidal",
    keyIndex: 6,
    name: "Tidal",
    shortName: "Tidal",
    targetLufs: -14.0,
    mode: "turn-down-only",
    modeLabel: "Turn-down only (never boosts)",
    ceilingDbtp: -1.0,
    maxRecommendedTruePeakDbtp: -1.0,
    description:
      "Tidal album/track normalization (-14 LUFS). Turns louder masters down and never applies upward makeup gain to quieter masters.",
  }),
  Object.freeze({
    id: "amazon-music",
    keyIndex: 7,
    name: "Amazon Music",
    shortName: "Amazon Music",
    targetLufs: -14.0,
    mode: "turn-down-only",
    modeLabel: "Turns down, turn-up not known",
    turnUpUnknown: true,
    ceilingDbtp: -1.0,
    maxRecommendedTruePeakDbtp: -1.0,
    description:
      "Amazon Music loudness normalization (-14 LUFS). Turns louder masters down. The measurement behind the figure does not say what happens to quieter tracks, so they are shown unchanged.",
  }),
  Object.freeze({
    id: "deezer",
    keyIndex: 8,
    name: "Deezer",
    shortName: "Deezer",
    targetLufs: -15.0,
    mode: "headroom-limited",
    modeLabel: "Down to -15, capped turn-up",
    ceilingDbtp: -1.0,
    maxRecommendedTruePeakDbtp: -1.0,
    description:
      "Deezer loudness normalization (-15 LUFS). Attenuates louder masters and caps upward gain to available headroom so peaks do not clip.",
  }),
]);

/**
 * Formats signed dB values cleanly (e.g. "-6.8 dB", "+1.2 dB", "0.0 dB").
 * @param {number} val
 * @param {number} [decimals]
 * @returns {string}
 */
export function formatSignedDb(val, decimals = 1) {
  if (!Number.isFinite(val)) return "--";
  const rounded = Math.abs(val) < 0.05 ? 0 : val;
  const sign = rounded > 0 ? "+" : "";
  return `${sign}${rounded.toFixed(decimals)} dB`;
}

/**
 * Evaluates a single platform's normalization effect on measured loudness metrics.
 *
 * @param {typeof STREAMING_PLATFORMS[number]} platform
 * @param {{ integratedLufs: number, truePeakEstimateDbtp: number, samplePeakDbfs?: number, isSilent?: boolean }} metrics
 * @returns {{
 *   platformId: string,
 *   keyIndex: number,
 *   name: string,
 *   shortName: string,
 *   targetLufs: number | null,
 *   mode: string,
 *   modeLabel: string,
 *   ceilingDbtp: number,
 *   gainChangeDb: number,
 *   gainLinear: number,
 *   effectiveLufs: number,
 *   effectiveTruePeakDbtp: number,
 *   headroomShortfallDb: number,
 *   limiterTriggered: boolean,
 *   limiterReductionDb: number,
 *   codecCeilingRisk: "safe" | "caution" | "clip-risk",
 *   plainSummary: string
 * }}
 */
export function simulatePlatform(platform, metrics) {
  const lufs = metrics?.integratedLufs ?? -Infinity;
  const rawTruePeak = metrics?.truePeakEstimateDbtp ?? -Infinity;
  // Spotify documents its limiter threshold in sample values, so use the sample peak when it is measured
  const rawSamplePeak = Number.isFinite(metrics?.samplePeakDbfs) ? metrics.samplePeakDbfs : rawTruePeak;
  const isSilent = Boolean(metrics?.isSilent) || !Number.isFinite(lufs);

  if (isSilent) {
    return {
      platformId: platform.id,
      keyIndex: platform.keyIndex,
      name: platform.name,
      shortName: platform.shortName,
      targetLufs: platform.targetLufs,
      mode: platform.mode,
      modeLabel: platform.modeLabel,
      ceilingDbtp: platform.ceilingDbtp,
      gainChangeDb: 0,
      gainLinear: 1,
      effectiveLufs: -Infinity,
      effectiveTruePeakDbtp: -Infinity,
      headroomShortfallDb: 0,
      limiterTriggered: false,
      limiterReductionDb: 0,
      codecCeilingRisk: "safe",
      plainSummary: "Silent audio detected; no normalization gain applied.",
    };
  }

  let gainChangeDb = 0;
  let limiterTriggered = false;
  let limiterReductionDb = 0;
  let headroomShortfallDb = 0;
  let effectiveTruePeakDbtp = rawTruePeak;

  if (platform.mode === "unnormalized" || platform.targetLufs === null) {
    gainChangeDb = 0;
    effectiveTruePeakDbtp = rawTruePeak;
  } else {
    const rawDelta = platform.targetLufs - lufs;

    if (platform.mode === "turn-down-only") {
      gainChangeDb = Math.min(0, rawDelta);
      effectiveTruePeakDbtp = rawTruePeak + gainChangeDb;
    } else if (platform.mode === "headroom-limited") {
      if (rawDelta <= 0) {
        gainChangeDb = rawDelta;
      } else {
        // Turn up only within available true-peak headroom up to platform.ceilingDbtp (-1.0 dBTP)
        const maxSafeBoost = Math.max(0, platform.ceilingDbtp - rawTruePeak);
        gainChangeDb = Math.min(rawDelta, maxSafeBoost);
        headroomShortfallDb = Math.max(0, rawDelta - gainChangeDb);
      }
      effectiveTruePeakDbtp = rawTruePeak + gainChangeDb;
    } else if (platform.mode === "limited-boost") {
      if (rawDelta <= 0) {
        gainChangeDb = rawDelta;
        effectiveTruePeakDbtp = rawTruePeak + gainChangeDb;
      } else {
        // Spotify Loud boosts toward -11 LUFS and limits sample peaks above -1 dB
        gainChangeDb = rawDelta;
        const projectedSamplePeak = rawSamplePeak + gainChangeDb;
        if (projectedSamplePeak > platform.ceilingDbtp) {
          limiterTriggered = true;
          limiterReductionDb = projectedSamplePeak - platform.ceilingDbtp;
          effectiveTruePeakDbtp = platform.ceilingDbtp;
        } else {
          effectiveTruePeakDbtp = rawTruePeak + gainChangeDb;
        }
      }
    }
  }

  const effectiveLufs = lufs + gainChangeDb;
  const gainLinear = Math.pow(10, gainChangeDb / 20);

  // Codec ceiling risk reflects raw master true peak (lossy AAC/Ogg/Opus encodes the master
  // BEFORE playback normalization metadata is applied, adding 0.5-1.5 dB inter-sample overshoot).
  let codecCeilingRisk = "safe";
  if (rawTruePeak > CODEC_SAFE_TRUE_PEAK_DBTP) {
    codecCeilingRisk = "clip-risk";
  } else if (
    limiterTriggered ||
    (rawTruePeak > HOT_MASTER_TRUE_PEAK_DBTP && lufs > -10.0)
  ) {
    codecCeilingRisk = "caution";
  }

  // Concise plain-English verdict
  let plainSummary;
  if (platform.mode === "unnormalized") {
    if (codecCeilingRisk === "clip-risk") {
      plainSummary = `Raw playback (0.0 dB). True Peak ${rawTruePeak.toFixed(1)} dBTP exceeds -1.0 dBTP codec margin.`;
    } else {
      plainSummary = `Raw playback at ${lufs.toFixed(1)} LUFS (0.0 dB change). Headroom is clean for lossless and lossy downloads.`;
    }
  } else if (limiterTriggered) {
    plainSummary = `Boosted ${formatSignedDb(gainChangeDb)} toward ${platform.targetLufs.toFixed(0)} LUFS; Spotify Limiter engaged (~${limiterReductionDb.toFixed(1)} dB peak reduction at -1 dB).`;
  } else if (gainChangeDb < -0.15) {
    const base = `Turned down ${Math.abs(gainChangeDb).toFixed(1)} dB to ${effectiveLufs.toFixed(1)} LUFS.`;
    plainSummary =
      codecCeilingRisk === "clip-risk"
        ? `${base} Raw True Peak (${rawTruePeak.toFixed(1)} dBTP) risks lossy codec overshoot before turn-down.`
        : `${base} True peak headroom is clean.`;
  } else if (gainChangeDb > 0.15) {
    if (headroomShortfallDb > 0.2) {
      plainSummary = `Boosted ${formatSignedDb(gainChangeDb)} (capped at ${platform.ceilingDbtp.toFixed(1)} dBTP ceiling, ${headroomShortfallDb.toFixed(1)} dB below target).`;
    } else {
      plainSummary = `Boosted ${formatSignedDb(gainChangeDb)} cleanly to ${effectiveLufs.toFixed(1)} LUFS without engaging a limiter.`;
    }
  } else if (platform.mode === "turn-down-only" && lufs < platform.targetLufs - 0.15) {
    const below = `${Math.abs(platform.targetLufs - lufs).toFixed(1)} dB below ${platform.targetLufs.toFixed(0)} LUFS target`;
    plainSummary = platform.turnUpUnknown
      ? `Shown at 0.0 dB (${below}; we have no source on whether quiet tracks are turned up).`
      : `Left untouched at 0.0 dB (${below}; platform never boosts).`;
  } else {
    plainSummary =
      codecCeilingRisk === "clip-risk"
        ? `Near target (${formatSignedDb(gainChangeDb)}), but raw True Peak (${rawTruePeak.toFixed(1)} dBTP) exceeds -1.0 dBTP.`
        : `Sits right at ${platform.targetLufs.toFixed(1)} LUFS target (${formatSignedDb(gainChangeDb)}) with clean peak headroom.`;
  }

  return {
    platformId: platform.id,
    keyIndex: platform.keyIndex,
    name: platform.name,
    shortName: platform.shortName,
    targetLufs: platform.targetLufs,
    mode: platform.mode,
    modeLabel: platform.modeLabel,
    ceilingDbtp: platform.ceilingDbtp,
    gainChangeDb,
    gainLinear,
    effectiveLufs,
    effectiveTruePeakDbtp,
    headroomShortfallDb,
    limiterTriggered,
    limiterReductionDb,
    codecCeilingRisk,
    plainSummary,
  };
}

/**
 * Evaluates all 8 streaming platforms for a measured audio track.
 *
 * @param {{ integratedLufs: number, truePeakEstimateDbtp: number, loudnessRangeLu?: number, plrDb?: number, isSilent?: boolean }} metrics
 * @returns {{
 *   metrics: object,
 *   rows: ReturnType<typeof simulatePlatform>[],
 *   byId: Record<string, ReturnType<typeof simulatePlatform>>,
 *   rawCodecRisk: "safe" | "caution" | "clip-risk",
 *   maxTurnDownDb: number,
 *   anyLimiterTriggered: boolean
 * }}
 */
export function evaluateStreamingMatrix(metrics) {
  const rows = STREAMING_PLATFORMS.map((platform) => simulatePlatform(platform, metrics));
  const byId = Object.fromEntries(rows.map((r) => [r.platformId, r]));

  const rawTruePeak = metrics?.truePeakEstimateDbtp ?? -Infinity;
  const rawLufs = metrics?.integratedLufs ?? -Infinity;
  let rawCodecRisk = "safe";
  if (Number.isFinite(rawTruePeak)) {
    if (rawTruePeak > CODEC_SAFE_TRUE_PEAK_DBTP) {
      rawCodecRisk = "clip-risk";
    } else if (rawTruePeak > HOT_MASTER_TRUE_PEAK_DBTP && rawLufs > -10.0) {
      rawCodecRisk = "caution";
    }
  }

  let maxTurnDownDb = 0;
  let anyLimiterTriggered = false;
  for (const row of rows) {
    if (row.gainChangeDb < maxTurnDownDb) maxTurnDownDb = row.gainChangeDb;
    if (row.limiterTriggered) anyLimiterTriggered = true;
  }

  return {
    metrics,
    rows,
    byId,
    rawCodecRisk,
    maxTurnDownDb,
    anyLimiterTriggered,
  };
}

/**
 * Generates a plain-text Loudness & Streaming Normalization Report for copying into
 * mastering notes, emails, or release documentation.
 *
 * @param {{ name: string, sampleRate: number, numChannels: number, formatName?: string, durationSec: number, metrics: any, matrix: ReturnType<typeof evaluateStreamingMatrix> }} trackA
 * @param {{ name: string, sampleRate: number, numChannels: number, formatName?: string, durationSec: number, metrics: any, matrix: ReturnType<typeof evaluateStreamingMatrix> } | null} [trackB]
 * @returns {string}
 */
export function formatNormalizationReport(trackA, trackB = null) {
  const fmtVal = (v, unit, d = 1) => (Number.isFinite(v) ? `${v.toFixed(d)} ${unit}` : "--");
  const lines = [
    "STREAMING NORMALIZATION & HEADROOM REPORT (stream-norm / Tapetown Studio)",
    "========================================================================",
    "",
  ];

  const writeTrackHeader = (tag, tr) => {
    const m = tr.metrics;
    lines.push(`[${tag}] ${tr.name}`);
    lines.push(
      `Format: ${tr.sampleRate} Hz, ${tr.numChannels} ch${tr.formatName ? `, ${tr.formatName}` : ""}, ${tr.durationSec.toFixed(1)} s`
    );
    lines.push(
      `Integrated: ${fmtVal(m.integratedLufs, "LUFS")} | Short-Term Max: ${fmtVal(m.shortTermMaxLufs, "LUFS")} | LRA: ${fmtVal(m.loudnessRangeLu, "LU")}`
    );
    lines.push(
      `True Peak: ${fmtVal(m.truePeakEstimateDbtp, "dBTP")} | Sample Peak: ${fmtVal(m.samplePeakDbfs, "dBFS")} | PLR: ${fmtVal(m.plrDb, "dB")} | Crest: ${fmtVal(m.crestFactorDb, "dB")}`
    );
    lines.push(`Codec Ceiling Risk (-1.0 dBTP ref): ${tr.matrix.rawCodecRisk.toUpperCase()}`);
    lines.push("");
  };

  writeTrackHeader("MASTER A", trackA);
  if (trackB) {
    writeTrackHeader("MASTER B", trackB);
    const lufsDiff = trackB.metrics.integratedLufs - trackA.metrics.integratedLufs;
    const plrDiff = trackB.metrics.plrDb - trackA.metrics.plrDb;
    lines.push(
      `A vs B Delta: Loudness ${formatSignedDb(lufsDiff)} (B relative to A), PLR ${formatSignedDb(plrDiff)}`
    );
    lines.push("");
  }

  lines.push("PLATFORM NORMALIZATION MATRIX");
  lines.push("-----------------------------");
  for (let i = 0; i < trackA.matrix.rows.length; i++) {
    const rA = trackA.matrix.rows[i];
    const targetStr = rA.targetLufs === null ? "Raw" : `${rA.targetLufs.toFixed(1)} LUFS`;
    if (!trackB) {
      const lim = rA.limiterTriggered ? " [LIMITER]" : "";
      lines.push(
        `${rA.name.padEnd(28)} Target: ${targetStr.padEnd(10)} Gain: ${formatSignedDb(rA.gainChangeDb).padEnd(9)} Playback: ${fmtVal(rA.effectiveLufs, "LUFS").padEnd(11)} Peak: ${fmtVal(rA.effectiveTruePeakDbtp, "dBTP").padEnd(10)} [${rA.codecCeilingRisk.toUpperCase()}]${lim}`
      );
    } else {
      const rB = trackB.matrix.rows[i];
      const limA = rA.limiterTriggered ? " [LIM]" : "";
      const limB = rB.limiterTriggered ? " [LIM]" : "";
      lines.push(
        `${rA.name.padEnd(26)} (${targetStr})`
      );
      lines.push(
        `  A: Gain ${formatSignedDb(rA.gainChangeDb).padEnd(8)} -> ${fmtVal(rA.effectiveLufs, "LUFS").padEnd(10)} | Peak ${fmtVal(rA.effectiveTruePeakDbtp, "dBTP").padEnd(9)} [${rA.codecCeilingRisk.toUpperCase()}]${limA}`
      );
      lines.push(
        `  B: Gain ${formatSignedDb(rB.gainChangeDb).padEnd(8)} -> ${fmtVal(rB.effectiveLufs, "LUFS").padEnd(10)} | Peak ${fmtVal(rB.effectiveTruePeakDbtp, "dBTP").padEnd(9)} [${rB.codecCeilingRisk.toUpperCase()}]${limB}`
      );
    }
  }

  lines.push("");
  lines.push("Generated locally in browser at https://loudness.tapetownstudio.com/");
  return lines.join("\n");
}
