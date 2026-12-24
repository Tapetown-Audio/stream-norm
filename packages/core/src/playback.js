/**
 * Playback model of the limiter Spotify describes for its Loud setting: it engages at -1 dB
 * (sample values) with a 5 ms attack and a 100 ms decay.
 * https://support.spotify.com/us/artists/article/loudness-normalization/
 * Spotify gives no ratio or knee. 20:1 with a hard knee is as close to a limiter as the
 * DynamicsCompressorNode gets.
 */
export const SPOTIFY_LOUD_LIMITER = Object.freeze({
  threshold: -1,
  knee: 0,
  ratio: 20,
  attack: 0.005,
  release: 0.1,
});

/**
 * Fixed gain a DynamicsCompressorNode adds to its output, in dB, for a hard knee.
 * Web Audio API, "computing the makeup gain": (1 / curve(1.0)) ^ 0.6.
 * https://www.w3.org/TR/webaudio/#DynamicsCompressorNode-processing
 * @param {number} thresholdDb
 * @param {number} ratio
 * @returns {number}
 */
export function compressorMakeupDb(thresholdDb, ratio) {
  const outputAtFullScaleDb = thresholdDb - thresholdDb / ratio;
  return -0.6 * outputAtFullScaleDb;
}

/**
 * Builds the limiter with that fixed gain taken back out, so audio below the threshold
 * plays at the gain shown for Spotify Loud.
 * @param {BaseAudioContext} ctx
 * @returns {{input: DynamicsCompressorNode, output: GainNode}}
 */
export function createSpotifyLoudLimiter(ctx) {
  const input = ctx.createDynamicsCompressor();
  const output = ctx.createGain();
  for (const [name, value] of Object.entries(SPOTIFY_LOUD_LIMITER)) {
    input[name].value = value;
  }
  output.gain.value =
    10 ** (-compressorMakeupDb(SPOTIFY_LOUD_LIMITER.threshold, SPOTIFY_LOUD_LIMITER.ratio) / 20);
  input.connect(output);
  return { input, output };
}
