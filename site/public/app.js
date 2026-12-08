import {
  analyzeLoudness,
  STREAMING_PLATFORMS,
  evaluateStreamingMatrix,
  formatSignedDb,
  formatNormalizationReport,
  parseWav,
  generateDynamicVsCrushedDemo,
} from "./core/index.js";

const SVG_NS = "http://www.w3.org/2000/svg";

const state = {
  tracks: { a: null, b: null },
  activeTrack: "a",
  activePlatformId: "spotify-normal",
  isPlaying: false,
  loopEnabled: true,
  loopStartFrac: 0,
  loopEndFrac: 1,
  playheadSec: 0,
  playbackDurationSec: 0,
  audioCtx: null,
  startedAtCtxTime: 0,
  startOffsetSec: 0,
  nodes: null,
  rafId: null,
  isScrubbing: false,
};

const els = {};

function $(id) {
  return document.getElementById(id);
}

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "0:00.0";
  const mins = Math.floor(sec / 60);
  const rem = sec - mins * 60;
  const whole = Math.floor(rem);
  const tenths = Math.floor((rem - whole) * 10);
  return `${mins}:${String(whole).padStart(2, "0")}.${tenths}`;
}

function fmtNum(val, unit, decimals = 1) {
  if (!Number.isFinite(val)) return "--";
  return `${val.toFixed(decimals)} ${unit}`;
}

function showError(msg) {
  els.errorText.textContent = msg;
  els.errorBox.hidden = false;
}

function clearError() {
  els.errorBox.hidden = true;
  els.errorText.textContent = "";
}

function ensureAudioContext() {
  if (!state.audioCtx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      throw new Error("Web Audio API is not available in this browser.");
    }
    state.audioCtx = new AudioCtx();
  }
  return state.audioCtx;
}

function isWavFile(filename, buffer) {
  if (buffer.byteLength >= 12) {
    const view = new DataView(buffer);
    const id = String.fromCharCode(
      view.getUint8(0),
      view.getUint8(1),
      view.getUint8(2),
      view.getUint8(3)
    );
    const wave = String.fromCharCode(
      view.getUint8(8),
      view.getUint8(9),
      view.getUint8(10),
      view.getUint8(11)
    );
    if ((id === "RIFF" || id === "RF64") && wave === "WAVE") return true;
  }
  return /\.(wav|bwf)$/i.test(filename || "");
}

function computeWaveformBins(channels, numBins = 210) {
  const numFrames = channels[0].length;
  const bins = new Float32Array(numBins);
  if (numFrames === 0) return bins;
  const step = numFrames / numBins;
  for (let b = 0; b < numBins; b++) {
    const start = Math.floor(b * step);
    const end = Math.min(numFrames, Math.max(start + 1, Math.floor((b + 1) * step)));
    let maxAbs = 0;
    const stride = Math.max(1, Math.floor((end - start) / 128));
    for (let c = 0; c < channels.length; c++) {
      const ch = channels[c];
      for (let i = start; i < end; i += stride) {
        const v = Math.abs(ch[i]);
        if (v > maxAbs) maxAbs = v;
      }
    }
    bins[b] = maxAbs;
  }
  return bins;
}

function channelsToAudioBuffer(ctx, channels, sampleRate) {
  const numChannels = channels.length;
  const numFrames = channels[0].length;
  const audioBuffer = ctx.createBuffer(numChannels, numFrames, sampleRate);
  for (let c = 0; c < numChannels; c++) {
    audioBuffer.copyToChannel(channels[c], c);
  }
  return audioBuffer;
}

function buildTrackRecord(name, sampleRate, channels, formatName) {
  const metrics = analyzeLoudness(channels, sampleRate);
  const matrix = evaluateStreamingMatrix(metrics);
  const bins = computeWaveformBins(channels, 210);
  return {
    name,
    sampleRate,
    numChannels: channels.length,
    formatName,
    durationSec: metrics.durationSec,
    channels,
    audioBuffer: null,
    metrics,
    matrix,
    bins,
  };
}

async function decodeLocalFile(file) {
  const arrayBuffer = await file.arrayBuffer();

  if (isWavFile(file.name, arrayBuffer)) {
    try {
      const wav = parseWav(arrayBuffer);
      return buildTrackRecord(file.name, wav.sampleRate, wav.channels, wav.formatName);
    } catch {
      // Fall through to browser Web Audio decode for compressed WAV variants
    }
  }

  const ctx = ensureAudioContext();
  // Copy buffer because decodeAudioData detaches the passed ArrayBuffer in some browsers
  const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
  const channels = [];
  for (let c = 0; c < decoded.numberOfChannels; c++) {
    channels.push(new Float32Array(decoded.getChannelData(c)));
  }
  const extMatch = (file.name || "").match(/\.([a-z0-9]+)$/i);
  const fmtLabel = extMatch ? `${extMatch[1].toUpperCase()} (Web Audio)` : "Audio (Web Audio)";
  const record = buildTrackRecord(file.name, decoded.sampleRate, channels, fmtLabel);
  record.audioBuffer = decoded;
  return record;
}

function getOrCreateAudioBuffer(track) {
  if (track.audioBuffer) return track.audioBuffer;
  const ctx = ensureAudioContext();
  track.audioBuffer = channelsToAudioBuffer(ctx, track.channels, track.sampleRate);
  return track.audioBuffer;
}

function updatePlaybackDuration() {
  const a = state.tracks.a;
  const b = state.tracks.b;
  if (a && b) {
    state.playbackDurationSec = Math.max(a.durationSec, b.durationSec);
  } else if (a) {
    state.playbackDurationSec = a.durationSec;
  } else if (b) {
    state.playbackDurationSec = b.durationSec;
  } else {
    state.playbackDurationSec = 0;
  }
}

function getActiveTrackRecord() {
  return state.tracks[state.activeTrack] || state.tracks.a || state.tracks.b;
}

function getGainForTrack(trackKey) {
  const track = state.tracks[trackKey];
  if (!track) return 0;
  if (trackKey !== state.activeTrack) return 0;
  const sim = track.matrix.byId[state.activePlatformId];
  return sim ? sim.gainLinear : 1;
}

function isLimiterActiveNow() {
  const tr = getActiveTrackRecord();
  if (!tr) return false;
  const sim = tr.matrix.byId[state.activePlatformId];
  return Boolean(sim && sim.limiterTriggered);
}

function applyLiveRoutingGains(immediate = false) {
  if (!state.nodes || !state.audioCtx) return;
  const now = state.audioCtx.currentTime;
  const tau = immediate ? 0.001 : 0.015;

  const gainA = getGainForTrack("a");
  const gainB = getGainForTrack("b");
  const useLim = isLimiterActiveNow();

  if (state.nodes.gainA) {
    state.nodes.gainA.gain.cancelScheduledValues(now);
    state.nodes.gainA.gain.setTargetAtTime(gainA, now, tau);
  }
  if (state.nodes.gainB) {
    state.nodes.gainB.gain.cancelScheduledValues(now);
    state.nodes.gainB.gain.setTargetAtTime(gainB, now, tau);
  }
  // Crossfade between direct bus and Spotify Loud -2 dBTP limiter bus
  state.nodes.dryBusGain.gain.cancelScheduledValues(now);
  state.nodes.dryBusGain.gain.setTargetAtTime(useLim ? 0 : 1, now, tau);
  state.nodes.limBusGain.gain.cancelScheduledValues(now);
  state.nodes.limBusGain.gain.setTargetAtTime(useLim ? 1 : 0, now, tau);
}

function stopPlayback(resetHead = false) {
  if (state.rafId !== null) {
    cancelAnimationFrame(state.rafId);
    state.rafId = null;
  }
  if (state.isPlaying && state.audioCtx) {
    state.playheadSec = getCurrentPlayheadSec();
  }
  if (state.nodes) {
    for (const src of [state.nodes.srcA, state.nodes.srcB]) {
      if (src) {
        try {
          src.onended = null;
          src.stop();
        } catch {
          // ignore already stopped
        }
        try {
          src.disconnect();
        } catch {
          // ignore
        }
      }
    }
    for (const node of [
      state.nodes.gainA,
      state.nodes.gainB,
      state.nodes.sumBus,
      state.nodes.dryBusGain,
      state.nodes.limiter,
      state.nodes.limBusGain,
    ]) {
      if (node) {
        try {
          node.disconnect();
        } catch {
          // ignore
        }
      }
    }
    state.nodes = null;
  }
  state.isPlaying = false;
  if (resetHead) {
    state.playheadSec = state.loopStartFrac * state.playbackDurationSec;
  }
  updateTransportUi();
  renderWaveformPlayhead();
}

function getLoopBoundsSec() {
  const dur = state.playbackDurationSec;
  const start = Math.max(0, Math.min(dur, state.loopStartFrac * dur));
  const end = Math.max(start + 0.05, Math.min(dur, state.loopEndFrac * dur));
  return { start, end };
}

function getCurrentPlayheadSec() {
  if (!state.isPlaying || !state.audioCtx) return state.playheadSec;
  const dur = state.playbackDurationSec;
  if (dur <= 0) return 0;
  const elapsed = Math.max(0, state.audioCtx.currentTime - state.startedAtCtxTime);
  const { start, end } = getLoopBoundsSec();
  if (state.loopEnabled && end > start) {
    const loopLen = end - start;
    const posInLoop = ((state.startOffsetSec - start) + elapsed) % loopLen;
    return start + (posInLoop < 0 ? posInLoop + loopLen : posInLoop);
  }
  return Math.min(dur, state.startOffsetSec + elapsed);
}

async function startPlayback(fromSec = null) {
  const trA = state.tracks.a;
  const trB = state.tracks.b;
  if (!trA && !trB) return;

  stopPlayback(false);

  const ctx = ensureAudioContext();
  if (ctx.state === "suspended") {
    await ctx.resume();
  }

  const dur = state.playbackDurationSec;
  const { start: loopStart, end: loopEnd } = getLoopBoundsSec();
  let offset = fromSec !== null ? fromSec : state.playheadSec;
  if (state.loopEnabled) {
    if (offset < loopStart || offset >= loopEnd - 0.02) {
      offset = loopStart;
    }
  } else if (offset >= dur - 0.02) {
    offset = 0;
  }

  const sumBus = ctx.createGain();
  const dryBusGain = ctx.createGain();
  const limBusGain = ctx.createGain();

  // Models Spotify Loud's -2.0 dBTP limiter (5 ms attack, 100 ms release) when engaged
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -2.0;
  limiter.knee.value = 0.5;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.005;
  limiter.release.value = 0.1;

  sumBus.connect(dryBusGain);
  dryBusGain.connect(ctx.destination);

  sumBus.connect(limiter);
  limiter.connect(limBusGain);
  limBusGain.connect(ctx.destination);

  const nodes = {
    srcA: null,
    srcB: null,
    gainA: null,
    gainB: null,
    sumBus,
    dryBusGain,
    limiter,
    limBusGain,
  };

  const attachTrack = (key, tr) => {
    const buf = getOrCreateAudioBuffer(tr);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    if (state.loopEnabled) {
      src.loop = true;
      src.loopStart = Math.min(loopStart, Math.max(0, buf.duration - 0.05));
      src.loopEnd = Math.min(loopEnd, buf.duration);
    }
    const g = ctx.createGain();
    g.gain.value = getGainForTrack(key);
    src.connect(g);
    g.connect(sumBus);
    return { src, g };
  };

  if (trA) {
    const built = attachTrack("a", trA);
    nodes.srcA = built.src;
    nodes.gainA = built.g;
  }
  if (trB) {
    const built = attachTrack("b", trB);
    nodes.srcB = built.src;
    nodes.gainB = built.g;
  }

  const useLim = isLimiterActiveNow();
  dryBusGain.gain.value = useLim ? 0 : 1;
  limBusGain.gain.value = useLim ? 1 : 0;

  const when = ctx.currentTime + 0.01;
  state.nodes = nodes;
  state.startedAtCtxTime = when;
  state.startOffsetSec = offset;
  state.playheadSec = offset;
  state.isPlaying = true;

  const startSource = (src, tr) => {
    if (!src || !tr) return;
    const safeOffset = Math.min(offset, Math.max(0, tr.durationSec - 0.01));
    if (state.loopEnabled) {
      src.start(when, safeOffset);
    } else {
      src.start(when, safeOffset);
    }
  };

  startSource(nodes.srcA, trA);
  startSource(nodes.srcB, trB);

  const primarySrc = state.activeTrack === "b" && nodes.srcB ? nodes.srcB : nodes.srcA || nodes.srcB;
  if (primarySrc && !state.loopEnabled) {
    primarySrc.onended = () => {
      if (state.isPlaying && !state.loopEnabled) {
        stopPlayback(true);
      }
    };
  }

  updateTransportUi();
  tickPlayhead();
}

function tickPlayhead() {
  if (!state.isPlaying) return;
  const pos = getCurrentPlayheadSec();
  state.playheadSec = pos;
  els.timeReadout.textContent = `${fmtTime(pos)} / ${fmtTime(state.playbackDurationSec)}`;
  renderWaveformPlayhead();
  state.rafId = requestAnimationFrame(tickPlayhead);
}

function updateTransportUi() {
  els.playPauseBtn.textContent = state.isPlaying ? "Pause" : "Play";
  els.timeReadout.textContent = `${fmtTime(state.playheadSec)} / ${fmtTime(state.playbackDurationSec)}`;
}

function riskChipClass(risk, limiterTriggered = false) {
  if (risk === "clip-risk") return "tag-chip tag-clip";
  if (risk === "caution" || limiterTriggered) return "tag-chip tag-caution";
  return "tag-chip tag-safe";
}

function riskChipLabel(risk, limiterTriggered = false) {
  if (risk === "clip-risk" && limiterTriggered) return "CLIP RISK + LIMITER";
  if (risk === "clip-risk") return "CLIP RISK (> -1 dBTP)";
  if (limiterTriggered) return "SPOTIFY LIMITER";
  if (risk === "caution") return "CAUTION";
  return "SAFE";
}

function renderSlotBoxes() {
  for (const key of ["a", "b"]) {
    const tr = state.tracks[key];
    const box = key === "a" ? els.dropA : els.dropB;
    const stateEl = key === "a" ? els.stateA : els.stateB;
    const nameEl = key === "a" ? els.nameA : els.nameB;
    const metaEl = key === "a" ? els.metaA : els.metaB;
    const clearBtn = box.querySelector(".slot-clear-btn");

    if (tr) {
      box.classList.add("is-loaded");
      stateEl.textContent = `${tr.metrics.integratedLufs.toFixed(1)} lufs`;
      nameEl.textContent = tr.name;
      metaEl.textContent = `${tr.sampleRate} Hz | ${tr.numChannels} ch | ${tr.formatName} | ${fmtTime(tr.durationSec)}`;
      clearBtn.hidden = false;
    } else {
      box.classList.remove("is-loaded");
      stateEl.textContent = "empty";
      nameEl.textContent =
        key === "a"
          ? "Drop WAV / FLAC / MP3 / AAC / AIFF or click"
          : "Drop second version to A/B under normalization";
      metaEl.textContent =
        key === "a" ? "e.g. Dynamic Master or Current Mix" : "e.g. Louder Master or Rough Mix";
      clearBtn.hidden = true;
    }
  }

  const hasAny = Boolean(state.tracks.a || state.tracks.b);
  els.clearAllBtn.disabled = !hasAny;
  els.workbench.hidden = !hasAny;
}

function renderMetricStrip() {
  const a = state.tracks.a;
  const b = state.tracks.b;
  const primary = a || b;
  if (!primary) return;

  const mA = primary.metrics;
  els.mLufsA.textContent = fmtNum(mA.integratedLufs, "LUFS");
  els.mStA.textContent = fmtNum(mA.shortTermMaxLufs, "LUFS");
  els.mLraA.textContent = fmtNum(mA.loudnessRangeLu, "LU");
  els.mTpA.textContent = fmtNum(mA.truePeakEstimateDbtp, "dBTP");
  els.mSpA.textContent = fmtNum(mA.samplePeakDbfs, "dBFS");
  els.mPlrA.textContent = fmtNum(mA.plrDb, "dB");
  els.mCrestSub.textContent = `Crest A: ${fmtNum(mA.crestFactorDb, "dB")}`;

  if (a && b) {
    const mB = b.metrics;
    els.mLufsB.textContent = `B: ${fmtNum(mB.integratedLufs, "LUFS")}`;
    els.mStB.textContent = `B: ${fmtNum(mB.shortTermMaxLufs, "LUFS")}`;
    els.mLraB.textContent = `B: ${fmtNum(mB.loudnessRangeLu, "LU")}`;
    els.mTpB.textContent = `B: ${fmtNum(mB.truePeakEstimateDbtp, "dBTP")}`;
    els.mSpB.textContent = `B: ${fmtNum(mB.samplePeakDbfs, "dBFS")}`;
    els.mPlrB.textContent = `B: ${fmtNum(mB.plrDb, "dB")}`;
    els.mCrestSub.textContent = `Crest A: ${mA.crestFactorDb.toFixed(1)} | B: ${mB.crestFactorDb.toFixed(1)} dB`;
    for (const el of [els.mLufsB, els.mStB, els.mLraB, els.mTpB, els.mSpB, els.mPlrB]) {
      el.hidden = false;
    }
  } else {
    for (const el of [els.mLufsB, els.mStB, els.mLraB, els.mTpB, els.mSpB, els.mPlrB]) {
      el.hidden = true;
    }
  }

  const active = getActiveTrackRecord();
  const risk = active.matrix.rawCodecRisk;
  els.rawRiskBadge.className = riskChipClass(risk, false);
  els.rawRiskBadge.textContent =
    risk === "clip-risk"
      ? "RAW TRUE PEAK > -1.0 dBTP (CODEC CLIP RISK)"
      : risk === "caution"
      ? "HOT MASTER (-2.0 dBTP RECOMMENDED)"
      : "CODEC HEADROOM: SAFE (<= -1.0 dBTP)";
}

function renderTrackSwitchButtons() {
  const a = state.tracks.a;
  const b = state.tracks.b;

  els.switchABtn.hidden = !a;
  els.switchBBtn.hidden = !b;

  if (a) {
    els.switchALabel.textContent = `${a.name} (${a.metrics.integratedLufs.toFixed(1)} LUFS)`;
    els.switchABtn.setAttribute("aria-pressed", String(state.activeTrack === "a"));
  }
  if (b) {
    els.switchBLabel.textContent = `${b.name} (${b.metrics.integratedLufs.toFixed(1)} LUFS)`;
    els.switchBBtn.setAttribute("aria-pressed", String(state.activeTrack === "b"));
  }
}

function renderLiveStatusBox() {
  const tr = getActiveTrackRecord();
  if (!tr) return;
  const sim = tr.matrix.byId[state.activePlatformId] || tr.matrix.rows[0];
  const slotTag = state.activeTrack === "b" ? "Master B" : "Master A";

  els.liveStatusTitle.textContent = `${sim.name} | ${slotTag}: ${tr.name}`;
  const limText = sim.limiterTriggered
    ? ` | Spotify Limiter Engaged (-${sim.limiterReductionDb.toFixed(1)} dB at -2.0 dBTP)`
    : "";
  els.liveStatusDetail.textContent = `Active gain: ${formatSignedDb(sim.gainChangeDb)} | Playback loudness: ${fmtNum(sim.effectiveLufs, "LUFS")} | Playback peak: ${fmtNum(sim.effectiveTruePeakDbtp, "dBTP")}${limText}`;
  els.liveStatusChip.className = riskChipClass(sim.codecCeilingRisk, sim.limiterTriggered);
  els.liveStatusChip.textContent = riskChipLabel(sim.codecCeilingRisk, sim.limiterTriggered);
}

function renderPlatformButtons() {
  const tr = getActiveTrackRecord();
  if (!tr) return;

  els.platformGrid.innerHTML = "";
  for (const row of tr.matrix.rows) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "platform-pill";
    btn.dataset.platformId = row.platformId;
    btn.setAttribute("aria-pressed", String(row.platformId === state.activePlatformId));

    const targetTxt = row.targetLufs === null ? "Raw 0 dB" : `${row.targetLufs.toFixed(0)} LUFS`;
    const limFlag = row.limiterTriggered ? " [LIM]" : "";

    btn.innerHTML = `
      <span class="platform-pill-head">
        <span class="platform-pill-name">${row.shortName}</span>
        <kbd>${row.keyIndex}</kbd>
      </span>
      <span class="platform-pill-gain num">${formatSignedDb(row.gainChangeDb)}${limFlag}</span>
      <span class="platform-pill-sub">${targetTxt} &middot; ${fmtNum(row.effectiveLufs, "LUFS")}</span>
    `;
    btn.addEventListener("click", () => selectPlatform(row.platformId));
    els.platformGrid.appendChild(btn);
  }
}

function renderMatrixTable() {
  const a = state.tracks.a;
  const b = state.tracks.b;
  const primary = a || b;
  if (!primary) return;

  els.matrixTbody.innerHTML = "";
  for (let i = 0; i < primary.matrix.rows.length; i++) {
    const rA = primary.matrix.rows[i];
    const rB = a && b ? b.matrix.rows[i] : null;
    const tr = document.createElement("tr");
    tr.tabIndex = 0;
    tr.dataset.platformId = rA.platformId;
    if (rA.platformId === state.activePlatformId) {
      tr.classList.add("is-active");
    }

    const targetCell =
      rA.targetLufs === null
        ? `<div>Raw (0 dB)</div><div class="xs muted">${rA.modeLabel}</div>`
        : `<div class="num">${rA.targetLufs.toFixed(1)} LUFS</div><div class="xs muted">${rA.modeLabel}</div>`;

    const gainCell = rB
      ? `<div class="dual-line"><span class="num">A: ${formatSignedDb(rA.gainChangeDb)}</span><span class="dual-b num">B: ${formatSignedDb(rB.gainChangeDb)}</span></div>`
      : `<span class="num">${formatSignedDb(rA.gainChangeDb)}</span>`;

    const lufsCell = rB
      ? `<div class="dual-line"><span class="num">A: ${fmtNum(rA.effectiveLufs, "LUFS")}</span><span class="dual-b num">B: ${fmtNum(rB.effectiveLufs, "LUFS")}</span></div>`
      : `<span class="num">${fmtNum(rA.effectiveLufs, "LUFS")}</span>`;

    const peakCell = rB
      ? `<div class="dual-line"><span class="num">A: ${fmtNum(rA.effectiveTruePeakDbtp, "dBTP")}</span><span class="dual-b num">B: ${fmtNum(rB.effectiveTruePeakDbtp, "dBTP")}</span></div>`
      : `<span class="num">${fmtNum(rA.effectiveTruePeakDbtp, "dBTP")}</span>`;

    const statusCell = rB
      ? `<div class="dual-line"><span><span class="${riskChipClass(rA.codecCeilingRisk, rA.limiterTriggered)}">A: ${riskChipLabel(rA.codecCeilingRisk, rA.limiterTriggered)}</span></span><span><span class="${riskChipClass(rB.codecCeilingRisk, rB.limiterTriggered)}">B: ${riskChipLabel(rB.codecCeilingRisk, rB.limiterTriggered)}</span></span></div>`
      : `<span class="${riskChipClass(rA.codecCeilingRisk, rA.limiterTriggered)}">${riskChipLabel(rA.codecCeilingRisk, rA.limiterTriggered)}</span>`;

    const activeRow = state.activeTrack === "b" && rB ? rB : rA;

    tr.innerHTML = `
      <td><kbd>${rA.keyIndex}</kbd></td>
      <td><strong>${rA.name}</strong></td>
      <td>${targetCell}</td>
      <td>${gainCell}</td>
      <td>${lufsCell}</td>
      <td>${peakCell}</td>
      <td>${statusCell}</td>
      <td class="xs">${activeRow.plainSummary}</td>
    `;

    tr.addEventListener("click", () => selectPlatform(rA.platformId));
    tr.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        selectPlatform(rA.platformId);
      }
    });
    els.matrixTbody.appendChild(tr);
  }
}

function createSvgEl(tag, attrs = {}, text = null) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  if (text !== null) el.textContent = text;
  return el;
}

function renderWaveformSvg() {
  const svg = els.waveSvg;
  svg.innerHTML = "";
  const tr = getActiveTrackRecord();
  if (!tr) return;

  const W = 840;
  const H = 92;
  const midY = H / 2;

  // Loop shading
  const xStart = state.loopStartFrac * W;
  const xEnd = state.loopEndFrac * W;
  if (state.loopEnabled && (state.loopStartFrac > 0 || state.loopEndFrac < 1)) {
    svg.appendChild(
      createSvgEl("rect", {
        x: xStart,
        y: 0,
        width: Math.max(2, xEnd - xStart),
        height: H,
        fill: "#f2f2f2",
      })
    );
    svg.appendChild(
      createSvgEl("line", {
        x1: xStart,
        y1: 0,
        x2: xStart,
        y2: H,
        stroke: "#000000",
        "stroke-width": 1,
        "stroke-dasharray": "3 2",
      })
    );
    svg.appendChild(
      createSvgEl("line", {
        x1: xEnd,
        y1: 0,
        x2: xEnd,
        y2: H,
        stroke: "#000000",
        "stroke-width": 1,
        "stroke-dasharray": "3 2",
      })
    );
  }

  // Center line
  svg.appendChild(
    createSvgEl("line", {
      x1: 0,
      y1: midY,
      x2: W,
      y2: midY,
      stroke: "#d4d4d4",
      "stroke-width": 1,
    })
  );

  // Scale waveform visually by active platform gain (clamped for clarity)
  const sim = tr.matrix.byId[state.activePlatformId];
  const visualGain = Math.min(1.2, Math.max(0.15, sim ? sim.gainLinear : 1));
  const bins = tr.bins;
  const barW = W / bins.length;
  for (let i = 0; i < bins.length; i++) {
    const rawH = Math.min(1, bins[i]) * (H * 0.44);
    const scaledH = Math.min(1, bins[i] * visualGain) * (H * 0.44);
    const x = i * barW;

    // Ghost raw envelope in light gray when platform attenuates
    if (visualGain < 0.98) {
      svg.appendChild(
        createSvgEl("rect", {
          x: x.toFixed(1),
          y: (midY - rawH).toFixed(1),
          width: Math.max(1, barW - 1).toFixed(1),
          height: Math.max(1, rawH * 2).toFixed(1),
          fill: "#e5e5e5",
        })
      );
    }

    // Active normalized playback envelope in crisp black
    svg.appendChild(
      createSvgEl("rect", {
        x: x.toFixed(1),
        y: (midY - scaledH).toFixed(1),
        width: Math.max(1, barW - 1).toFixed(1),
        height: Math.max(1, scaledH * 2).toFixed(1),
        fill: "#000000",
      })
    );
  }

  // Playhead line
  const playheadLine = createSvgEl("line", {
    id: "wave-playhead",
    x1: 0,
    y1: 0,
    x2: 0,
    y2: H,
    stroke: "#000000",
    "stroke-width": 2,
  });
  svg.appendChild(playheadLine);
  renderWaveformPlayhead();
}

function renderWaveformPlayhead() {
  const line = $("wave-playhead");
  if (!line || state.playbackDurationSec <= 0) return;
  const frac = Math.max(0, Math.min(1, state.playheadSec / state.playbackDurationSec));
  const x = (frac * 840).toFixed(1);
  line.setAttribute("x1", x);
  line.setAttribute("x2", x);
  els.waveSvg.setAttribute("aria-valuenow", String(Math.round(frac * 100)));
}

function renderHeadroomChart() {
  const svg = els.headroomSvg;
  svg.innerHTML = "";
  const a = state.tracks.a;
  const b = state.tracks.b;
  const primary = a || b;
  if (!primary) return;

  const hasB = Boolean(a && b);
  els.legendBItem.hidden = !hasB;

  const W = 860;
  const rowCount = primary.matrix.rows.length;
  const topPad = 40;
  const rowH = 33;
  const bottomPad = 24;
  const H = topPad + rowCount * rowH + bottomPad;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);

  // Monochrome hatch pattern for Master B bars
  const defs = createSvgEl("defs");
  const pat = createSvgEl("pattern", {
    id: "hatch-b",
    width: 6,
    height: 6,
    patternUnits: "userSpaceOnUse",
    patternTransform: "rotate(45)",
  });
  pat.appendChild(createSvgEl("rect", { width: 6, height: 6, fill: "#ffffff" }));
  pat.appendChild(
    createSvgEl("line", {
      x1: 0,
      y1: 0,
      x2: 0,
      y2: 6,
      stroke: "#000000",
      "stroke-width": 2,
    })
  );
  defs.appendChild(pat);
  svg.appendChild(defs);

  // Panel X coordinates
  const labelW = 148;
  const gainLeft = labelW + 10;
  const gainRight = 500;
  const peakLeft = 548;
  const peakRight = 838;

  // Gain scale: dynamic bounds covering [-14, +6] or wider if needed
  let minGain = -12;
  let maxGain = 4;
  for (let i = 0; i < rowCount; i++) {
    const gA = primary.matrix.rows[i].gainChangeDb;
    if (gA < minGain) minGain = Math.floor(gA - 1);
    if (gA > maxGain) maxGain = Math.ceil(gA + 1);
    if (hasB) {
      const gB = b.matrix.rows[i].gainChangeDb;
      if (gB < minGain) minGain = Math.floor(gB - 1);
      if (gB > maxGain) maxGain = Math.ceil(gB + 1);
    }
  }
  const mapGainX = (db) =>
    gainLeft + ((db - minGain) / (maxGain - minGain)) * (gainRight - gainLeft);
  const zeroGainX = mapGainX(0);

  // Peak scale: [-14 dBTP .. +1 dBTP]
  const minPeak = -14;
  const maxPeak = 1;
  const mapPeakX = (dbtp) => {
    const clamped = Math.max(minPeak, Math.min(maxPeak, dbtp));
    return peakLeft + ((clamped - minPeak) / (maxPeak - minPeak)) * (peakRight - peakLeft);
  };
  const safePeakX = mapPeakX(-1.0);
  const loudLimPeakX = mapPeakX(-2.0);
  const zeroPeakX = mapPeakX(0.0);

  // Panel headers
  svg.appendChild(
    createSvgEl(
      "text",
      {
        x: gainLeft,
        y: 18,
        "font-family": "IBM Plex Mono, monospace",
        "font-size": 11,
        "font-weight": 600,
        fill: "#000000",
      },
      "GAIN CHANGE (dB)"
    )
  );
  svg.appendChild(
    createSvgEl(
      "text",
      {
        x: peakLeft,
        y: 18,
        "font-family": "IBM Plex Mono, monospace",
        "font-size": 11,
        "font-weight": 600,
        fill: "#000000",
      },
      "PLAYBACK TRUE PEAK (dBTP)"
    )
  );

  // Vertical gridlines for Gain panel
  for (const tick of [minGain, -8, -4, 0, maxGain]) {
    if (tick < minGain || tick > maxGain) continue;
    const x = mapGainX(tick);
    svg.appendChild(
      createSvgEl("line", {
        x1: x,
        y1: topPad - 6,
        x2: x,
        y2: H - bottomPad,
        stroke: tick === 0 ? "#000000" : "#e5e5e5",
        "stroke-width": tick === 0 ? 1.25 : 1,
      })
    );
    svg.appendChild(
      createSvgEl(
        "text",
        {
          x,
          y: topPad - 10,
          "text-anchor": "middle",
          "font-family": "IBM Plex Mono, monospace",
          "font-size": 10,
          fill: "#525252",
        },
        tick > 0 ? `+${tick}` : String(tick)
      )
    );
  }

  // Vertical reference lines for Peak panel
  for (const tick of [-12, -6, -2, -1, 0]) {
    const x = mapPeakX(tick);
    const isSafeLine = tick === -1;
    const isZero = tick === 0;
    svg.appendChild(
      createSvgEl("line", {
        x1: x,
        y1: topPad - 6,
        x2: x,
        y2: H - bottomPad,
        stroke: isSafeLine || isZero ? "#000000" : "#e5e5e5",
        "stroke-width": isSafeLine ? 1.5 : 1,
        "stroke-dasharray": isSafeLine ? "4 3" : tick === -2 ? "2 3" : "none",
      })
    );
    svg.appendChild(
      createSvgEl(
        "text",
        {
          x,
          y: topPad - 10,
          "text-anchor": "middle",
          "font-family": "IBM Plex Mono, monospace",
          "font-size": 10,
          "font-weight": isSafeLine ? 600 : 400,
          fill: isSafeLine ? "#000000" : "#525252",
        },
        `${tick}`
      )
    );
  }

  // Rows
  for (let i = 0; i < rowCount; i++) {
    const rA = primary.matrix.rows[i];
    const rB = hasB ? b.matrix.rows[i] : null;
    const yTop = topPad + i * rowH;
    const isActive = rA.platformId === state.activePlatformId;

    if (isActive) {
      svg.appendChild(
        createSvgEl("rect", {
          x: 0,
          y: yTop,
          width: W,
          height: rowH,
          fill: "#f2f2f2",
        })
      );
    }

    // Horizontal dashed separator
    svg.appendChild(
      createSvgEl("line", {
        x1: 0,
        y1: yTop + rowH,
        x2: W,
        y2: yTop + rowH,
        stroke: "#e5e5e5",
        "stroke-width": 1,
        "stroke-dasharray": "3 3",
      })
    );

    // Platform label
    svg.appendChild(
      createSvgEl(
        "text",
        {
          x: 10,
          y: yTop + rowH * 0.62,
          "font-family": "Hanken Grotesk, sans-serif",
          "font-size": 12.5,
          "font-weight": isActive ? 600 : 500,
          fill: "#000000",
        },
        `${rA.keyIndex}. ${rA.shortName}`
      )
    );

    const drawGainBar = (val, y, h, isTrackB) => {
      const xVal = mapGainX(val);
      const x = Math.min(zeroGainX, xVal);
      const w = Math.max(1.5, Math.abs(xVal - zeroGainX));
      svg.appendChild(
        createSvgEl("rect", {
          x: x.toFixed(1),
          y: y.toFixed(1),
          width: w.toFixed(1),
          height: h.toFixed(1),
          fill: isTrackB ? "url(#hatch-b)" : "#000000",
          stroke: "#000000",
          "stroke-width": 1,
        })
      );
      const textX = val < 0 ? x - 4 : x + w + 4;
      const anchor = val < 0 ? "end" : "start";
      svg.appendChild(
        createSvgEl(
          "text",
          {
            x: textX.toFixed(1),
            y: (y + h - 1).toFixed(1),
            "text-anchor": anchor,
            "font-family": "IBM Plex Mono, monospace",
            "font-size": 9.5,
            fill: "#141414",
          },
          formatSignedDb(val).replace(" dB", "")
        )
      );
    };

    const drawPeakBar = (row, y, h, isTrackB) => {
      const peakVal = row.effectiveTruePeakDbtp;
      if (!Number.isFinite(peakVal)) return;
      const xVal = mapPeakX(peakVal);
      const w = Math.max(2, xVal - peakLeft);
      svg.appendChild(
        createSvgEl("rect", {
          x: peakLeft,
          y: y.toFixed(1),
          width: w.toFixed(1),
          height: h.toFixed(1),
          fill: isTrackB ? "url(#hatch-b)" : "#000000",
          stroke: "#000000",
          "stroke-width": 1,
        })
      );
      // Flag clip-risk or limiter right on the bar end
      const label = `${peakVal.toFixed(1)}${row.limiterTriggered ? " LIM" : ""}`;
      svg.appendChild(
        createSvgEl(
          "text",
          {
            x: Math.min(W - 6, xVal + 4).toFixed(1),
            y: (y + h - 1).toFixed(1),
            "text-anchor": xVal > peakRight - 44 ? "end" : "start",
            "font-family": "IBM Plex Mono, monospace",
            "font-size": 9.5,
            "font-weight": peakVal > -1.0 || row.limiterTriggered ? 600 : 400,
            fill: xVal > peakRight - 44 ? "#ffffff" : "#141414",
          },
          label
        )
      );
    };

    if (hasB) {
      drawGainBar(rA.gainChangeDb, yTop + 5, 10, false);
      drawGainBar(rB.gainChangeDb, yTop + 18, 10, true);
      drawPeakBar(rA, yTop + 5, 10, false);
      drawPeakBar(rB, yTop + 18, 10, true);
    } else {
      drawGainBar(rA.gainChangeDb, yTop + 9, 14, false);
      drawPeakBar(rA, yTop + 9, 14, false);
    }
  }

  // Bottom legend callout on safe ceiling
  svg.appendChild(
    createSvgEl(
      "text",
      {
        x: safePeakX,
        y: H - 6,
        "text-anchor": "middle",
        "font-family": "IBM Plex Mono, monospace",
        "font-size": 10,
        "font-weight": 600,
        fill: "#000000",
      },
      "-1.0 dBTP"
    )
  );
  svg.appendChild(
    createSvgEl(
      "text",
      {
        x: loudLimPeakX - 10,
        y: H - 6,
        "text-anchor": "end",
        "font-family": "IBM Plex Mono, monospace",
        "font-size": 9.5,
        fill: "#525252",
      },
      "-2.0 lim"
    )
  );
  svg.appendChild(
    createSvgEl(
      "text",
      {
        x: zeroPeakX,
        y: H - 6,
        "text-anchor": "start",
        "font-family": "IBM Plex Mono, monospace",
        "font-size": 9.5,
        fill: "#525252",
      },
      " 0"
    )
  );
}

function updateLoopLabels() {
  const dur = state.playbackDurationSec;
  els.loopStartLabel.textContent = fmtTime(state.loopStartFrac * dur);
  els.loopEndLabel.textContent = fmtTime(state.loopEndFrac * dur);
  els.loopStartSlider.value = String(Math.round(state.loopStartFrac * 1000));
  els.loopEndSlider.value = String(Math.round(state.loopEndFrac * 1000));
  els.loopToggleBtn.setAttribute("aria-pressed", String(state.loopEnabled));
  els.loopToggleBtn.textContent = state.loopEnabled ? "Loop: ON" : "Loop: OFF";
}

function renderAll() {
  renderSlotBoxes();
  if (!state.tracks.a && !state.tracks.b) return;
  renderMetricStrip();
  renderTrackSwitchButtons();
  renderLiveStatusBox();
  renderPlatformButtons();
  renderMatrixTable();
  updateLoopLabels();
  renderWaveformSvg();
  renderHeadroomChart();
  updateTransportUi();
}

function selectPlatform(platformId) {
  if (!STREAMING_PLATFORMS.some((p) => p.id === platformId)) return;
  state.activePlatformId = platformId;
  applyLiveRoutingGains(false);
  renderLiveStatusBox();
  renderPlatformButtons();
  renderMatrixTable();
  renderWaveformSvg();
  renderHeadroomChart();
}

function selectTrack(trackKey) {
  if (!state.tracks[trackKey]) return;
  state.activeTrack = trackKey;
  applyLiveRoutingGains(false);
  renderMetricStrip();
  renderTrackSwitchButtons();
  renderLiveStatusBox();
  renderPlatformButtons();
  renderMatrixTable();
  renderWaveformSvg();
}

async function loadFilesIntoSlots(files, preferredSlot) {
  clearError();
  const list = Array.from(files || []);
  if (list.length === 0) return;

  els.loadStatus.textContent = "Analyzing ITU-R BS.1770-4 loudness, LRA, and 4x True Peak...";

  try {
    if (list.length >= 2) {
      stopPlayback(true);
      const [recA, recB] = await Promise.all([decodeLocalFile(list[0]), decodeLocalFile(list[1])]);
      state.tracks.a = recA;
      state.tracks.b = recB;
      state.activeTrack = "a";
    } else {
      stopPlayback(false);
      const rec = await decodeLocalFile(list[0]);
      const slot = preferredSlot === "b" && state.tracks.a ? "b" : preferredSlot || "a";
      state.tracks[slot] = rec;
      state.activeTrack = slot;
    }

    updatePlaybackDuration();
    state.loopStartFrac = 0;
    state.loopEndFrac = 1;
    state.playheadSec = 0;

    els.loadStatus.textContent = state.tracks.b
      ? "Both masters analyzed locally. Press Space to play, 1-8 to switch platforms, A/B to compare."
      : "Master analyzed locally. Press Space to audition, 1-8 to switch platforms, or drop Master B to compare.";
    renderAll();
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
    els.loadStatus.textContent = "Drop a local WAV, FLAC, MP3, AAC, OGG, or AIFF file.";
  }
}

function loadDemo() {
  clearError();
  stopPlayback(true);
  els.loadStatus.textContent = "Synthesizing Dynamic (-11.5 LUFS) vs. Crushed (-6.2 LUFS) masters...";

  // Yield one frame so status text paints before DSP generation
  requestAnimationFrame(() => {
    try {
      const demo = generateDynamicVsCrushedDemo();
      const [dA, dB] = demo.tracks;
      state.tracks.a = buildTrackRecord(dA.filename, dA.sampleRate, dA.channels, dA.formatName);
      state.tracks.b = buildTrackRecord(dB.filename, dB.sampleRate, dB.channels, dB.formatName);
      state.activeTrack = "a";
      state.activePlatformId = "spotify-normal";
      updatePlaybackDuration();
      state.loopStartFrac = 0;
      state.loopEndFrac = 1;
      state.playheadSec = 0;
      els.loadStatus.textContent =
        "Demo loaded: Master A (-11.5 LUFS, PLR 10.2 dB) vs. Master B (-6.2 LUFS, PLR 6.1 dB). Press Space, then switch Raw (1) vs. Spotify Normal (2) and flip A/B.";
      renderAll();
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  });
}

function clearSlot(slot) {
  stopPlayback(true);
  state.tracks[slot] = null;
  if (slot === "a" && state.tracks.b) {
    state.tracks.a = state.tracks.b;
    state.tracks.b = null;
  }
  state.activeTrack = state.tracks.a ? "a" : "b";
  updatePlaybackDuration();
  state.playheadSec = 0;
  if (!state.tracks.a && !state.tracks.b) {
    els.loadStatus.textContent = "Drop 1 master (or 2 versions at once) to simulate all 8 platforms locally.";
  }
  renderAll();
}

function clearAll() {
  stopPlayback(true);
  state.tracks.a = null;
  state.tracks.b = null;
  state.activeTrack = "a";
  state.playbackDurationSec = 0;
  state.playheadSec = 0;
  clearError();
  els.loadStatus.textContent = "Drop 1 master (or 2 versions at once) to simulate all 8 platforms locally.";
  renderAll();
}

function bindDropSlot(box, input, slot) {
  box.addEventListener("click", (e) => {
    if (e.target.closest(".slot-clear-btn")) return;
    input.click();
  });
  box.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      input.click();
    }
  });
  input.addEventListener("change", () => {
    if (input.files && input.files.length > 0) {
      loadFilesIntoSlots(input.files, slot);
      input.value = "";
    }
  });
  box.addEventListener("dragover", (e) => {
    e.preventDefault();
    box.classList.add("is-dragover");
  });
  box.addEventListener("dragleave", () => {
    box.classList.remove("is-dragover");
  });
  box.addEventListener("drop", (e) => {
    e.preventDefault();
    box.classList.remove("is-dragover");
    if (e.dataTransfer && e.dataTransfer.files.length > 0) {
      loadFilesIntoSlots(e.dataTransfer.files, slot);
    }
  });
  const clearBtn = box.querySelector(".slot-clear-btn");
  clearBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    clearSlot(slot);
  });
}

function scrubToClientX(clientX) {
  const rect = els.waveSvg.getBoundingClientRect();
  if (rect.width <= 0 || state.playbackDurationSec <= 0) return;
  const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  const sec = frac * state.playbackDurationSec;
  state.playheadSec = sec;
  renderWaveformPlayhead();
  updateTransportUi();
  if (state.isPlaying) {
    startPlayback(sec);
  }
}

async function copyReport() {
  const a = state.tracks.a;
  const b = state.tracks.b;
  const primary = a || b;
  if (!primary) return;

  const text = formatNormalizationReport(primary, a && b ? b : null);
  const origLabel = els.copyReportBtn.textContent;
  try {
    await navigator.clipboard.writeText(text);
    els.copyReportBtn.textContent = "Copied report";
  } catch {
    // Fallback textarea copy
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    els.copyReportBtn.textContent = "Copied report";
  }
  setTimeout(() => {
    els.copyReportBtn.textContent = origLabel;
  }, 1800);
}

function init() {
  els.dropA = $("drop-a");
  els.dropB = $("drop-b");
  els.inputA = $("input-a");
  els.inputB = $("input-b");
  els.stateA = $("state-a");
  els.stateB = $("state-b");
  els.nameA = $("name-a");
  els.nameB = $("name-b");
  els.metaA = $("meta-a");
  els.metaB = $("meta-b");
  els.loadDemoBtn = $("load-demo-btn");
  els.clearAllBtn = $("clear-all-btn");
  els.loadStatus = $("load-status");
  els.errorBox = $("error-box");
  els.errorText = $("error-text");
  els.workbench = $("workbench");

  els.rawRiskBadge = $("raw-risk-badge");
  els.copyReportBtn = $("copy-report-btn");
  els.mLufsA = $("m-lufs-a");
  els.mLufsB = $("m-lufs-b");
  els.mStA = $("m-st-a");
  els.mStB = $("m-st-b");
  els.mLraA = $("m-lra-a");
  els.mLraB = $("m-lra-b");
  els.mTpA = $("m-tp-a");
  els.mTpB = $("m-tp-b");
  els.mSpA = $("m-sp-a");
  els.mSpB = $("m-sp-b");
  els.mPlrA = $("m-plr-a");
  els.mPlrB = $("m-plr-b");
  els.mCrestSub = $("m-crest-sub");

  els.switchABtn = $("switch-a-btn");
  els.switchBBtn = $("switch-b-btn");
  els.switchALabel = $("switch-a-label");
  els.switchBLabel = $("switch-b-label");
  els.liveStatusTitle = $("live-status-title");
  els.liveStatusDetail = $("live-status-detail");
  els.liveStatusChip = $("live-status-chip");
  els.platformGrid = $("platform-grid");

  els.waveSvg = $("wave-svg");
  els.loopToggleBtn = $("loop-toggle-btn");
  els.loopStartSlider = $("loop-start-slider");
  els.loopEndSlider = $("loop-end-slider");
  els.loopStartLabel = $("loop-start-label");
  els.loopEndLabel = $("loop-end-label");
  els.loopResetBtn = $("loop-reset-btn");
  els.playPauseBtn = $("play-pause-btn");
  els.restartBtn = $("restart-btn");
  els.timeReadout = $("time-readout");

  els.matrixTbody = $("matrix-tbody");
  els.headroomSvg = $("headroom-svg");
  els.legendBItem = $("legend-b-item");

  bindDropSlot(els.dropA, els.inputA, "a");
  bindDropSlot(els.dropB, els.inputB, "b");

  els.loadDemoBtn.addEventListener("click", loadDemo);
  els.clearAllBtn.addEventListener("click", clearAll);
  els.copyReportBtn.addEventListener("click", copyReport);

  els.switchABtn.addEventListener("click", () => selectTrack("a"));
  els.switchBBtn.addEventListener("click", () => selectTrack("b"));

  els.playPauseBtn.addEventListener("click", () => {
    if (state.isPlaying) {
      stopPlayback(false);
    } else {
      startPlayback();
    }
  });
  els.restartBtn.addEventListener("click", () => {
    const startSec = state.loopEnabled ? state.loopStartFrac * state.playbackDurationSec : 0;
    state.playheadSec = startSec;
    if (state.isPlaying) {
      startPlayback(startSec);
    } else {
      updateTransportUi();
      renderWaveformPlayhead();
    }
  });

  els.loopToggleBtn.addEventListener("click", () => {
    state.loopEnabled = !state.loopEnabled;
    updateLoopLabels();
    renderWaveformSvg();
    if (state.isPlaying) startPlayback(state.playheadSec);
  });

  const onLoopSliderChange = (isStart) => {
    let s = Number(els.loopStartSlider.value) / 1000;
    let e = Number(els.loopEndSlider.value) / 1000;
    if (isStart && s > e - 0.02) s = Math.max(0, e - 0.02);
    if (!isStart && e < s + 0.02) e = Math.min(1, s + 0.02);
    state.loopStartFrac = s;
    state.loopEndFrac = e;
    updateLoopLabels();
    renderWaveformSvg();
    if (state.isPlaying && state.loopEnabled) {
      startPlayback(Math.max(state.playheadSec, s * state.playbackDurationSec));
    }
  };

  els.loopStartSlider.addEventListener("input", () => onLoopSliderChange(true));
  els.loopEndSlider.addEventListener("input", () => onLoopSliderChange(false));
  els.loopResetBtn.addEventListener("click", () => {
    state.loopStartFrac = 0;
    state.loopEndFrac = 1;
    updateLoopLabels();
    renderWaveformSvg();
    if (state.isPlaying && state.loopEnabled) startPlayback(state.playheadSec);
  });

  // Waveform scrubbing
  els.waveSvg.addEventListener("pointerdown", (e) => {
    state.isScrubbing = true;
    els.waveSvg.setPointerCapture(e.pointerId);
    scrubToClientX(e.clientX);
  });
  els.waveSvg.addEventListener("pointermove", (e) => {
    if (!state.isScrubbing) return;
    scrubToClientX(e.clientX);
  });
  els.waveSvg.addEventListener("pointerup", () => {
    state.isScrubbing = false;
  });

  // Keyboard shortcuts: Space (play/pause), 1-8 (platforms), A/B (master switch)
  window.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = e.target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (!state.tracks.a && !state.tracks.b) return;

    if (e.code === "Space" && tag !== "BUTTON" && tag !== "A") {
      e.preventDefault();
      if (state.isPlaying) {
        stopPlayback(false);
      } else {
        startPlayback();
      }
      return;
    }

    if (e.key >= "1" && e.key <= "8") {
      const idx = Number(e.key) - 1;
      const platform = STREAMING_PLATFORMS[idx];
      if (platform) {
        e.preventDefault();
        selectPlatform(platform.id);
      }
      return;
    }

    if (e.key === "a" || e.key === "A") {
      if (state.tracks.a) {
        e.preventDefault();
        selectTrack("a");
      }
    } else if (e.key === "b" || e.key === "B") {
      if (state.tracks.b) {
        e.preventDefault();
        selectTrack("b");
      }
    }
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
