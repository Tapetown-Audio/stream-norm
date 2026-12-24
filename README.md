# stream-norm (Streaming Normalization & Headroom Lab)

Streaming services measure how loud your master is and turn it up or down to a set level, which on Spotify is -14 LUFS by default. A master at -8 LUFS is played 6 dB quieter there. Use it at [loudness.tapetownstudio.com](https://loudness.tapetownstudio.com/).

Browser-local, zero-upload ITU-R BS.1770 and EBU R128 streaming loudness normalization simulator and dynamic headroom matrix, plus the zero-dependency ESM package `@tapetown-audio/stream-norm`.

Live tool: [loudness.tapetownstudio.com](https://loudness.tapetownstudio.com/)

Built by [Tapetown Studio](https://www.tapetownstudio.com/) (mix studio in central Aarhus, recording studio on Djursland, and [The Reserve](https://thereserve.dk/) at Friland on Djursland inside Mols Bjerge National Park, about 30 minutes from Aarhus, under 10 minutes from Aarhus Airport, opening in 2027).

## What It Measures & Simulates

- **ITU-R BS.1770 Integrated LUFS**: Exact two-stage K-weighting biquad coefficients for arbitrary sample rates (44.1 / 48 / 88.2 / 96 kHz), 400 ms overlapping blocks (75% overlap, 100 ms hop), `-70 LUFS` absolute gate, and `-10 LU` relative gate.
- **Short-Term Max LUFS & EBU R128 Loudness Range (LRA)**: 3.0 s sliding window maximum plus EBU Tech 3342 LRA (95th minus 10th percentile of `-70 LUFS` absolute / `-20 LU` relative gated 3 s short-term blocks).
- **4x Oversampled True Peak (dBTP), Sample Peak (dBFS), Crest Factor, and PLR**: 4-phase, 12-tap-per-phase windowed-sinc FIR oversampling to catch inter-sample peaks, paired with Peak-to-Loudness Ratio (`PLR = True Peak - Integrated LUFS`).
- **8 Real Streaming & Reference Platforms**:
  1. **Bandcamp / CD / Vinyl Ref** (`0.0 dB`, unnormalized)
  2. **Spotify (Normal, default)** (`-14.0 LUFS`, attenuates loud masters freely; boosts quiet masters only up to `-1.0 dBTP` without engaging a limiter)
  3. **Spotify (Loud)** (`-11.0 LUFS`, turns loud masters down; boosts quieter tracks toward `-11.0 LUFS` and flags **Spotify Limiter Engaged** when boosted sample peaks pass `-1 dB`, [as Spotify describes it](https://support.spotify.com/us/artists/article/loudness-normalization/))
  4. **Apple Music (Sound Check)** (approx. `-16.0 LUFS`, reported by third parties, Apple publishes no LUFS figure; flags raw True Peak above `-1.0 dBTP`, since Apple recommends at least 1 dB of headroom)
  5. **YouTube** (`-14.0 LUFS`, turn-down only: `Math.min(0, -14 - lufs)`)
  6. **Tidal** (`-14.0 LUFS`, turn-down only)
  7. **Amazon Music** (`-14.0 LUFS`, turns loud music down; the source does not say whether quieter music is turned up, so it is shown unchanged)
  8. **Deezer** (`-15.0 LUFS`, turns down loud masters and caps upward gain to `-1.0 dBTP`)
- **Codec Ceiling Risk**: Flags raw True Peak above `-1.0 dBTP` (`clip-risk`) because lossy AAC, Ogg Vorbis, and Opus encoding runs before playback normalization metadata is applied and can add 0.5 to 1.5 dB of inter-sample overshoot.
- **Built-in Dynamic vs. Crushed Demo**: Deterministic stereo rhythm groove calibrated to Master A (`-11.5 LUFS, PLR 10.2 dB, -1.3 dBTP`) vs. Master B (`-6.2 LUFS, PLR 6.1 dB, -0.1 dBTP`).

## Core Library Usage (`@tapetown-audio/stream-norm`)

```js
import {
  parseWav,
  analyzeLoudness,
  evaluateStreamingMatrix,
  formatNormalizationReport,
} from "@tapetown-audio/stream-norm";
import { readFileSync } from "node:fs";

const wav = parseWav(readFileSync("./master.wav"));
const metrics = analyzeLoudness(wav.channels, wav.sampleRate);
const matrix = evaluateStreamingMatrix(metrics);

console.log({
  lufs: metrics.integratedLufs.toFixed(1),
  lra: metrics.loudnessRangeLu.toFixed(1),
  truePeak: metrics.truePeakEstimateDbtp.toFixed(1),
  plr: metrics.plrDb.toFixed(1),
  spotifyNormalGainDb: matrix.byId["spotify-normal"].gainChangeDb.toFixed(1),
  youtubeGainDb: matrix.byId["youtube"].gainChangeDb.toFixed(1),
  rawCodecRisk: matrix.rawCodecRisk,
});
```

## Development & Tests

```bash
# Run core DSP and normalization unit tests (Node.js 18+)
npm test

# Sync packages/core/src -> site/public/core
npm run build

# Run local static dev server
npm run dev
```

## Repository Layout

- `packages/core/src/loudness.js`: ITU-R BS.1770 K-weighting, Integrated LUFS, Short-Term Max, EBU R128 LRA, 4x True Peak, RMS, Crest Factor, and PLR.
- `packages/core/src/platforms.js`: 8-platform normalization engine, codec ceiling risk detector, and plain-text report formatter.
- `packages/core/src/wav.js`: Zero-dependency WAV reader and writer (16/24/32-bit PCM, 32/64-bit float, `WAVE_FORMAT_EXTENSIBLE`, BWF, RF64).
- `packages/core/src/demo.js`: Deterministic Dynamic vs. Crushed Master demo synthesizer.
- `packages/core/src/index.d.ts`: Full TypeScript declarations.
- `packages/core/test/stream-norm.test.js`: Automated Node test suite.
- `site/`: Static Cloudflare Workers site (`loudness.tapetownstudio.com`).

## Mixing & Mastering at Tapetown Studio

Mastering at Tapetown Studio is handled in-house (Gustav Scheel), and with Emil Thomsen at ET Mastering. Mixing is handled by Rasmus Bredvig (producer and mixing engineer) and Gustav Scheel (mixing and mastering engineer). Learn more at [tapetownstudio.com/online-mastering](https://www.tapetownstudio.com/online-mastering) or [tapetownstudio.com/contact](https://www.tapetownstudio.com/contact).

## License

MIT License. Copyright (c) 2026 Tapetown Studio.
