/**
 * True Packet-Level Bidirectional UDP Network Shaper for WebRTC (Zero-Sudo).
 *
 * Forwards raw UDP packets (STUN, DTLS, SRTP, SRTCP) between Peer A and Peer B
 * through two independent directional bottleneck links:
 *   - Wire-byte serialization (pkt.length + 28 B IPv4/UDP header) at exact capacityBps
 *   - Bounded FIFO queue (tail-drop when queueMs > maxQueueMs -> simulates real
 *     router queues or 1,500 ms bufferbloat)
 *   - Propagation delay (rttMs / 2) + seeded jitter + seeded random / Gilbert-Elliott burst loss
 *   - Dynamic profile updates mid-call (e.g., 20 Mbps handshake -> 150 kbps / 350 kbps)
 */
import dgram from 'node:dgram';

function makeRng(seed = 1337) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

class DirectionPipe {
  constructor(name, profile, seed) {
    this.name = name;
    this.rng = makeRng(seed);
    this.nextAvailable = 0;
    this.inBurst = false;
    this.stats = {
      packetsIn: 0,
      packetsSent: 0,
      bytesIn: 0,
      bytesSent: 0,
      dropsQueue: 0,
      dropsLoss: 0,
      queueDelaySumMs: 0,
      queueDelayMaxMs: 0,
      startedAt: performance.now(),
    };
    this.setProfile(profile);
  }

  setProfile(profile) {
    this.capacityBps = profile.capacityBps ?? 100_000_000;
    this.oneWayMs = (profile.rttMs ?? 0) / 2;
    this.jitterMs = profile.jitterMs ?? 0;
    this.lossPct = profile.lossPct ?? 0;
    this.burstLoss = !!profile.burstLoss;
    this.maxQueueMs = profile.maxQueueMs ?? 200;
  }

  resetStats() {
    this.stats = {
      packetsIn: 0, packetsSent: 0, bytesIn: 0, bytesSent: 0,
      dropsQueue: 0, dropsLoss: 0, queueDelaySumMs: 0, queueDelayMaxMs: 0,
      startedAt: performance.now(),
    };
  }

  enqueue(buf, sendFn) {
    const now = performance.now();
    const wireBytes = buf.length + 28; // IPv4 (20 B) + UDP (8 B)
    this.stats.packetsIn++;
    this.stats.bytesIn += wireBytes;

    // Seeded random or Gilbert-Elliott burst loss (keep tiny STUN/ICE keepalives < 48 B intact)
    if (this.lossPct > 0 && buf.length >= 48) {
      let drop = false;
      if (this.burstLoss) {
        const pEnter = (this.lossPct / 100) * 0.35;
        const pExit = 0.35;
        if (!this.inBurst) {
          if (this.rng() < pEnter) this.inBurst = true;
        } else if (this.rng() < pExit) {
          this.inBurst = false;
        }
        drop = this.inBurst;
      } else {
        drop = this.rng() < (this.lossPct / 100);
      }
      if (drop) {
        this.stats.dropsLoss++;
        return;
      }
    }

    const serializationMs = (wireBytes * 8 * 1000) / this.capacityBps;
    const start = Math.max(now, this.nextAvailable);
    const finish = start + serializationMs;
    const queueMs = finish - now;

    if (queueMs > this.maxQueueMs) {
      this.stats.dropsQueue++;
      return;
    }

    this.nextAvailable = finish;
    this.stats.queueDelaySumMs += queueMs;
    if (queueMs > this.stats.queueDelayMaxMs) this.stats.queueDelayMaxMs = queueMs;

    const jitter = this.jitterMs > 0 ? (this.rng() * 2 - 1) * this.jitterMs : 0;
    const deliverDelayMs = Math.max(0, queueMs + this.oneWayMs + jitter);

    const copy = Buffer.from(buf);
    const fire = () => {
      this.stats.packetsSent++;
      this.stats.bytesSent += wireBytes;
      try { sendFn(copy); } catch {}
    };
    if (deliverDelayMs < 0.8) fire();
    else setTimeout(fire, Math.round(deliverDelayMs));
  }

  snapshot() {
    const sec = Math.max(0.001, (performance.now() - this.stats.startedAt) / 1000);
    return {
      wireInKbps: Math.round((this.stats.bytesIn * 8) / sec / 1000),
      wireOutKbps: Math.round((this.stats.bytesSent * 8) / sec / 1000),
      packetsIn: this.stats.packetsIn,
      packetsSent: this.stats.packetsSent,
      dropsQueue: this.stats.dropsQueue,
      dropsLoss: this.stats.dropsLoss,
      lossTotalPct: this.stats.packetsIn ? +(((this.stats.dropsQueue + this.stats.dropsLoss) / this.stats.packetsIn) * 100).toFixed(2) : 0,
      avgQueueMs: this.stats.packetsSent ? +(this.stats.queueDelaySumMs / this.stats.packetsSent).toFixed(1) : 0,
      maxQueueMs: +this.stats.queueDelayMaxMs.toFixed(1),
    };
  }
}

export async function createBidirectionalUdpShaper(profile = {}, seed = 20261226) {
  const sockA = dgram.createSocket('udp4');
  const sockB = dgram.createSocket('udp4');
  let peerA = null;
  let peerB = null;

  const pipeAtoB = new DirectionPipe('A->B', profile, seed);
  const pipeBtoA = new DirectionPipe('B->A', profile, seed ^ 0x9e3779b9);

  sockA.on('message', (msg, rinfo) => {
    peerA = { address: rinfo.address, port: rinfo.port };
    if (!peerB) return;
    const dst = peerB;
    pipeAtoB.enqueue(msg, pkt => sockB.send(pkt, dst.port, dst.address));
  });

  sockB.on('message', (msg, rinfo) => {
    peerB = { address: rinfo.address, port: rinfo.port };
    if (!peerA) return;
    const dst = peerA;
    pipeBtoA.enqueue(msg, pkt => sockA.send(pkt, dst.port, dst.address));
  });

  await Promise.all([
    new Promise(res => sockA.bind(0, '127.0.0.1', res)),
    new Promise(res => sockB.bind(0, '127.0.0.1', res)),
  ]);

  return {
    portA: sockA.address().port,
    portB: sockB.address().port,
    setProfile(next) {
      pipeAtoB.setProfile(next.aToB || next);
      pipeBtoA.setProfile(next.bToA || next);
    },
    resetStats() {
      pipeAtoB.resetStats();
      pipeBtoA.resetStats();
    },
    snapshot() {
      return { aToB: pipeAtoB.snapshot(), bToA: pipeBtoA.snapshot() };
    },
    close() {
      try { sockA.close(); } catch {}
      try { sockB.close(); } catch {}
    },
  };
}
