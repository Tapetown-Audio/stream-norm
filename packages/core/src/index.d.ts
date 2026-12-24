export interface BiquadCoefficients {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

export interface KWeightingCoefficients {
  preFilter: BiquadCoefficients;
  rlbFilter: BiquadCoefficients;
}

export interface PeakMeasurement {
  samplePeakLinear: number;
  samplePeakDbfs: number;
  truePeakLinear: number;
  truePeakEstimateDbtp: number;
}

export interface LoudnessRangeResult {
  loudnessRangeLu: number;
  gatedShortTermCount: number;
}

export interface LoudnessAnalysis {
  sampleRate: number;
  numChannels: number;
  numFrames: number;
  durationSec: number;
  integratedLufs: number;
  shortTermMaxLufs: number;
  loudnessRangeLu: number;
  samplePeakDbfs: number;
  truePeakEstimateDbtp: number;
  rmsDbfs: number;
  crestFactorDb: number;
  plrDb: number;
  gatedBlockCount: number;
  totalBlockCount: number;
  shortTermBlockCount: number;
  isSilent: boolean;
}

export type PlatformId =
  | "bandcamp"
  | "spotify-normal"
  | "spotify-loud"
  | "apple-music"
  | "youtube"
  | "tidal"
  | "amazon-music"
  | "deezer";

export type PlatformMode =
  | "unnormalized"
  | "headroom-limited"
  | "limited-boost"
  | "turn-down-only";

export type CodecCeilingRisk = "safe" | "caution" | "clip-risk";

export interface StreamingPlatformSpec {
  readonly id: PlatformId;
  readonly keyIndex: number;
  readonly name: string;
  readonly shortName: string;
  readonly targetLufs: number | null;
  readonly mode: PlatformMode;
  readonly modeLabel: string;
  readonly turnUpUnknown?: boolean;
  readonly ceilingDbtp: number;
  readonly maxRecommendedTruePeakDbtp: number;
  readonly description: string;
}

export interface PlatformSimulationResult {
  platformId: PlatformId;
  keyIndex: number;
  name: string;
  shortName: string;
  targetLufs: number | null;
  mode: PlatformMode;
  modeLabel: string;
  ceilingDbtp: number;
  gainChangeDb: number;
  gainLinear: number;
  effectiveLufs: number;
  effectiveTruePeakDbtp: number;
  headroomShortfallDb: number;
  limiterTriggered: boolean;
  limiterReductionDb: number;
  codecCeilingRisk: CodecCeilingRisk;
  plainSummary: string;
}

export interface StreamingMatrixResult {
  metrics: Pick<
    LoudnessAnalysis,
    "integratedLufs" | "truePeakEstimateDbtp"
  > & Partial<LoudnessAnalysis>;
  rows: PlatformSimulationResult[];
  byId: Record<PlatformId, PlatformSimulationResult>;
  rawCodecRisk: CodecCeilingRisk;
  maxTurnDownDb: number;
  anyLimiterTriggered: boolean;
}

export interface DecodedWav {
  sampleRate: number;
  numChannels: number;
  bitDepth: number;
  formatTag: number;
  formatName: string;
  numFrames: number;
  durationSec: number;
  channels: Float32Array[];
}

export interface EncodeWavOptions {
  bitDepth?: 16 | 24 | 32;
  float?: boolean;
}

export interface DemoTrack {
  id: "A" | "B";
  label: string;
  filename: string;
  sampleRate: number;
  numChannels: number;
  bitDepth: number;
  formatName: string;
  durationSec: number;
  channels: Float32Array[];
}

export interface DemoGenerationResult {
  sampleRate: number;
  tracks: [DemoTrack, DemoTrack];
}

export interface ReportTrackInput {
  name: string;
  sampleRate: number;
  numChannels: number;
  formatName?: string;
  durationSec: number;
  metrics: LoudnessAnalysis;
  matrix: StreamingMatrixResult;
}

export const CODEC_SAFE_TRUE_PEAK_DBTP: number;
export const HOT_MASTER_TRUE_PEAK_DBTP: number;
export const STREAMING_PLATFORMS: readonly StreamingPlatformSpec[];

export function computeKWeightingCoefficients(sampleRate: number): KWeightingCoefficients;
export function applyKWeighting(channel: ArrayLike<number>, sampleRate: number): Float64Array;
export function getChannelWeights(numChannels: number): number[];
export function measurePeaks(channels: ArrayLike<number>[]): PeakMeasurement;
export function computeLoudnessRangeFromPowers(shortTermPowers: number[]): LoudnessRangeResult;
export function analyzeLoudness(
  channels: ArrayLike<number>[],
  sampleRate: number
): LoudnessAnalysis;

export function formatSignedDb(val: number, decimals?: number): string;
export function simulatePlatform(
  platform: StreamingPlatformSpec,
  metrics: Pick<LoudnessAnalysis, "integratedLufs" | "truePeakEstimateDbtp"> & {
    isSilent?: boolean;
  }
): PlatformSimulationResult;
export function evaluateStreamingMatrix(
  metrics: Pick<LoudnessAnalysis, "integratedLufs" | "truePeakEstimateDbtp"> &
    Partial<LoudnessAnalysis>
): StreamingMatrixResult;
export function formatNormalizationReport(
  trackA: ReportTrackInput,
  trackB?: ReportTrackInput | null
): string;

export function parseWav(input: ArrayBuffer | ArrayBufferView): DecodedWav;
export function encodeWav(
  channels: Float32Array[],
  sampleRate: number,
  options?: EncodeWavOptions
): ArrayBuffer;

export function generateDynamicVsCrushedDemo(options?: {
  sampleRate?: number;
  durationSec?: number;
}): DemoGenerationResult;

export const SPOTIFY_LOUD_LIMITER: Readonly<{
  threshold: number;
  knee: number;
  ratio: number;
  attack: number;
  release: number;
}>;
export function compressorMakeupDb(thresholdDb: number, ratio: number): number;
export function createSpotifyLoudLimiter(ctx: BaseAudioContext): {
  input: DynamicsCompressorNode;
  output: GainNode;
};
