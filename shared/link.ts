// A Link connects the sharer and the recipient.
//
// 1. Both sides dial the relay (a Cloudflare Durable Object) over a WebSocket.
//    Everything sent through the relay is AES-GCM encrypted with the invite key.
// 2. Through that encrypted channel they exchange WebRTC offers/answers/ICE.
// 3. Once the WebRTC data channel opens, all traffic goes peer to peer.
//    If it never opens (strict NAT, no WebRTC), traffic stays on the relay.
//
// 4. Delivery is reliable across drops and transport switches: every message carries a
//    sequence number, the receiver delivers them in order exactly once and acknowledges,
//    and the sender keeps what isn't acknowledged and sends it again after a reconnect,
//    a P2P <-> relay switch, or when acknowledgements stop coming.
//
// Only standard web APIs are used. In Node, pass node-datachannel's
// RTCPeerConnection polyfill; in a VS Code webview the browser one is used.

import {
  Header,
  Message,
  Reassembler,
  Role,
  b64urlDecode,
  decodeMessage,
  encodeMessage,
  importKey,
  open,
  seal,
  splitFrames,
} from './protocol';

export type LinkState = 'connecting' | 'relay' | 'p2p' | 'offline' | 'closed';

export interface LinkOptions {
  relay: string; // https://... (converted to wss://)
  sid: string;
  token: string;
  key: string; // base64url
  role: Role;
  /** RTCPeerConnection constructor, or null to stay on the relay. */
  rtc?: (new (cfg: RTCConfiguration) => RTCPeerConnection) | null;
  iceServers?: RTCIceServer[];
  onMessage: (m: Message) => void;
  onState?: (s: LinkState, peerOnline: boolean) => void;
  onClosedByRelay?: (code: number, reason: string) => void;
  /** Recipient: identifies this window/app to the relay, so another one can't take the session over. */
  cid?: string;
  log?: (...a: unknown[]) => void;
}

const DEFAULT_ICE: RTCIceServer[] = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
];

const DC_CHUNK = 60_000; // under the 64 KiB SCTP message size every WebRTC stack accepts
const WS_CHUNK = 512 * 1024; // fewer relay messages = less of the free-plan quota
const HIGH_WATER = 4 * 1024 * 1024;
const LOW_WATER = 1024 * 1024;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Unacknowledged messages older than this make the sender ask what arrived (and resend). */
const STALE_MS = 15_000;
/** Acks are batched: at most one per this interval, or every ACK_EVERY messages. */
const ACK_MS = 1_000;
const ACK_EVERY = 32;

/** _s: this message's number; _e: the sender Link's identity; _b: the oldest number it can still resend. */
const withSeq = (h: Header, seq: number, epoch: string, base: number): Header => ({ ...h, _s: seq, _e: epoch, _b: base }) as unknown as Header;

type Outgoing = { seq: number; h: Header; body?: Uint8Array; at: number };

export class Link {
  private ws: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private key!: CryptoKey;
  private reasm = new Reassembler();
  /**
   * Message ids start at a random number: a rejoining recipient (a new Link) must never
   * reuse the id of a half-received message from before, or their pieces would be mixed.
   */
  private nextId = (Math.random() * 0x7fffffff) >>> 0;
  private closed = false;
  private peerOnline = false;
  private retry = 0;
  private pendingCands: RTCIceCandidateInit[] = [];
  private offerAttempts = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private rxQueue: Promise<void> = Promise.resolve();
  state: LinkState = 'connecting';
  /** Sending: last sequence number used, and messages not yet acknowledged (in order). */
  private txSeq = 0;
  private unacked: Outgoing[] = [];
  private resending = false;
  private resendAgain = false;
  /** Receiving: last message delivered in order, and later ones held until the gap fills. */
  private rxSeq = 0;
  private rxHold = new Map<number, Message>();
  private ackTimer: ReturnType<typeof setTimeout> | null = null;
  private sinceAck = 0;
  private lastGapAsk = 0;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  /** Resolved whenever the relay socket opens (event-driven: no polling while hidden). */
  private relayWaiters: (() => void)[] = [];
  /**
   * This Link's identity: numbering restarts with every new Link (a reopened panel, a
   * second window). When the other side's identity changes, its numbering is new too, so
   * the counters start over instead of mistaking its messages for copies.
   */
  readonly epoch = Math.random().toString(36).slice(2, 10);
  private peerEpoch: string | null = null;
  private replacedTimes = 0;
  /** Count from the other side's oldest resendable message (first contact, or it restarted). */
  private rebase = false;

  constructor(private o: LinkOptions) {}

  async start(): Promise<void> {
    this.key = await importKey(b64urlDecode(this.o.key));
    this.connectRelay();
    // Unacknowledged messages for a while: the path may be dead without saying so.
    this.watchdog = setInterval(() => this.checkStale(), 5_000);
  }

  /** Messages sent but not yet confirmed by the other side. */
  get pending(): number {
    return this.unacked.length;
  }

  get isP2P(): boolean {
    return this.dc?.readyState === 'open';
  }

  get isPeerOnline(): boolean {
    return this.peerOnline;
  }

  /** Send a message. Each message sticks to one transport so its frames arrive together. */
  async send(h: Header, body?: Uint8Array, opts: { relayOnly?: boolean } = {}): Promise<void> {
    if (this.closed) throw new Error('link closed');
    // Signalling and acks are about this connection only: never numbered or resent.
    if (h.t === 'sig' || h.t === 'ack') return this.transmit(h, body, opts);
    const out: Outgoing = { seq: ++this.txSeq, h, body, at: Date.now() };
    this.unacked.push(out);
    try {
      await this.transmit(withSeq(h, out.seq, this.epoch, this.unacked[0]?.seq ?? out.seq), body, opts);
    } catch (e) {
      // Kept in unacked: it goes out again once a path is back.
      this.o.log?.('send failed, will resend', (e as Error).message);
    }
  }

  private async transmit(h: Header, body?: Uint8Array, opts: { relayOnly?: boolean } = {}): Promise<void> {
    if (this.closed) throw new Error('link closed');
    const bytes = encodeMessage(h, body);
    const id = this.nextId++ >>> 0;
    const dc = !opts.relayOnly && this.dc?.readyState === 'open' ? this.dc : null;
    if (dc) {
      for (const f of splitFrames(bytes, id, DC_CHUNK)) {
        if (dc.bufferedAmount > HIGH_WATER) await this.waitDrain(dc);
        if (dc.readyState !== 'open') throw new Error('data channel closed mid-message');
        dc.send(f as unknown as ArrayBuffer);
      }
      return;
    }
    for (const f of splitFrames(bytes, id, WS_CHUNK)) {
      const ws = await this.waitRelayOpen();
      while (ws.bufferedAmount > HIGH_WATER) await sleep(15);
      ws.send((await seal(this.key, f)) as unknown as ArrayBuffer);
    }
  }

  /** Close once everything already queued has left (or after timeoutMs). */
  async flushAndClose(timeoutMs = 5000): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until && ((this.dc?.bufferedAmount ?? 0) > 0 || (this.ws?.bufferedAmount ?? 0) > 0)) await sleep(25);
    // A little extra so the last frames are delivered, not just handed to the OS.
    await sleep(300);
    this.close();
  }

  /** bye=false: leave without ending the session (e.g. this window was turned away). */
  close(bye = true): void {
    this.closed = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.watchdog) clearInterval(this.watchdog);
    if (this.ackTimer) clearTimeout(this.ackTimer);
    for (const w of this.relayWaiters.splice(0)) w();
    this.closePeer();
    try {
      this.ws?.close(1000, bye ? 'bye' : 'leaving');
    } catch {}
    this.setState('closed');
  }

  // ---------------- relay ----------------

  private connectRelay(): void {
    if (this.closed) return;
    const base = this.o.relay.replace(/\/+$/, '').replace(/^http/, 'ws');
    const url =
      `${base}/s/${encodeURIComponent(this.o.sid)}?role=${this.o.role}&token=${encodeURIComponent(this.o.token)}` +
      (this.o.cid ? `&cid=${encodeURIComponent(this.o.cid)}` : '');
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.o.log?.('relay connected');
      for (const w of this.relayWaiters.splice(0)) w();
      if (!this.isP2P) this.setState('relay');
      this.resync();
      if (this.pingTimer) clearInterval(this.pingTimer);
      // Answered by the relay's auto-response, so it never wakes the Durable Object.
      this.pingTimer = setInterval(() => ws.readyState === 1 && ws.send('ping'), 25_000);
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') return this.onControl(ev.data);
      const data = new Uint8Array(ev.data as ArrayBuffer);
      // Keep frames in order even though decryption is async.
      this.rxQueue = this.rxQueue.then(async () => {
        try {
          this.onFrame(await open(this.key, data));
        } catch (e) {
          this.o.log?.('dropped relay frame', (e as Error).message);
        }
      });
    };
    ws.onclose = (ev) => {
      if (this.pingTimer) clearInterval(this.pingTimer);
      if (this.ws !== ws) return;
      this.ws = null;
      this.o.log?.('relay closed', ev.code, ev.reason);
      // An older relay lets a second window replace this one. That window is turned away
      // by the sharer ('in_use'), so come back instead of giving up (a few times at most).
      if (ev.code === 4001 && this.o.role === 'recipient' && this.replacedTimes++ < 5) {
        if (!this.isP2P) this.setState('offline');
        setTimeout(() => this.connectRelay(), 3_000);
        return;
      }
      // 4000+ = relay ended the session on purpose (expired, bad token, invite in use).
      if (ev.code >= 4000) {
        this.o.onClosedByRelay?.(ev.code, ev.reason);
        this.close();
        return;
      }
      if (!this.isP2P) this.setState('offline');
      const wait = Math.min(15_000, 500 * 2 ** this.retry++);
      setTimeout(() => this.connectRelay(), wait);
    };
    ws.onerror = () => {
      /* onclose follows */
    };
  }

  private async waitRelayOpen(): Promise<WebSocket> {
    for (;;) {
      if (this.closed) throw new Error('link closed');
      if (this.ws?.readyState === 1) return this.ws;
      // Woken by the socket's open event; the timeout is only a safety net.
      await new Promise<void>((r) => {
        this.relayWaiters.push(r);
        setTimeout(r, 5_000);
      });
    }
  }

  private onControl(text: string): void {
    if (text === 'pong') return;
    let c: { t?: string; online?: boolean };
    try {
      c = JSON.parse(text);
    } catch {
      return;
    }
    if (c.t === 'peer') {
      const was = this.peerOnline;
      this.peerOnline = !!c.online;
      this.emitState();
      if (this.peerOnline && !was) {
        this.offerAttempts = 0;
        if (this.o.role === 'recipient') void this.startOffer();
        // The other side is back: compare notes and send again what it missed.
        this.resync();
      }
    }
  }

  // ---------------- frames & messages ----------------

  private onFrame(frame: Uint8Array): void {
    const full = this.reasm.push(frame);
    if (!full) return;
    const m = decodeMessage(full);
    if (m.h.t === 'sig') {
      void this.onSignal(m.h).catch((e) => this.o.log?.('signal error', (e as Error).message));
      return;
    }
    const { _e: epoch, _b: base } = m.h as { _e?: string; _b?: number };
    delete (m.h as { _e?: string })._e;
    delete (m.h as { _b?: number })._b;
    if (epoch && epoch !== this.peerEpoch) {
      if (this.peerEpoch !== null) this.peerRestarted();
      this.peerEpoch = epoch;
      this.rebase = true;
    }
    if (m.h.t === 'ack') return this.onAck(m.h);
    const seq = (m.h as { _s?: number })._s;
    // A new other side may be mid-stream (the sharer kept sending while a panel was
    // reopened): count from the oldest message it can still send us.
    if (this.rebase && seq !== undefined) {
      this.rebase = false;
      this.rxSeq = (base ?? seq) - 1;
      this.rxHold.clear();
    }
    if (seq === undefined) return this.o.onMessage(m); // an older peer: no numbering
    delete (m.h as { _s?: number })._s;
    // The sender can no longer resend what we're missing (it dropped it for another
    // window): skip ahead instead of waiting for it forever.
    if (seq !== undefined && base !== undefined && base > this.rxSeq + 1) {
      this.rxSeq = base - 1;
      for (const k of [...this.rxHold.keys()]) if (k <= this.rxSeq) this.rxHold.delete(k);
    }
    if (seq <= this.rxSeq) return this.scheduleAck(); // a copy we already have
    if (seq > this.rxSeq + 1) {
      // Something before it was lost: hold this one and ask for the rest again.
      this.rxHold.set(seq, m);
      if (Date.now() - this.lastGapAsk > 2_000) {
        this.lastGapAsk = Date.now();
        this.sendAck({ resend: true });
      }
      return;
    }
    this.deliver(m);
    for (let next = this.rxHold.get(this.rxSeq + 1); next; next = this.rxHold.get(this.rxSeq + 1)) {
      this.rxHold.delete(this.rxSeq + 1);
      this.deliver(next);
    }
    this.scheduleAck();
  }

  /** The other side is a new Link (reopened or another window): its numbering starts at 1. */
  private peerRestarted(): void {
    this.o.log?.('the other side restarted: counting again');
    this.rxHold.clear();
    // What we hadn't confirmed was meant for the previous one; the newcomer resyncs itself.
    this.unacked = [];
  }

  private deliver(m: Message): void {
    this.rxSeq++;
    this.sinceAck++;
    try {
      this.o.onMessage(m);
    } catch (e) {
      this.o.log?.('onMessage error', (e as Error).message);
    }
  }

  // ---------------- acknowledgements & resending ----------------

  private scheduleAck(): void {
    if (this.sinceAck >= ACK_EVERY) return this.sendAck();
    if (this.ackTimer) return;
    this.ackTimer = setTimeout(() => this.sendAck(), ACK_MS);
  }

  private sendAck(extra: { resend?: boolean; want?: boolean } = {}, relayOnly = false): void {
    if (this.ackTimer) clearTimeout(this.ackTimer);
    this.ackTimer = null;
    this.sinceAck = 0;
    if (this.closed) return;
    const ack = { t: 'ack', n: this.rxSeq, ...extra, _e: this.epoch } as unknown as Header;
    void this.transmit(ack, undefined, { relayOnly }).catch(() => {});
  }

  private onAck(h: Extract<Header, { t: 'ack' }>): void {
    while (this.unacked.length && this.unacked[0].seq <= h.n) this.unacked.shift();
    if (h.want) this.sendAck({ resend: true });
    if (h.resend) void this.resendAll();
  }

  /** Send every unacknowledged message again, in order (the receiver drops copies). */
  private async resendAll(): Promise<void> {
    if (this.resending) {
      this.resendAgain = true;
      return;
    }
    this.resending = true;
    try {
      do {
        this.resendAgain = false;
        if (this.unacked.length) this.o.log?.(`resending ${this.unacked.length} message(s)`);
        for (const out of [...this.unacked]) {
          if (this.closed || !this.unacked.includes(out)) continue;
          out.at = Date.now();
          await this.transmit(withSeq(out.h, out.seq, this.epoch, this.unacked[0]?.seq ?? out.seq), out.body).catch(() => {});
        }
      } while (this.resendAgain && !this.closed);
    } finally {
      this.resending = false;
    }
  }

  /** After any reconnect or path change: tell the other side what we have, ask what it has. */
  private resync(): void {
    if (this.closed || !this.peerOnline) return;
    this.sendAck({ resend: true, want: true });
  }

  /** Messages waiting for an ack too long: the path may be silently dead. */
  private checkStale(): void {
    if (this.closed || !this.unacked.length || !this.peerOnline) return;
    if (Date.now() - this.unacked[0].at < STALE_MS) return;
    this.o.log?.('no ack for a while: checking through the relay');
    this.unacked[0].at = Date.now();
    // Ask over the relay: if the direct channel is what died, this still gets through.
    this.sendAck({ want: true }, true);
  }

  // ---------------- WebRTC ----------------

  private get rtcAvailable(): boolean {
    return !!this.o.rtc;
  }

  private newPeer(): RTCPeerConnection {
    this.closePeer();
    const pc = new this.o.rtc!({ iceServers: this.o.iceServers ?? DEFAULT_ICE });
    this.pc = pc;
    this.pendingCands = [];
    pc.onicecandidate = (e) => {
      if (e.candidate && e.candidate.candidate) {
        void this.send({ t: 'sig', cand: { candidate: e.candidate.candidate, sdpMid: e.candidate.sdpMid } }, undefined, {
          relayOnly: true,
        }).catch(() => {});
      }
    };
    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      const s = pc.connectionState;
      this.o.log?.('webrtc', s);
      if (s === 'failed' || s === 'closed' || s === 'disconnected') {
        if (s !== 'disconnected') this.dropPeer(pc);
      }
    };
    return pc;
  }

  private setupChannel(dc: RTCDataChannel): void {
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW_WATER;
    dc.onopen = () => {
      this.dc = dc;
      this.o.log?.('p2p channel open');
      this.setState('p2p');
      this.resync();
    };
    dc.onclose = () => {
      if (this.dc === dc) {
        this.dc = null;
        this.o.log?.('p2p channel closed');
        this.setState(this.ws?.readyState === 1 ? 'relay' : 'offline');
        // Whatever was in flight on the channel may be lost: resend it over the relay.
        this.resync();
        if (this.o.role === 'recipient' && this.peerOnline) setTimeout(() => void this.startOffer(), 3000);
      }
    };
    dc.onmessage = (ev) => {
      try {
        const d = ev.data;
        this.onFrame(d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d as Uint8Array));
      } catch (e) {
        this.o.log?.('bad p2p frame', (e as Error).message);
      }
    };
  }

  private async startOffer(): Promise<void> {
    if (!this.rtcAvailable || this.closed || this.isP2P) return;
    if (this.offerAttempts++ >= 3) {
      this.o.log?.('p2p gave up, staying on relay');
      return;
    }
    const pc = this.newPeer();
    this.setupChannel(pc.createDataChannel('qp', { ordered: true }));
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const d = pc.localDescription!;
    await this.send({ t: 'sig', sdp: { type: d.type, sdp: d.sdp } }, undefined, { relayOnly: true });
    // If the channel has not opened in time, try again (relay keeps working meanwhile).
    setTimeout(() => {
      if (this.pc === pc && !this.isP2P && this.peerOnline) void this.startOffer();
    }, 12_000);
  }

  private async onSignal(h: Extract<Header, { t: 'sig' }>): Promise<void> {
    if (!this.rtcAvailable || this.closed) return;
    if (h.sdp?.type === 'offer') {
      const pc = this.newPeer();
      pc.ondatachannel = (e) => this.setupChannel(e.channel);
      await pc.setRemoteDescription(h.sdp as RTCSessionDescriptionInit);
      await this.flushCands();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      const d = pc.localDescription!;
      await this.send({ t: 'sig', sdp: { type: d.type, sdp: d.sdp } }, undefined, { relayOnly: true });
    } else if (h.sdp?.type === 'answer') {
      if (!this.pc) return;
      await this.pc.setRemoteDescription(h.sdp as RTCSessionDescriptionInit);
      await this.flushCands();
    } else if (h.cand) {
      const c: RTCIceCandidateInit = { candidate: h.cand.candidate, sdpMid: h.cand.sdpMid ?? '0' };
      if (this.pc?.remoteDescription) await this.pc.addIceCandidate(c).catch(() => {});
      else this.pendingCands.push(c);
    }
  }

  private async flushCands(): Promise<void> {
    const list = this.pendingCands;
    this.pendingCands = [];
    for (const c of list) await this.pc?.addIceCandidate(c).catch(() => {});
  }

  private dropPeer(pc: RTCPeerConnection): void {
    if (this.pc !== pc) return;
    this.closePeer();
    this.setState(this.ws?.readyState === 1 ? 'relay' : 'offline');
  }

  private closePeer(): void {
    const pc = this.pc;
    const dc = this.dc;
    this.pc = null;
    this.dc = null;
    try {
      dc?.close();
    } catch {}
    try {
      pc?.close();
    } catch {}
  }

  private waitDrain(dc: RTCDataChannel): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearInterval(t);
        dc.removeEventListener('bufferedamountlow', done);
        resolve();
      };
      // Poll as a fallback: not every stack fires bufferedamountlow reliably.
      const t = setInterval(() => {
        if (dc.bufferedAmount <= LOW_WATER || dc.readyState !== 'open') done();
      }, 25);
      dc.addEventListener('bufferedamountlow', done);
    });
  }

  private setState(s: LinkState): void {
    if (this.closed && s !== 'closed') return;
    this.state = s;
    this.emitState();
  }

  private emitState(): void {
    this.o.onState?.(this.state, this.peerOnline);
  }
}
