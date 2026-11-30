// A Link connects the sharer and the recipient.
//
// 1. Both sides dial the relay (a Cloudflare Durable Object) over a WebSocket.
//    Everything sent through the relay is AES-GCM encrypted with the invite key.
// 2. Through that encrypted channel they exchange WebRTC offers/answers/ICE.
// 3. Once the WebRTC data channel opens, all traffic goes peer to peer.
//    If it never opens (strict NAT, no WebRTC), traffic stays on the relay.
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

export class Link {
  private ws: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private key!: CryptoKey;
  private reasm = new Reassembler();
  private nextId = 1;
  private closed = false;
  private peerOnline = false;
  private retry = 0;
  private pendingCands: RTCIceCandidateInit[] = [];
  private offerAttempts = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private rxQueue: Promise<void> = Promise.resolve();
  state: LinkState = 'connecting';

  constructor(private o: LinkOptions) {}

  async start(): Promise<void> {
    this.key = await importKey(b64urlDecode(this.o.key));
    this.connectRelay();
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

  close(): void {
    this.closed = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.closePeer();
    try {
      this.ws?.close(1000, 'bye');
    } catch {}
    this.setState('closed');
  }

  // ---------------- relay ----------------

  private connectRelay(): void {
    if (this.closed) return;
    const base = this.o.relay.replace(/\/+$/, '').replace(/^http/, 'ws');
    const url = `${base}/s/${encodeURIComponent(this.o.sid)}?role=${this.o.role}&token=${encodeURIComponent(this.o.token)}`;
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.o.log?.('relay connected');
      if (!this.isP2P) this.setState('relay');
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
      // 4000+ = relay ended the session on purpose (expired, bad token).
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
    for (let i = 0; ; i++) {
      if (this.closed) throw new Error('link closed');
      if (this.ws?.readyState === 1) return this.ws;
      await sleep(Math.min(500, 20 * (i + 1)));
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
    this.o.onMessage(m);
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
    };
    dc.onclose = () => {
      if (this.dc === dc) {
        this.dc = null;
        this.o.log?.('p2p channel closed');
        this.setState(this.ws?.readyState === 1 ? 'relay' : 'offline');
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
