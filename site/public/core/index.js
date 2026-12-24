/**
 * @tapetown-audio/stream-norm
 * Zero-dependency ITU-R BS.1770 / EBU R128 loudness analyzer,
 * 8-platform streaming normalization simulator, WAV reader/writer,
 * and Dynamic vs. Crushed mastering demo generator.
 */

export {
  computeKWeightingCoefficients,
  applyKWeighting,
  getChannelWeights,
  measurePeaks,
  computeLoudnessRangeFromPowers,
  analyzeLoudness,
} from "./loudness.js";

export {
  CODEC_SAFE_TRUE_PEAK_DBTP,
  HOT_MASTER_TRUE_PEAK_DBTP,
  STREAMING_PLATFORMS,
  formatSignedDb,
  simulatePlatform,
  evaluateStreamingMatrix,
  formatNormalizationReport,
} from "./platforms.js";

export {
  SPOTIFY_LOUD_LIMITER,
  compressorMakeupDb,
  createSpotifyLoudLimiter,
} from "./playback.js";

export { parseWav, encodeWav } from "./wav.js";

export { generateDynamicVsCrushedDemo } from "./demo.js";
