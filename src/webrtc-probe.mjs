/**
 * Generic client-side WebRTC instrumentation injected via page.addInitScript().
 * Zero platform-specific internals: relies strictly on standard Web APIs
 * (RTCPeerConnection, RTCRtpSender.setParameters, Canvas captureStream, WebAudio).
 *
 * Captures:
 *  - Every RTCPeerConnection instance created by the page
 *  - Deterministic 1280x720 @ 30 fps moving talking-head + color-flash clock canvas
 *  - Deterministic 380 Hz continuous voice tone
 *  - Optional strict total video uplink cap (maxBitrate) across all simulcast/single encodings
 *  - Live getStats() snapshots (resolution, fps, freezeCount, totalFreezesDuration,
 *    outbound/inbound kbps, jitterBufferDelay, concealedSamples, RTT)
 */
export function buildWebRtcProbeScript({ uplinkCapBps = null, toneHz = 380 } = {}) {
  return `(() => {
    const UPLINK_CAP = ${uplinkCapBps === null ? 'null' : Number(uplinkCapBps)};
    const TONE_HZ = ${Number(toneHz)};
    const pcs = [];
    let flashColor = '#1e293b';
    let lastFlashAt = 0;

    // 1. Deterministic 1280x720 @ 30fps moving synthetic talking-head + flash clock
    function createSyntheticStream() {
      const canvas = document.createElement('canvas');
      canvas.width = 1280;
      canvas.height = 720;
      const ctx = canvas.getContext('2d');
      let frame = 0;

      setInterval(() => {
        frame++;
        ctx.fillStyle = flashColor;
        ctx.fillRect(0, 0, 1280, 720);

        // Moving head + mouth motion so real video encoders cannot collapse to static I-frames
        const cx = 640 + Math.sin(frame / 18) * 90;
        const cy = 350 + Math.cos(frame / 23) * 35;
        ctx.fillStyle = '#e2e8f0';
        ctx.beginPath();
        ctx.arc(cx, cy, 115, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = '#0f172a';
        ctx.beginPath();
        ctx.arc(cx - 38, cy - 25, 14, 0, Math.PI * 2);
        ctx.arc(cx + 38, cy - 25, 14, 0, Math.PI * 2);
        ctx.fill();

        const mouthH = 12 + Math.abs(Math.sin(frame / 4)) * 26;
        ctx.fillRect(cx - 36, cy + 30, 72, mouthH);

        // High-frequency texture grid to stress codec motion estimation realistically
        ctx.fillStyle = 'rgba(255,255,255,0.12)';
        for (let i = 0; i < 8; i++) {
          ctx.fillRect(((frame * 7 + i * 160) % 1280), 620, 90, 48);
        }
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 28px monospace';
        ctx.fillText('MSB f=' + frame + ' t=' + Math.round(performance.now()), 32, 48);
      }, 33);

      const videoTrack = canvas.captureStream(30).getVideoTracks()[0];

      const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      const dest = audioCtx.createMediaStreamDestination();
      osc.type = 'sine';
      osc.frequency.value = TONE_HZ;
      gain.gain.value = 0.08;
      osc.connect(gain);
      gain.connect(dest);
      osc.start();
      const audioTrack = dest.stream.getAudioTracks()[0];

      return new MediaStream([videoTrack, audioTrack]);
    }

    // Override getUserMedia so every platform encodes the exact same camera + voice input
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      navigator.mediaDevices.getUserMedia = async (constraints = {}) => {
        const s = createSyntheticStream();
        const out = new MediaStream();
        if (constraints.video !== false) out.addTrack(s.getVideoTracks()[0]);
        if (constraints.audio !== false) out.addTrack(s.getAudioTracks()[0]);
        return out;
      };
    }

    // 2. Enforce optional symmetric total-uplink cap across all video encodings
    const origSetParameters = RTCRtpSender.prototype.setParameters;
    function clampParams(params) {
      if (!UPLINK_CAP || !params || !Array.isArray(params.encodings) || !params.encodings.length) return params;
      const active = params.encodings.filter(e => e.active !== false);
      const count = Math.max(1, active.length);
      const perEnc = Math.max(40_000, Math.floor(UPLINK_CAP / count));
      for (const enc of params.encodings) {
        enc.maxBitrate = enc.maxBitrate ? Math.min(enc.maxBitrate, perEnc) : perEnc;
      }
      return params;
    }
    RTCRtpSender.prototype.setParameters = function(params, ...rest) {
      if (this.track && this.track.kind === 'video') {
        clampParams(params);
      }
      return origSetParameters.call(this, params, ...rest);
    };

    // 3. Hook RTCPeerConnection creation to collect getStats() uniformly
    const OrigPC = window.RTCPeerConnection;
    window.RTCPeerConnection = function(...args) {
      const pc = new OrigPC(...args);
      pcs.push(pc);
      if (UPLINK_CAP) {
        const enforce = async () => {
          for (const s of pc.getSenders()) {
            if (s.track && s.track.kind === 'video') {
              try {
                const p = s.getParameters();
                if (p && p.encodings && p.encodings.length) {
                  await origSetParameters.call(s, clampParams(p));
                }
              } catch {}
            }
          }
        };
        setInterval(enforce, 1000);
      }
      return pc;
    };
    window.RTCPeerConnection.prototype = OrigPC.prototype;

    window.__msb = {
      triggerFlash(hex) {
        flashColor = hex;
        lastFlashAt = performance.now();
        return lastFlashAt;
      },
      async collectStats() {
        const out = { outboundVideo: [], inboundVideo: [], inboundAudio: [], candidatePairs: [] };
        for (const pc of pcs) {
          if (pc.connectionState === 'closed') continue;
          const report = await pc.getStats();
          report.forEach(st => {
            if (st.type === 'outbound-rtp' && st.kind === 'video') {
              out.outboundVideo.push({
                bytesSent: st.bytesSent || 0,
                framesEncoded: st.framesEncoded || 0,
                frameWidth: st.frameWidth || 0,
                frameHeight: st.frameHeight || 0,
                timestamp: st.timestamp,
              });
            } else if (st.type === 'inbound-rtp' && st.kind === 'video') {
              out.inboundVideo.push({
                bytesReceived: st.bytesReceived || 0,
                framesDecoded: st.framesDecoded || 0,
                frameWidth: st.frameWidth || 0,
                frameHeight: st.frameHeight || 0,
                freezeCount: st.freezeCount || 0,
                totalFreezesDuration: st.totalFreezesDuration || 0,
                jitterBufferDelay: st.jitterBufferDelay || 0,
                jitterBufferEmittedCount: st.jitterBufferEmittedCount || 0,
                timestamp: st.timestamp,
              });
            } else if (st.type === 'inbound-rtp' && st.kind === 'audio') {
              out.inboundAudio.push({
                bytesReceived: st.bytesReceived || 0,
                totalSamplesReceived: st.totalSamplesReceived || 0,
                concealedSamples: st.concealedSamples || 0,
                jitterBufferDelay: st.jitterBufferDelay || 0,
                jitterBufferEmittedCount: st.jitterBufferEmittedCount || 0,
                timestamp: st.timestamp,
              });
            } else if (st.type === 'candidate-pair' && st.state === 'succeeded') {
              out.candidatePairs.push({
                currentRoundTripTimeMs: st.currentRoundTripTime != null ? Math.round(st.currentRoundTripTime * 1000) : null,
                localCandidateId: st.localCandidateId,
                remoteCandidateId: st.remoteCandidateId,
              });
            }
          });
        }
        return out;
      },
    };
  })();`;
}
