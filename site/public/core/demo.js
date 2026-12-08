/**
 * Built-in Deterministic "Dynamic vs. Crushed Master" Demo Generator.
 *
 * Synthesizes an 8.6-second stereo studio rhythm groove (4 bars at 112 BPM with
 * a quieter 2-bar verse moving into a fuller 2-bar chorus) rendered in two
 * contrasting mastering passes:
 * - Master A: Dynamic Master (~ -11.5 LUFS, True Peak ~ -1.3 dBTP, PLR ~ 10.2 dB)
 * - Master B: Crushed Master (~ -6.2 LUFS, True Peak ~ -0.1 dBTP, PLR ~ 6.1 dB)
 *
 * Switching between Bandcamp/Raw, Spotify Normal, Apple Music, and YouTube lets
 * listeners immediately hear how normalization turns the crushed master down by
 * -7.8 dB while the dynamic master retains transient impact and chorus lift.
 */

import { analyzeLoudness, measurePeaks } from "./loudness.js";

/**
 * Deterministic PRNG for snare wire and hi-hat noise transients.
 * @param {number} seed
 */
function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return (s / 4294967296) * 2 - 1;
  };
}

/**
 * Envelope-following limiter + smooth soft saturation used to model a mastering
 * limiter pass at a given drive and ceiling.
 * @param {Float32Array[]} channels
 * @param {number} sampleRate
 * @param {number} driveGain
 * @param {number} ceiling
 * @param {number} [releaseSec]
 * @returns {Float32Array[]}
 */
function applyMasteringLimiter(channels, sampleRate, driveGain, ceiling, releaseSec = 0.045) {
  const len = channels[0].length;
  const outL = new Float32Array(len);
  const outR = new Float32Array(len);
  const inL = channels[0];
  const inR = channels[1];

  const attackCoeff = Math.exp(-1 / (0.0005 * sampleRate));
  const releaseCoeff = Math.exp(-1 / (releaseSec * sampleRate));
  let env = 0;

  const tmpL = new Float32Array(len);
  const tmpR = new Float32Array(len);

  for (let i = 0; i < len; i++) {
    const xL = inL[i] * driveGain;
    const xR = inR[i] * driveGain;
    const peak = Math.max(Math.abs(xL), Math.abs(xR));
    if (peak > env) {
      env = env * attackCoeff + peak * (1 - attackCoeff);
    } else {
      env = env * releaseCoeff + peak * (1 - releaseCoeff);
    }
    const gain = env > ceiling ? ceiling / env : 1.0;
    const yL = xL * gain;
    const yR = xR * gain;
    tmpL[i] = Math.tanh(yL / ceiling) * ceiling;
    tmpR[i] = Math.tanh(yR / ceiling) * ceiling;
  }

  // Zero-phase 3-tap smoothing models an oversampled mastering limiter's anti-aliasing filter
  outL[0] = tmpL[0];
  outR[0] = tmpR[0];
  outL[len - 1] = tmpL[len - 1];
  outR[len - 1] = tmpR[len - 1];
  for (let i = 1; i < len - 1; i++) {
    outL[i] = 0.18 * tmpL[i - 1] + 0.64 * tmpL[i] + 0.18 * tmpL[i + 1];
    outR[i] = 0.18 * tmpR[i - 1] + 0.64 * tmpR[i] + 0.18 * tmpR[i + 1];
  }

  return [outL, outR];
}

/**
 * Calibrates a stereo track so both Integrated LUFS and 4x True Peak hit
 * specified targets accurately (used to keep the built-in demo exact).
 * @param {Float32Array[]} baseChannels
 * @param {number} sampleRate
 * @param {number} targetLufs
 * @param {number} targetTruePeakDbtp
 * @param {number} initialDrive
 * @param {number} releaseSec
 * @returns {Float32Array[]}
 */
function calibrateMaster(
  baseChannels,
  sampleRate,
  targetLufs,
  targetTruePeakDbtp,
  initialDrive,
  releaseSec
) {
  const targetPeakLin = Math.pow(10, targetTruePeakDbtp / 20);
  let drive = initialDrive;
  let result = baseChannels;

  // Iterate to converge drive so limiting yields exact LUFS when true-peak normalized
  for (let iter = 0; iter < 8; iter++) {
    result = applyMasteringLimiter(baseChannels, sampleRate, drive, targetPeakLin, releaseSec);
    const peaks = measurePeaks(result);
    if (peaks.truePeakLinear > 0) {
      const peakScale = targetPeakLin / peaks.truePeakLinear;
      for (let c = 0; c < result.length; c++) {
        const ch = result[c];
        for (let i = 0; i < ch.length; i++) {
          ch[i] *= peakScale;
        }
      }
    }
    const stats = analyzeLoudness(result, sampleRate);
    if (!Number.isFinite(stats.integratedLufs)) break;
    const errDb = targetLufs - stats.integratedLufs;
    if (Math.abs(errDb) < 0.05) break;
    drive *= Math.pow(10, Math.max(-10, Math.min(10, errDb * 2.2)) / 20);
  }

  return result;
}

/**
 * Generates the built-in deterministic Dynamic vs. Crushed Master demo.
 *
 * @param {{ sampleRate?: number, durationSec?: number }} [options]
 * @returns {{
 *   sampleRate: number,
 *   tracks: Array<{
 *     id: "A" | "B",
 *     label: string,
 *     filename: string,
 *     sampleRate: number,
 *     numChannels: number,
 *     bitDepth: number,
 *     formatName: string,
 *     durationSec: number,
 *     channels: Float32Array[]
 *   }>
 * }}
 */
export function generateDynamicVsCrushedDemo(options = {}) {
  const sampleRate = options.sampleRate ?? 44100;
  const bpm = 112;
  const beatSec = 60 / bpm;
  const beats = 16; // 4 bars (~8.57 s)
  const durationSec = options.durationSec ?? beats * beatSec;
  const numFrames = Math.round(durationSec * sampleRate);

  const left = new Float32Array(numFrames);
  const right = new Float32Array(numFrames);
  const rng = makeRng(20261208);

  // Bar chord progression in D minor (Dm -> Bb -> F -> C)
  const chordRoots = [73.42, 116.54, 87.31, 130.81];
  const chordVoicings = [
    [146.83, 220.0, 261.63, 349.23],
    [116.54, 174.61, 233.08, 293.66],
    [174.61, 220.0, 261.63, 349.23],
    [130.81, 196.0, 261.63, 329.63],
  ];

  // 1. Musical bass + stereo guitar/organ bed (bars 1-2 softer verse, bars 3-4 fuller chorus)
  for (let i = 0; i < numFrames; i++) {
    const t = i / sampleRate;
    const beatPos = t / beatSec;
    const barIdx = Math.min(3, Math.floor(beatPos / 4));
    const sectionGain = barIdx < 2 ? 0.54 : 1.15;
    const eighthPos = (beatPos * 2) % 1;
    const bassEnv = Math.exp(-eighthPos * 4.2);

    const rootHz = chordRoots[barIdx];
    const bass =
      (Math.sin(2 * Math.PI * rootHz * t) * 0.72 +
        Math.sin(2 * Math.PI * rootHz * 2 * t) * 0.22 +
        Math.sin(2 * Math.PI * rootHz * 3 * t) * 0.06) *
      bassEnv *
      0.17 *
      sectionGain;

    const chordPulse = 0.42 + 0.58 * Math.exp(-((beatPos % 1) * 3.6));
    const freqs = chordVoicings[barIdx];
    let gL = 0;
    let gR = 0;
    for (let v = 0; v < freqs.length; v++) {
      const f = freqs[v];
      const sL = Math.sin(2 * Math.PI * (f * (1 - 0.0014 * (v - 1.5))) * t + v * 0.5);
      const sR = Math.sin(2 * Math.PI * (f * (1 + 0.0014 * (v - 1.5))) * t + v * 1.2);
      const panL = v % 2 === 0 ? 0.74 : 0.34;
      const panR = v % 2 === 0 ? 0.34 : 0.74;
      gL += sL * panL;
      gR += sR * panR;
    }
    gL *= 0.048 * chordPulse * sectionGain;
    gR *= 0.048 * chordPulse * sectionGain;

    left[i] += bass + gL;
    right[i] += bass + gR;
  }

  // 2. Dynamic drum kit transients (kick, snare, hi-hat)
  const addKick = (startSample, amp = 0.72) => {
    const dur = Math.round(0.24 * sampleRate);
    let phase = 0;
    for (let n = 0; n < dur && startSample + n < numFrames; n++) {
      const t = n / sampleRate;
      const freq = 46 + 118 * Math.exp(-t * 44);
      phase += (2 * Math.PI * freq) / sampleRate;
      const body = Math.sin(phase) * Math.exp(-t * 14);
      const click = Math.sin(2 * Math.PI * 1950 * t) * Math.exp(-t * 250) * 0.3;
      const sample = (body + click) * amp;
      left[startSample + n] += sample;
      right[startSample + n] += sample;
    }
  };

  const addSnare = (startSample, amp = 0.7) => {
    const dur = Math.round(0.22 * sampleRate);
    let lpL = 0;
    let lpR = 0;
    for (let n = 0; n < dur && startSample + n < numFrames; n++) {
      const t = n / sampleRate;
      const shell =
        (Math.sin(2 * Math.PI * 195 * t) * 0.7 + Math.sin(2 * Math.PI * 340 * t) * 0.3) *
        Math.exp(-t * 22);
      const snap = Math.sin(2 * Math.PI * 1150 * t) * Math.exp(-t * 170) * 0.36;
      const nL = rng();
      const nR = rng();
      lpL = lpL * 0.68 + nL * 0.32;
      lpR = lpR * 0.68 + nR * 0.32;
      const wireEnv = Math.exp(-t * 26) * 0.48;
      left[startSample + n] += (shell + snap + lpL * wireEnv) * amp;
      right[startSample + n] += (shell + snap + lpR * wireEnv) * amp;
    }
  };

  const addHat = (startSample, amp = 0.16, open = false) => {
    const dur = Math.round((open ? 0.15 : 0.045) * sampleRate);
    let prev = 0;
    let lp = 0;
    for (let n = 0; n < dur && startSample + n < numFrames; n++) {
      const t = n / sampleRate;
      const white = rng();
      // Band-limited hi-hat shimmer (removes Nyquist aliasing spikes)
      const hp = white - prev * 0.72;
      prev = white;
      lp = lp * 0.65 + hp * 0.35;
      const env = Math.exp(-t * (open ? 22 : 85));
      const s = lp * env * amp;
      left[startSample + n] += s * 0.68;
      right[startSample + n] += s * 0.42;
    }
  };

  for (let bar = 0; bar < 4; bar++) {
    const barBeat = bar * 4;
    const isChorus = bar >= 2;
    const drumScale = isChorus ? 1.05 : 0.72;
    const kickBeats = isChorus ? [0, 1.5, 2, 2.75] : [0, 2, 2.75];
    const snareBeats = [1, 3];

    for (const kb of kickBeats) {
      addKick(
        Math.round((barBeat + kb) * beatSec * sampleRate),
        (kb === 0 ? 0.8 : 0.68) * drumScale
      );
    }
    for (const sb of snareBeats) {
      addSnare(Math.round((barBeat + sb) * beatSec * sampleRate), 0.75 * drumScale);
    }
    for (let eighth = 0; eighth < 8; eighth++) {
      const accent = (eighth % 2 === 0 ? 0.17 : 0.11) * drumScale;
      addHat(
        Math.round((barBeat + eighth * 0.5) * beatSec * sampleRate),
        accent,
        bar === 3 && eighth === 7
      );
    }
  }

  // Smooth 10 ms fade-in and 80 ms fade-out
  const fadeIn = Math.round(0.01 * sampleRate);
  const fadeOut = Math.round(0.08 * sampleRate);
  for (let i = 0; i < fadeIn; i++) {
    const g = i / fadeIn;
    left[i] *= g;
    right[i] *= g;
  }
  for (let i = 0; i < fadeOut; i++) {
    const g = i / fadeOut;
    const idx = numFrames - 1 - i;
    left[idx] *= g;
    right[idx] *= g;
  }

  const rawMix = [left, right];

  // Master A: Dynamic Master (-11.5 LUFS, True Peak -1.3 dBTP, PLR ~ 10.2 dB)
  const dynamicChannels = calibrateMaster(rawMix, sampleRate, -11.5, -1.3, 2.2, 0.065);

  // Master B: Crushed Master (-6.2 LUFS, True Peak -0.1 dBTP, PLR ~ 6.1 dB)
  const crushedChannels = calibrateMaster(rawMix, sampleRate, -6.2, -0.1, 16.0, 0.024);

  return {
    sampleRate,
    tracks: [
      {
        id: "A",
        label: "Dynamic Master (-11.5 LUFS)",
        filename: "demo-dynamic-master-11.5lufs.wav",
        sampleRate,
        numChannels: 2,
        bitDepth: 24,
        formatName: "24-bit PCM (Demo)",
        durationSec: dynamicChannels[0].length / sampleRate,
        channels: dynamicChannels,
      },
      {
        id: "B",
        label: "Crushed Master (-6.2 LUFS)",
        filename: "demo-crushed-master-6.2lufs.wav",
        sampleRate,
        numChannels: 2,
        bitDepth: 24,
        formatName: "24-bit PCM (Demo)",
        durationSec: crushedChannels[0].length / sampleRate,
        channels: crushedChannels,
      },
    ],
  };
}
