import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  analyzeLoudness,
  computeKWeightingCoefficients,
  computeLoudnessRangeFromPowers,
  measurePeaks,
  STREAMING_PLATFORMS,
  simulatePlatform,
  evaluateStreamingMatrix,
  formatNormalizationReport,
  parseWav,
  encodeWav,
  generateDynamicVsCrushedDemo,
  createSpotifyLoudLimiter,
} from "../src/index.js";

function makeSine(freqHz, sampleRate, durationSec, amplitude, phaseRad = 0) {
  const n = Math.round(sampleRate * durationSec);
  const out = new Float32Array(n);
  const w = (2 * Math.PI * freqHz) / sampleRate;
  for (let i = 0; i < n; i++) {
    out[i] = Math.sin(w * i + phaseRad) * amplitude;
  }
  return out;
}

test("ITU-R BS.1770 integrated LUFS accuracy across 44.1, 48, 88.2, and 96 kHz", () => {
  // Reference per ITU-R BS.1770: 997 Hz stereo sine at -20 dBFS peak (amp = 0.1)
  // RMS per channel = -23.0103 dBFS; summed stereo (2 ch, G=1) = -20.00 dB.
  // BS.1770 constant -0.691 + K-weighting ~ +0.691 dB at 997 Hz -> ~ -20.00 LUFS.
  // Specifically, ITU-R BS.1770 specifies 0 dBFS stereo 997 Hz sine = -0.691 + 0.691 + 0 = 0?
  // Wait: peak 1.0 -> RMS = 1/sqrt(2), mean square per channel = 0.5, stereo sum = 1.0 (0 dB).
  // At 997 Hz, K-weighting gain is approx +0.69 dB, so -0.691 + 0.69 = 0.00 LUFS for peak=1.0 stereo,
  // and -20.00 LUFS for peak=0.1 (-20 dBFS) stereo!
  const rates = [44100, 48000, 88200, 96000];
  for (const sr of rates) {
    const ch = makeSine(997, sr, 4.0, 0.1);
    const res = analyzeLoudness([ch, ch], sr);
    assert.ok(
      Math.abs(res.integratedLufs - -20.0) <= 0.15,
      `Expected ~-20.0 LUFS at ${sr} Hz, got ${res.integratedLufs.toFixed(3)}`
    );
    assert.ok(
      Math.abs(res.shortTermMaxLufs - -20.0) <= 0.15,
      `Expected ~-20.0 Short-Term Max at ${sr} Hz, got ${res.shortTermMaxLufs.toFixed(3)}`
    );
  }
});

test("ITU-R BS.1770 relative gate (-10 LU) excludes quiet passages from integrated LUFS", () => {
  const sr = 48000;
  // 4 s at -14 LUFS + 4 s at -34 LUFS (20 dB quieter -> excluded by -10 LU relative gate)
  const loudAmp = Math.pow(10, -14 / 20);
  const quietAmp = Math.pow(10, -34 / 20);
  const nHalf = sr * 4;
  const ch = new Float32Array(nHalf * 2);
  const w = (2 * Math.PI * 997) / sr;
  for (let i = 0; i < nHalf; i++) {
    ch[i] = Math.sin(w * i) * loudAmp;
    ch[nHalf + i] = Math.sin(w * i) * quietAmp;
  }
  const res = analyzeLoudness([ch, ch], sr);
  assert.ok(
    Math.abs(res.integratedLufs - -14.0) <= 0.25,
    `Relative gate should hold integrated loudness near -14.0 LUFS, got ${res.integratedLufs.toFixed(2)}`
  );
});

test("EBU R128 Tech 3342 Loudness Range (LRA): wide dynamic signal > narrow constant signal", () => {
  const sr = 44100;
  // Constant signal (10 s) -> LRA should be ~0 LU
  const constantCh = makeSine(997, sr, 10.0, 0.2);
  const constRes = analyzeLoudness([constantCh, constantCh], sr);
  assert.ok(
    constRes.loudnessRangeLu < 0.2,
    `Constant signal LRA should be ~0 LU, got ${constRes.loudnessRangeLu.toFixed(3)}`
  );

  // Dynamic signal: 6 s quiet (-26 dBFS) + 6 s loud (-12 dBFS) -> ~14 dB jump -> wide LRA (> 8 LU)
  const nSeg = sr * 6;
  const dynCh = new Float32Array(nSeg * 2);
  const w = (2 * Math.PI * 997) / sr;
  const aQuiet = Math.pow(10, -26 / 20);
  const aLoud = Math.pow(10, -12 / 20);
  for (let i = 0; i < nSeg; i++) {
    dynCh[i] = Math.sin(w * i) * aQuiet;
    dynCh[nSeg + i] = Math.sin(w * i) * aLoud;
  }
  const dynRes = analyzeLoudness([dynCh, dynCh], sr);
  assert.ok(
    dynRes.loudnessRangeLu > 8.0,
    `Wide dynamic signal LRA should exceed 8 LU, got ${dynRes.loudnessRangeLu.toFixed(2)}`
  );
  assert.ok(
    dynRes.loudnessRangeLu > constRes.loudnessRangeLu + 8.0,
    "Dynamic LRA must be substantially larger than constant LRA"
  );

  // Direct check on computeLoudnessRangeFromPowers with known LUFS values
  const powers = [];
  for (let i = 0; i < 20; i++) {
    const lufs = -22 + i * 0.5; // -22.0 to -12.5 LUFS (span 9.5 LU; 95th - 10th = 0.85 * 9.5 = 8.075 LU)
    powers.push(Math.pow(10, (lufs + 0.691) / 10));
  }
  const direct = computeLoudnessRangeFromPowers(powers);
  assert.ok(
    Math.abs(direct.loudnessRangeLu - 8.075) < 0.15,
    `Expected direct LRA ~8.075 LU, got ${direct.loudnessRangeLu.toFixed(3)}`
  );
});

test("4x polyphase FIR oversampled True Peak detects inter-sample overs accurately", () => {
  const sr = 44100;
  // fs/4 sine sampled at 45-degree phase offset: sample values are +-0.7071 (-3.01 dBFS),
  // but the true continuous analog peak between samples is 1.000 (0.00 dBTP)!
  const ch = makeSine(sr / 4, sr, 0.2, 1.0, Math.PI / 4);
  const peaks = measurePeaks([ch]);
  assert.ok(
    Math.abs(peaks.samplePeakDbfs - -3.01) < 0.05,
    `Sample peak should be ~-3.01 dBFS, got ${peaks.samplePeakDbfs.toFixed(3)}`
  );
  assert.ok(
    Math.abs(peaks.truePeakEstimateDbtp - 0.0) < 0.15,
    `4x True Peak should recover ~0.0 dBTP inter-sample peak, got ${peaks.truePeakEstimateDbtp.toFixed(3)}`
  );
  assert.ok(
    peaks.truePeakEstimateDbtp > peaks.samplePeakDbfs + 2.8,
    "True Peak must detect the +3 dB inter-sample overshoot"
  );
});

test("Streaming normalization matrix: all 8 platforms behave per specification", () => {
  assert.equal(STREAMING_PLATFORMS.length, 8);

  // Case 1: Loud brickwalled master (-6.2 LUFS, -0.1 dBTP)
  const loudMatrix = evaluateStreamingMatrix({
    integratedLufs: -6.2,
    truePeakEstimateDbtp: -0.1,
  });
  assert.equal(loudMatrix.rawCodecRisk, "clip-risk");
  assert.equal(loudMatrix.byId["bandcamp"].gainChangeDb, 0);
  assert.ok(Math.abs(loudMatrix.byId["spotify-normal"].gainChangeDb - -7.8) < 1e-6);
  assert.ok(Math.abs(loudMatrix.byId["spotify-loud"].gainChangeDb - -4.8) < 1e-6);
  assert.equal(loudMatrix.byId["spotify-loud"].limiterTriggered, false);
  assert.ok(Math.abs(loudMatrix.byId["apple-music"].gainChangeDb - -9.8) < 1e-6);
  assert.ok(Math.abs(loudMatrix.byId["youtube"].gainChangeDb - -7.8) < 1e-6);
  assert.ok(Math.abs(loudMatrix.byId["tidal"].gainChangeDb - -7.8) < 1e-6);
  assert.ok(Math.abs(loudMatrix.byId["amazon-music"].gainChangeDb - -7.8) < 1e-6);
  assert.ok(Math.abs(loudMatrix.byId["deezer"].gainChangeDb - -8.8) < 1e-6);
  for (const row of loudMatrix.rows) {
    assert.equal(row.codecCeilingRisk, "clip-risk");
  }

  // Case 2: Quiet dynamic master (-18.0 LUFS, -3.0 dBTP)
  // Verifies YouTube/Tidal turn-down-only, Amazon shown unchanged, vs Spotify Normal headroom cap vs Spotify Loud limiter
  const quietMatrix = evaluateStreamingMatrix({
    integratedLufs: -18.0,
    truePeakEstimateDbtp: -3.0,
  });
  assert.equal(quietMatrix.rawCodecRisk, "safe");
  // Turn-down-only platforms must NOT boost quiet masters
  assert.equal(quietMatrix.byId["youtube"].gainChangeDb, 0);
  assert.equal(quietMatrix.byId["youtube"].effectiveLufs, -18.0);
  assert.equal(quietMatrix.byId["tidal"].gainChangeDb, 0);
  assert.equal(quietMatrix.byId["amazon-music"].gainChangeDb, 0);
  // Bandcamp raw = 0 dB
  assert.equal(quietMatrix.byId["bandcamp"].gainChangeDb, 0);
  // Spotify Normal (-14 target, desired +4 dB, but only +2 dB headroom to -1.0 dBTP)
  assert.ok(Math.abs(quietMatrix.byId["spotify-normal"].gainChangeDb - 2.0) < 1e-6);
  assert.ok(Math.abs(quietMatrix.byId["spotify-normal"].effectiveLufs - -16.0) < 1e-6);
  assert.ok(Math.abs(quietMatrix.byId["spotify-normal"].effectiveTruePeakDbtp - -1.0) < 1e-6);
  assert.equal(quietMatrix.byId["spotify-normal"].limiterTriggered, false);
  // Deezer (-15 target, desired +3 dB, headroom-capped at +2 dB to -1.0 dBTP)
  assert.ok(Math.abs(quietMatrix.byId["deezer"].gainChangeDb - 2.0) < 1e-6);
  assert.ok(Math.abs(quietMatrix.byId["deezer"].effectiveTruePeakDbtp - -1.0) < 1e-6);
  // Apple Music (-16 target, desired +2 dB, fits cleanly in +2 dB headroom)
  assert.ok(Math.abs(quietMatrix.byId["apple-music"].gainChangeDb - 2.0) < 1e-6);
  assert.ok(Math.abs(quietMatrix.byId["apple-music"].effectiveLufs - -16.0) < 1e-6);
  // Spotify Loud (-11 target, boosts +7 dB -> projected peak +4.0 dB > -1.0 dB -> Limiter engaged!)
  assert.ok(Math.abs(quietMatrix.byId["spotify-loud"].gainChangeDb - 7.0) < 1e-6);
  assert.equal(quietMatrix.byId["spotify-loud"].limiterTriggered, true);
  assert.ok(Math.abs(quietMatrix.byId["spotify-loud"].effectiveTruePeakDbtp - -1.0) < 1e-6);
  assert.ok(Math.abs(quietMatrix.byId["spotify-loud"].limiterReductionDb - 5.0) < 1e-6);
  assert.equal(quietMatrix.byId["spotify-loud"].codecCeilingRisk, "caution");
});

test("Spotify Loud limiter follows the published -1 dB sample-value threshold", () => {
  // -13 LUFS boosted 2 dB. Sample peak -3.2 -> -1.2 dB: below -1 dB, so no limiting,
  // even though the true peak lands at -0.8 dBTP.
  const under = evaluateStreamingMatrix({
    integratedLufs: -13.0,
    truePeakEstimateDbtp: -2.8,
    samplePeakDbfs: -3.2,
  }).byId["spotify-loud"];
  assert.equal(under.limiterTriggered, false);
  assert.ok(Math.abs(under.effectiveTruePeakDbtp - -0.8) < 1e-6);

  // Sample peak -2.5 -> -0.5 dB: 0.5 dB over the threshold
  const over = evaluateStreamingMatrix({
    integratedLufs: -13.0,
    truePeakEstimateDbtp: -2.3,
    samplePeakDbfs: -2.5,
  }).byId["spotify-loud"];
  assert.equal(over.limiterTriggered, true);
  assert.ok(Math.abs(over.limiterReductionDb - 0.5) < 1e-6);
  assert.equal(over.ceilingDbtp, -1.0);
});

test("Codec clip-risk detection at -1.0 dBTP threshold", () => {
  const safe = evaluateStreamingMatrix({ integratedLufs: -12.0, truePeakEstimateDbtp: -1.1 });
  assert.equal(safe.rawCodecRisk, "safe");
  assert.equal(safe.byId["spotify-normal"].codecCeilingRisk, "safe");

  const hotCaution = evaluateStreamingMatrix({ integratedLufs: -8.5, truePeakEstimateDbtp: -1.2 });
  assert.equal(hotCaution.rawCodecRisk, "caution");
  assert.equal(hotCaution.byId["spotify-normal"].codecCeilingRisk, "caution");

  const hotClipRisk = evaluateStreamingMatrix({ integratedLufs: -12.0, truePeakEstimateDbtp: -0.9 });
  assert.equal(hotClipRisk.rawCodecRisk, "clip-risk");
  assert.equal(hotClipRisk.byId["spotify-normal"].codecCeilingRisk, "clip-risk");
});

test("WAV encode/parse roundtrip across 16/24/32-bit PCM and 32-bit float", () => {
  const sr = 48000;
  const chL = makeSine(440, sr, 0.25, 0.5);
  const chR = makeSine(660, sr, 0.25, 0.35);

  const configs = [
    { bitDepth: 16, float: false, tol: 1e-4 },
    { bitDepth: 24, float: false, tol: 1e-6 },
    { bitDepth: 32, float: false, tol: 1e-6 },
    { bitDepth: 32, float: true, tol: 1e-7 },
  ];

  for (const cfg of configs) {
    const buf = encodeWav([chL, chR], sr, { bitDepth: cfg.bitDepth, float: cfg.float });
    const decoded = parseWav(buf);
    assert.equal(decoded.sampleRate, sr);
    assert.equal(decoded.numChannels, 2);
    assert.equal(decoded.numFrames, chL.length);
    assert.equal(decoded.bitDepth, cfg.bitDepth);

    let maxErr = 0;
    for (let i = 0; i < chL.length; i++) {
      const eL = Math.abs(decoded.channels[0][i] - chL[i]);
      const eR = Math.abs(decoded.channels[1][i] - chR[i]);
      if (eL > maxErr) maxErr = eL;
      if (eR > maxErr) maxErr = eR;
    }
    assert.ok(
      maxErr <= cfg.tol,
      `${cfg.bitDepth}-bit ${cfg.float ? "float" : "PCM"} maxErr=${maxErr} exceeded ${cfg.tol}`
    );
  }
});

test("Built-in Dynamic vs. Crushed demo hits target LUFS, True Peak, PLR, and LRA contrast", () => {
  const demo = generateDynamicVsCrushedDemo();
  assert.equal(demo.tracks.length, 2);

  const [trackA, trackB] = demo.tracks;
  const statsA = analyzeLoudness(trackA.channels, trackA.sampleRate);
  const statsB = analyzeLoudness(trackB.channels, trackB.sampleRate);

  // Master A: ~ -11.5 LUFS, True Peak ~ -1.3 dBTP, PLR ~ 10.2 dB
  assert.ok(
    Math.abs(statsA.integratedLufs - -11.5) <= 0.2,
    `Demo A LUFS expected ~-11.5, got ${statsA.integratedLufs.toFixed(2)}`
  );
  assert.ok(
    Math.abs(statsA.truePeakEstimateDbtp - -1.3) <= 0.15,
    `Demo A True Peak expected ~-1.3 dBTP, got ${statsA.truePeakEstimateDbtp.toFixed(2)}`
  );
  assert.ok(
    Math.abs(statsA.plrDb - 10.2) <= 0.3,
    `Demo A PLR expected ~10.2 dB, got ${statsA.plrDb.toFixed(2)}`
  );

  // Master B: ~ -6.2 LUFS, True Peak ~ -0.1 dBTP, PLR ~ 6.1 dB
  assert.ok(
    Math.abs(statsB.integratedLufs - -6.2) <= 0.2,
    `Demo B LUFS expected ~-6.2, got ${statsB.integratedLufs.toFixed(2)}`
  );
  assert.ok(
    Math.abs(statsB.truePeakEstimateDbtp - -0.1) <= 0.15,
    `Demo B True Peak expected ~-0.1 dBTP, got ${statsB.truePeakEstimateDbtp.toFixed(2)}`
  );
  assert.ok(
    Math.abs(statsB.plrDb - 6.1) <= 0.35,
    `Demo B PLR expected ~6.1 dB, got ${statsB.plrDb.toFixed(2)}`
  );

  // Dynamic master preserves higher LRA, PLR, and Crest Factor than crushed master
  assert.ok(statsA.loudnessRangeLu > statsB.loudnessRangeLu + 0.8);
  assert.ok(statsA.plrDb > statsB.plrDb + 3.5);
  assert.ok(statsA.crestFactorDb > statsB.crestFactorDb + 3.0);

  // Normalization matrix contrast on Spotify Normal
  const matA = evaluateStreamingMatrix(statsA);
  const matB = evaluateStreamingMatrix(statsB);
  assert.equal(matA.rawCodecRisk, "safe");
  assert.equal(matB.rawCodecRisk, "clip-risk");
  assert.ok(matB.byId["spotify-normal"].gainChangeDb < -7.5);
  assert.ok(matA.byId["spotify-normal"].gainChangeDb > -3.0);

  // Report generation includes both tracks and contains zero em-dashes
  const report = formatNormalizationReport(
    {
      name: trackA.filename,
      sampleRate: trackA.sampleRate,
      numChannels: trackA.numChannels,
      formatName: trackA.formatName,
      durationSec: trackA.durationSec,
      metrics: statsA,
      matrix: matA,
    },
    {
      name: trackB.filename,
      sampleRate: trackB.sampleRate,
      numChannels: trackB.numChannels,
      formatName: trackB.formatName,
      durationSec: trackB.durationSec,
      metrics: statsB,
      matrix: matB,
    }
  );
  assert.ok(report.includes("MASTER A"));
  assert.ok(report.includes("MASTER B"));
  assert.ok(report.includes("Spotify (Normal)"));
  assert.ok(report.includes("Bandcamp / CD / Vinyl Ref"));
  assert.equal(report.includes("\u2014"), false, "Report must not contain em-dashes");
});

test("K-weighting coefficients reject invalid sample rates and simulatePlatform handles silence", () => {
  assert.throws(() => computeKWeightingCoefficients(0));
  assert.throws(() => computeKWeightingCoefficients(-44100));

  const silentRes = analyzeLoudness([new Float32Array(44100), new Float32Array(44100)], 44100);
  assert.equal(silentRes.isSilent, true);
  assert.equal(silentRes.loudnessRangeLu, 0);

  const sim = simulatePlatform(STREAMING_PLATFORMS[1], silentRes);
  assert.equal(sim.gainChangeDb, 0);
  assert.equal(sim.limiterTriggered, false);
  assert.equal(sim.codecCeilingRisk, "safe");
});

test("Spotify Loud limiter uses Spotify's figures and plays quiet audio at the shown gain", () => {
  const param = () => ({ value: 0 });
  const ctx = {
    createGain: () => ({ gain: { value: 1 }, connect() {} }),
    createDynamicsCompressor: () => ({
      threshold: param(),
      knee: param(),
      ratio: param(),
      attack: param(),
      release: param(),
      connect(target) {
        this.next = target;
      },
    }),
  };
  const { input, output } = createSpotifyLoudLimiter(ctx);
  // support.spotify.com, loudness normalization: -1 dB, 5 ms attack, 100 ms decay
  assert.equal(input.threshold.value, -1);
  assert.equal(input.attack.value, 0.005);
  assert.equal(input.release.value, 0.1);
  assert.equal(input.knee.value, 0, "the makeup trim is only exact for a hard knee");

  // Web Audio API makeup gain at -1 dB and 20:1: 0 dBFS comes out at -0.95 dB, and 0.95 * 0.6 = 0.57 dB
  assert.equal(input.next, output);
  assert.ok(Math.abs(20 * Math.log10(output.gain.value) + 0.57) < 1e-9);

  const app = readFileSync(new URL("../../../site/public/app.js", import.meta.url), "utf8");
  assert.match(app, /createSpotifyLoudLimiter\(ctx\)/);
  assert.doesNotMatch(app, /createDynamicsCompressor/);
});

test("Amazon Music does not claim to know what happens to quiet tracks", () => {
  const quiet = { integratedLufs: -18, truePeakEstimateDbtp: -3 };
  const { byId } = evaluateStreamingMatrix(quiet);
  assert.match(byId["amazon-music"].plainSummary, /no source on whether quiet tracks are turned up/);
  assert.doesNotMatch(byId["amazon-music"].modeLabel, /never/);
  assert.match(byId["youtube"].plainSummary, /platform never boosts/);
});
