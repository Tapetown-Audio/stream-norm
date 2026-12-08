/**
 * ITU-R BS.1770-4 & EBU R128 (Tech 3342) K-Weighted Loudness Analyzer.
 *
 * Implements:
 * - Two-stage K-weighting biquad filters (pre-filter high-shelf + RLB high-pass)
 *   with exact bilinear transform coefficients computed for any sample rate
 *   (44.1 / 48 / 88.2 / 96 kHz and beyond).
 * - 400 ms gated loudness blocks with 75% overlap (100 ms hop).
 * - Absolute gate (-70 LUFS) and relative gate (-10 LU) for Integrated LUFS.
 * - Maximum 3.0 s short-term loudness (100 ms hop).
 * - EBU Tech 3342 Loudness Range (LRA): 95th minus 10th percentile of gated
 *   3.0 s short-term loudness blocks (-70 LUFS absolute gate, -20 LU relative gate).
 * - Sample peak (dBFS), 4x polyphase FIR oversampled true-peak estimate (dBTP),
 *   RMS (dBFS), crest factor (dB), and Peak-to-Loudness Ratio (PLR = True Peak - Integrated LUFS).
 */

const ABSOLUTE_GATE_LUFS = -70.0;
const RELATIVE_GATE_OFFSET_LU = -10.0;
const LRA_RELATIVE_GATE_OFFSET_LU = -20.0;
const BS1770_CONSTANT = -0.691;
const EPS = 1e-20;

// Surround channel weight (+1.5 dB = 10^(1.5/10)) per ITU-R BS.1770-4
const SURROUND_WEIGHT = 1.4125375446227544;

/**
 * Computes ITU-R BS.1770-4 two-stage K-weighting biquad coefficients for any sample rate.
 * Uses the bilinear transform derivation (De Man 2018) that matches the ITU-R BS.1770-4
 * 48 kHz reference tables to full double precision while scaling accurately to
 * 44.1, 48, 88.2, 96 kHz, and arbitrary sample rates.
 *
 * @param {number} sampleRate
 * @returns {{
 *   preFilter: { b0: number, b1: number, b2: number, a1: number, a2: number },
 *   rlbFilter: { b0: number, b1: number, b2: number, a1: number, a2: number }
 * }}
 */
export function computeKWeightingCoefficients(sampleRate) {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error(`Invalid sampleRate: ${sampleRate}`);
  }

  // Stage 1: Acoustic head-model high-shelf pre-filter (+4 dB above ~1.68 kHz)
  const db = 3.999843853973347;
  const f0Shelf = 1681.974450955533;
  const qShelf = 0.7071752369554196;
  const kShelf = Math.tan((Math.PI * f0Shelf) / sampleRate);
  const vh = Math.pow(10, db / 20);
  const vb = Math.pow(vh, 0.4996667741545416);
  const a0Shelf = 1 + kShelf / qShelf + kShelf * kShelf;

  const preFilter = {
    b0: (vh + (vb * kShelf) / qShelf + kShelf * kShelf) / a0Shelf,
    b1: (2 * (kShelf * kShelf - vh)) / a0Shelf,
    b2: (vh - (vb * kShelf) / qShelf + kShelf * kShelf) / a0Shelf,
    a1: (2 * (kShelf * kShelf - 1)) / a0Shelf,
    a2: (1 - kShelf / qShelf + kShelf * kShelf) / a0Shelf,
  };

  // Stage 2: RLB (Revised Low-frequency B-curve) 2nd-order high-pass filter (~38.1 Hz)
  const f0Hp = 38.13547087602444;
  const qHp = 0.5003270373238773;
  const kHp = Math.tan((Math.PI * f0Hp) / sampleRate);
  const a0Hp = 1 + kHp / qHp + kHp * kHp;

  const rlbFilter = {
    b0: 1.0,
    b1: -2.0,
    b2: 1.0,
    a1: (2 * (kHp * kHp - 1)) / a0Hp,
    a2: (1 - kHp / qHp + kHp * kHp) / a0Hp,
  };

  return { preFilter, rlbFilter };
}

/**
 * Applies a Direct Form II Transposed biquad filter in Float64 precision.
 * @param {ArrayLike<number>} input
 * @param {{ b0: number, b1: number, b2: number, a1: number, a2: number }} coeffs
 * @param {Float64Array} [output]
 * @returns {Float64Array}
 */
function applyBiquad(input, coeffs, output) {
  const n = input.length;
  const out = output ?? new Float64Array(n);
  const { b0, b1, b2, a1, a2 } = coeffs;
  let z1 = 0;
  let z2 = 0;

  for (let i = 0; i < n; i++) {
    const x = input[i];
    const y = b0 * x + z1;
    z1 = b1 * x - a1 * y + z2;
    z2 = b2 * x - a2 * y;
    out[i] = y;
  }
  return out;
}

/**
 * Applies the full 2-stage ITU-R BS.1770-4 K-weighting filter chain to a single channel.
 * @param {ArrayLike<number>} channel
 * @param {number} sampleRate
 * @returns {Float64Array}
 */
export function applyKWeighting(channel, sampleRate) {
  const { preFilter, rlbFilter } = computeKWeightingCoefficients(sampleRate);
  const stage1 = applyBiquad(channel, preFilter);
  return applyBiquad(stage1, rlbFilter, stage1);
}

/**
 * Returns ITU-R BS.1770-4 channel weights G_i.
 * @param {number} numChannels
 * @returns {number[]}
 */
export function getChannelWeights(numChannels) {
  if (numChannels === 1) return [1.0];
  if (numChannels === 2) return [1.0, 1.0];
  if (numChannels === 3) return [1.0, 1.0, 1.0];
  if (numChannels === 4) return [1.0, 1.0, SURROUND_WEIGHT, SURROUND_WEIGHT];
  if (numChannels === 6) {
    // 5.1 layout: L, R, C, LFE (excluded), Ls, Rs
    return [1.0, 1.0, 1.0, 0.0, SURROUND_WEIGHT, SURROUND_WEIGHT];
  }
  return new Array(numChannels).fill(1.0);
}

// Precomputed 4-phase, 12-tap-per-phase windowed-sinc FIR kernels for 4x true-peak oversampling.
// Phase 0 is exact unit impulse (original samples); Phases 1, 2, 3 interpolate at +0.25, +0.50, +0.75.
const TRUE_PEAK_PHASES = (() => {
  const tapsPerPhase = 12;
  const half = tapsPerPhase / 2;
  const phases = [];

  for (let p = 1; p <= 3; p++) {
    const frac = p / 4;
    const kernel = new Float64Array(tapsPerPhase);
    let sum = 0;
    for (let k = 0; k < tapsPerPhase; k++) {
      const t = frac + (half - 1 - k);
      const x = Math.PI * t;
      const sinc = Math.abs(x) < 1e-12 ? 1.0 : Math.sin(x) / x;
      const u = (k + 0.5 - frac) / tapsPerPhase;
      const w =
        0.42 - 0.5 * Math.cos(2 * Math.PI * u) + 0.08 * Math.cos(4 * Math.PI * u);
      kernel[k] = sinc * w;
      sum += kernel[k];
    }
    for (let k = 0; k < tapsPerPhase; k++) {
      kernel[k] /= sum;
    }
    phases.push(kernel);
  }
  return phases;
})();

/**
 * Estimates sample peak and 4x polyphase FIR oversampled true peak across all channels.
 * @param {ArrayLike<number>[]} channels
 * @returns {{ samplePeakLinear: number, samplePeakDbfs: number, truePeakLinear: number, truePeakEstimateDbtp: number }}
 */
export function measurePeaks(channels) {
  let maxSample = 0;
  let maxTrue = 0;
  const k1 = TRUE_PEAK_PHASES[0];
  const k2 = TRUE_PEAK_PHASES[1];
  const k3 = TRUE_PEAK_PHASES[2];

  for (let c = 0; c < channels.length; c++) {
    const ch = channels[c];
    const len = ch.length;
    for (let i = 0; i < len; i++) {
      const a = Math.abs(ch[i]);
      if (a > maxSample) maxSample = a;
      if (a > maxTrue) maxTrue = a;
    }

    if (len < 12) continue;

    const checkThreshold = maxSample * 0.35;
    for (let i = 5; i < len - 6; i++) {
      const s0 = Math.abs(ch[i]);
      const s1 = Math.abs(ch[i + 1]);
      if (s0 < checkThreshold && s1 < checkThreshold) continue;

      const base = i - 5;
      let y1 = 0;
      let y2 = 0;
      let y3 = 0;
      for (let t = 0; t < 12; t++) {
        const v = ch[base + t];
        y1 += v * k1[t];
        y2 += v * k2[t];
        y3 += v * k3[t];
      }
      const a1 = Math.abs(y1);
      const a2 = Math.abs(y2);
      const a3 = Math.abs(y3);
      if (a1 > maxTrue) maxTrue = a1;
      if (a2 > maxTrue) maxTrue = a2;
      if (a3 > maxTrue) maxTrue = a3;
    }
  }

  const samplePeakDbfs = maxSample > 0 ? 20 * Math.log10(maxSample) : -Infinity;
  const truePeakEstimateDbtp = maxTrue > 0 ? 20 * Math.log10(maxTrue) : -Infinity;

  return {
    samplePeakLinear: maxSample,
    samplePeakDbfs,
    truePeakLinear: maxTrue,
    truePeakEstimateDbtp,
  };
}

/**
 * Computes a linear-interpolated percentile on a sorted ascending array.
 * @param {number[]} sorted
 * @param {number} p - Percentile in [0, 1]
 * @returns {number}
 */
function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const idx = p * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  const frac = idx - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

/**
 * Computes EBU R128 (Tech 3342) Loudness Range (LRA) in LU from 3.0 s short-term
 * weighted mean-square block powers.
 *
 * Procedure per EBU Tech 3342:
 * 1. Absolute gate at -70.0 LUFS.
 * 2. Relative gate at -20.0 LU below the power-domain average of absolute-gated blocks.
 * 3. LRA = 95th percentile minus 10th percentile of remaining short-term LUFS values.
 *
 * @param {number[]} shortTermPowers - Mean weighted K-filtered energy per 3.0 s block
 * @returns {{ loudnessRangeLu: number, gatedShortTermCount: number }}
 */
export function computeLoudnessRangeFromPowers(shortTermPowers) {
  if (!Array.isArray(shortTermPowers) || shortTermPowers.length < 2) {
    return { loudnessRangeLu: 0, gatedShortTermCount: 0 };
  }

  const absThresholdPower = Math.pow(10, (ABSOLUTE_GATE_LUFS - BS1770_CONSTANT) / 10);
  let absSum = 0;
  let absCount = 0;
  for (let i = 0; i < shortTermPowers.length; i++) {
    const p = shortTermPowers[i];
    if (p > absThresholdPower) {
      absSum += p;
      absCount++;
    }
  }

  if (absCount < 2) {
    return { loudnessRangeLu: 0, gatedShortTermCount: absCount };
  }

  const absMeanLufs = BS1770_CONSTANT + 10 * Math.log10(absSum / absCount);
  const relGateLufs = absMeanLufs + LRA_RELATIVE_GATE_OFFSET_LU;
  const relThresholdPower = Math.pow(10, (relGateLufs - BS1770_CONSTANT) / 10);
  const effectiveThreshold = Math.max(absThresholdPower, relThresholdPower);

  const gatedLufs = [];
  for (let i = 0; i < shortTermPowers.length; i++) {
    const p = shortTermPowers[i];
    if (p > effectiveThreshold) {
      gatedLufs.push(BS1770_CONSTANT + 10 * Math.log10(p));
    }
  }

  if (gatedLufs.length < 2) {
    return { loudnessRangeLu: 0, gatedShortTermCount: gatedLufs.length };
  }

  gatedLufs.sort((a, b) => a - b);
  const p10 = percentile(gatedLufs, 0.1);
  const p95 = percentile(gatedLufs, 0.95);
  return {
    loudnessRangeLu: Math.max(0, p95 - p10),
    gatedShortTermCount: gatedLufs.length,
  };
}

/**
 * Analyzes ITU-R BS.1770-4 integrated loudness, 3 s max short-term loudness,
 * EBU R128 Tech 3342 Loudness Range (LRA), sample peak, 4x oversampled true peak
 * estimate, RMS, crest factor, and Peak-to-Loudness Ratio (PLR).
 *
 * @param {ArrayLike<number>[]} channels - Array of channel sample arrays
 * @param {number} sampleRate
 * @returns {{
 *   sampleRate: number,
 *   numChannels: number,
 *   numFrames: number,
 *   durationSec: number,
 *   integratedLufs: number,
 *   shortTermMaxLufs: number,
 *   loudnessRangeLu: number,
 *   samplePeakDbfs: number,
 *   truePeakEstimateDbtp: number,
 *   rmsDbfs: number,
 *   crestFactorDb: number,
 *   plrDb: number,
 *   gatedBlockCount: number,
 *   totalBlockCount: number,
 *   shortTermBlockCount: number,
 *   isSilent: boolean
 * }}
 */
export function analyzeLoudness(channels, sampleRate) {
  if (!Array.isArray(channels) || channels.length === 0) {
    throw new Error("analyzeLoudness requires a non-empty array of audio channels");
  }
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error(`Invalid sampleRate: ${sampleRate}`);
  }

  const numChannels = channels.length;
  const numFrames = channels[0].length;
  const durationSec = numFrames / sampleRate;

  if (numFrames === 0) {
    return {
      sampleRate,
      numChannels,
      numFrames: 0,
      durationSec: 0,
      integratedLufs: -Infinity,
      shortTermMaxLufs: -Infinity,
      loudnessRangeLu: 0,
      samplePeakDbfs: -Infinity,
      truePeakEstimateDbtp: -Infinity,
      rmsDbfs: -Infinity,
      crestFactorDb: 0,
      plrDb: 0,
      gatedBlockCount: 0,
      totalBlockCount: 0,
      shortTermBlockCount: 0,
      isSilent: true,
    };
  }

  // 1. Sample peak, 4x true peak, and unweighted RMS across all channels
  const { samplePeakDbfs, truePeakEstimateDbtp } = measurePeaks(channels);

  let totalSq = 0;
  for (let c = 0; c < numChannels; c++) {
    const ch = channels[c];
    for (let i = 0; i < numFrames; i++) {
      const v = ch[i];
      totalSq += v * v;
    }
  }
  const meanSqAll = totalSq / (numFrames * numChannels);
  const rmsDbfs = meanSqAll > 0 ? 10 * Math.log10(meanSqAll) : -Infinity;

  // 2. K-weight each active channel (skip LFE if weight === 0)
  const weights = getChannelWeights(numChannels);
  const { preFilter, rlbFilter } = computeKWeightingCoefficients(sampleRate);
  const kWeighted = [];
  for (let c = 0; c < numChannels; c++) {
    if (weights[c] === 0) {
      kWeighted.push(null);
      continue;
    }
    const filtered = applyBiquad(channels[c], preFilter);
    applyBiquad(filtered, rlbFilter, filtered);
    kWeighted.push(filtered);
  }

  // 3. Prefix sums of weighted squared energy per frame for O(1) window energies
  const hopSamples = Math.max(1, Math.round(0.1 * sampleRate));
  const blockSamples = Math.max(1, Math.round(0.4 * sampleRate));
  const shortTermSamples = Math.max(1, Math.round(3.0 * sampleRate));

  const blockPowers = [];
  if (numFrames >= blockSamples) {
    const cumEnergy = new Float64Array(numFrames + 1);
    for (let i = 0; i < numFrames; i++) {
      let e = 0;
      for (let c = 0; c < numChannels; c++) {
        const kw = kWeighted[c];
        if (!kw) continue;
        const v = kw[i];
        e += weights[c] * v * v;
      }
      cumEnergy[i + 1] = cumEnergy[i] + e;
    }

    for (let start = 0; start + blockSamples <= numFrames; start += hopSamples) {
      const meanWeightedEnergy = (cumEnergy[start + blockSamples] - cumEnergy[start]) / blockSamples;
      blockPowers.push(meanWeightedEnergy);
    }

    // 3.0 s short-term loudness blocks (100 ms hop) for both Short-Term Max and EBU R128 LRA
    const shortTermPowers = [];
    let maxShortTermEnergy = 0;
    if (numFrames >= shortTermSamples) {
      for (let start = 0; start + shortTermSamples <= numFrames; start += hopSamples) {
        const e = (cumEnergy[start + shortTermSamples] - cumEnergy[start]) / shortTermSamples;
        shortTermPowers.push(e);
        if (e > maxShortTermEnergy) maxShortTermEnergy = e;
      }
    } else {
      maxShortTermEnergy = cumEnergy[numFrames] / numFrames;
    }

    const shortTermMaxLufs =
      maxShortTermEnergy > EPS
        ? BS1770_CONSTANT + 10 * Math.log10(maxShortTermEnergy)
        : -Infinity;

    const { loudnessRangeLu } = computeLoudnessRangeFromPowers(shortTermPowers);

    // 4. Absolute gate (-70 LUFS)
    const absThresholdPower = Math.pow(10, (ABSOLUTE_GATE_LUFS - BS1770_CONSTANT) / 10);
    let absSum = 0;
    let absCount = 0;
    for (let j = 0; j < blockPowers.length; j++) {
      const p = blockPowers[j];
      if (p > absThresholdPower) {
        absSum += p;
        absCount++;
      }
    }

    if (absCount === 0) {
      return {
        sampleRate,
        numChannels,
        numFrames,
        durationSec,
        integratedLufs: -Infinity,
        shortTermMaxLufs,
        loudnessRangeLu: 0,
        samplePeakDbfs,
        truePeakEstimateDbtp,
        rmsDbfs,
        crestFactorDb: 0,
        plrDb: 0,
        gatedBlockCount: 0,
        totalBlockCount: blockPowers.length,
        shortTermBlockCount: shortTermPowers.length,
        isSilent: true,
      };
    }

    // 5. Relative gate (-10 LU below ungated absolute-passed mean)
    const absMeanPower = absSum / absCount;
    const relGateLufs = BS1770_CONSTANT + 10 * Math.log10(absMeanPower) + RELATIVE_GATE_OFFSET_LU;
    const relThresholdPower = Math.pow(10, (relGateLufs - BS1770_CONSTANT) / 10);
    const effectiveThreshold = Math.max(absThresholdPower, relThresholdPower);

    let relSum = 0;
    let relCount = 0;
    for (let j = 0; j < blockPowers.length; j++) {
      const p = blockPowers[j];
      if (p > effectiveThreshold) {
        relSum += p;
        relCount++;
      }
    }

    const integratedLufs =
      relCount > 0 && relSum > EPS
        ? BS1770_CONSTANT + 10 * Math.log10(relSum / relCount)
        : -Infinity;

    const isSilent = !Number.isFinite(integratedLufs);
    const crestFactorDb =
      Number.isFinite(samplePeakDbfs) && Number.isFinite(rmsDbfs)
        ? samplePeakDbfs - rmsDbfs
        : 0;
    const plrDb =
      Number.isFinite(truePeakEstimateDbtp) && Number.isFinite(integratedLufs)
        ? truePeakEstimateDbtp - integratedLufs
        : 0;

    return {
      sampleRate,
      numChannels,
      numFrames,
      durationSec,
      integratedLufs,
      shortTermMaxLufs,
      loudnessRangeLu,
      samplePeakDbfs,
      truePeakEstimateDbtp,
      rmsDbfs,
      crestFactorDb,
      plrDb,
      gatedBlockCount: relCount,
      totalBlockCount: blockPowers.length,
      shortTermBlockCount: shortTermPowers.length,
      isSilent,
    };
  }

  // Fallback for clips shorter than 400 ms: evaluate single block over full clip
  let sumE = 0;
  for (let i = 0; i < numFrames; i++) {
    for (let c = 0; c < numChannels; c++) {
      const kw = kWeighted[c];
      if (!kw) continue;
      const v = kw[i];
      sumE += weights[c] * v * v;
    }
  }
  const meanE = sumE / numFrames;
  const rawLufs = meanE > EPS ? BS1770_CONSTANT + 10 * Math.log10(meanE) : -Infinity;
  const integratedLufs = rawLufs > ABSOLUTE_GATE_LUFS ? rawLufs : -Infinity;
  const isSilent = !Number.isFinite(integratedLufs);

  return {
    sampleRate,
    numChannels,
    numFrames,
    durationSec,
    integratedLufs,
    shortTermMaxLufs: rawLufs,
    loudnessRangeLu: 0,
    samplePeakDbfs,
    truePeakEstimateDbtp,
    rmsDbfs,
    crestFactorDb:
      Number.isFinite(samplePeakDbfs) && Number.isFinite(rmsDbfs)
        ? samplePeakDbfs - rmsDbfs
        : 0,
    plrDb:
      Number.isFinite(truePeakEstimateDbtp) && Number.isFinite(integratedLufs)
        ? truePeakEstimateDbtp - integratedLufs
        : 0,
    gatedBlockCount: isSilent ? 0 : 1,
    totalBlockCount: 1,
    shortTermBlockCount: 0,
    isSilent,
  };
}
