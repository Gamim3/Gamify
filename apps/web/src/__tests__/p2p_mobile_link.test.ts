import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MobileP2pLinkPanel } from "../components/MobileP2pLinkPanel";
import { DEMO_TRACKS } from "../lib/demoData";
import {
  MobileP2pLinkSession,
  PAIRING_SIGNAL_PREFIX,
  computeSha256Hex,
  decodePairingSignal,
  encodePairingSignal,
  parseP2pMessage,
  serializeP2pMessage,
  verifyChunkedTransferSha256,
  type P2pLinkMessage,
  type P2pLinkStatus,
} from "../lib/p2pMobileLink";
import { useEmifyStore } from "../store/useEmifyStore";

class MockRtcDataChannel {
  label: string;
  readyState: RTCDataChannelState = "connecting";
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  peerChannel: MockRtcDataChannel | null = null;
  sent: string[] = [];
  closed = false;

  constructor(label: string) {
    this.label = label;
  }

  send(data: string) {
    if (this.readyState !== "open") {
      throw new Error("DataChannel is not open");
    }
    this.sent.push(data);
    this.peerChannel?.onmessage?.({ data } as MessageEvent);
  }

  open() {
    this.readyState = "open";
    this.onopen?.(new Event("open"));
  }

  close() {
    this.closed = true;
    this.readyState = "closed";
    this.onclose?.(new Event("close"));
  }
}

class MockRtcPeerConnection {
  iceGatheringState: RTCIceGatheringState = "complete";
  connectionState: RTCPeerConnectionState = "new";
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  onconnectionstatechange: ((ev: Event) => void) | null = null;
  onicegatheringstatechange: ((ev: Event) => void) | null = null;
  ondatachannel: ((ev: RTCDataChannelEvent) => void) | null = null;
  createdChannels: MockRtcDataChannel[] = [];
  closed = false;

  createDataChannel(label: string): RTCDataChannel {
    const ch = new MockRtcDataChannel(label);
    this.createdChannels.push(ch);
    return ch as unknown as RTCDataChannel;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return {
      type: "offer",
      sdp: "v=0\r\no=- 12345 2 IN IP4 127.0.0.1\r\ns=gamify-offer\r\n",
    };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return {
      type: "answer",
      sdp: "v=0\r\no=- 67890 2 IN IP4 127.0.0.1\r\ns=gamify-answer\r\n",
    };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = desc;
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = desc;
  }

  close(): void {
    this.closed = true;
    this.connectionState = "closed";
  }
}

describe("Serverless P2P Mobile Link", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    useEmifyStore.setState(useEmifyStore.getInitialState(), true);
  });

  describe("1. Pairing signal encode/decode & validation", () => {
    it("roundtrips offer and answer pairing signals including unicode device names", () => {
      const offerSdp = "v=0\r\no=- 111 2 IN IP4 127.0.0.1\r\ns=Gamify\r\na=candidate:1 1 udp 2122260223 192.168.1.10 54321 typ host";
      const offerCode = encodePairingSignal({
        type: "offer",
        sdp: offerSdp,
        deviceName: "Gami's Pixel 9 🎧",
        createdAt: 1_750_000_000_000,
      });

      expect(offerCode.startsWith(PAIRING_SIGNAL_PREFIX)).toBe(true);
      const body = offerCode.slice(PAIRING_SIGNAL_PREFIX.length);
      expect(body).not.toMatch(/[+/=]/);

      const decodedOffer = decodePairingSignal(`  ${offerCode}\n`);
      expect(decodedOffer).toEqual({
        v: 1,
        type: "offer",
        sdp: offerSdp,
        deviceName: "Gami's Pixel 9 🎧",
        createdAt: 1_750_000_000_000,
      });

      const answerCode = encodePairingSignal({
        type: "answer",
        sdp: "v=0\r\ns=answer",
        deviceName: "Linux Desktop",
      });
      expect(decodePairingSignal(answerCode)).toEqual({
        v: 1,
        type: "answer",
        sdp: "v=0\r\ns=answer",
        deviceName: "Linux Desktop",
      });
    });

    it("rejects invalid, corrupted, wrong-version, and incomplete pairing codes", () => {
      const toB64Url = (obj: unknown) =>
        `${PAIRING_SIGNAL_PREFIX}${btoa(JSON.stringify(obj))
          .replace(/\+/g, "-")
          .replace(/\//g, "_")
          .replace(/=+$/g, "")}`;

      const invalidCases = [
        "",
        "   ",
        "NOT_A_CODE",
        PAIRING_SIGNAL_PREFIX,
        `${PAIRING_SIGNAL_PREFIX}***invalid-base64***`,
        `${PAIRING_SIGNAL_PREFIX}bm90LWpzb24`, // "not-json"
        toB64Url({ v: 2, type: "offer", sdp: "v=0", deviceName: "A" }),
        toB64Url({ v: 1, type: "pranswer", sdp: "v=0", deviceName: "A" }),
        toB64Url({ v: 1, type: "offer", sdp: "   ", deviceName: "A" }),
        toB64Url({ v: 1, type: "offer", sdp: "v=0", deviceName: "" }),
        toB64Url(["not", "an", "object"]),
        `${PAIRING_SIGNAL_PREFIX}${"A".repeat(70_000)}`,
      ];

      for (const bad of invalidCases) {
        expect(decodePairingSignal(bad)).toBeNull();
      }
    });
  });

  describe("2. P2pLinkMessage serialization & validation", () => {
    it("serializes and parses all supported protocol message variants", () => {
      const messages: P2pLinkMessage[] = [
        {
          type: "hello",
          deviceName: "Pixel 9",
          protocolVersion: 1,
          capabilities: ["command", "queue_handoff"],
        },
        { type: "command", action: "play" },
        { type: "command", action: "pause" },
        { type: "command", action: "next" },
        { type: "command", action: "prev" },
        { type: "command", action: "seek", value: 42.5 },
        { type: "command", action: "volume", value: 0.75 },
        {
          type: "state_sync",
          trackId: "trk-1",
          title: "Midnight City",
          artist: "M83",
          album: "Hurry Up, We're Dreaming",
          positionSec: 88,
          durationSec: 243,
          isPlaying: true,
          volume: 0.8,
        },
        {
          type: "queue_handoff",
          tracks: [
            { id: "trk-1", title: "Midnight City", artist: "M83", durationSecs: 243 },
            { id: "trk-2", title: "Wait", artist: "M83", durationSecs: 343 },
          ],
          activeIndex: 0,
          positionSec: 88,
          isPlaying: true,
        },
        {
          type: "track_chunk",
          transferId: "tx-1",
          trackId: "trk-1",
          chunkIndex: 0,
          totalChunks: 4,
          dataBase64: "AQIDBA==",
          sha256: "a".repeat(64),
        },
        {
          type: "track_chunk_ack",
          transferId: "tx-1",
          chunkIndex: 0,
          ok: true,
          verifiedSha256: "a".repeat(64),
        },
      ];

      for (const msg of messages) {
        const raw = serializeP2pMessage(msg);
        expect(parseP2pMessage(raw)).toEqual(msg);
      }
    });

    it("rejects malformed JSON and invalid protocol payloads", () => {
      const badPayloads = [
        "",
        "{not-json",
        JSON.stringify({ type: "unknown_type" }),
        JSON.stringify({ type: "command", action: "reboot" }),
        JSON.stringify({ type: "command", action: "seek", value: "ten" }),
        JSON.stringify({ type: "state_sync", title: "A", artist: "B", positionSec: -5, isPlaying: true }),
        JSON.stringify({ type: "queue_handoff", tracks: "bad", activeIndex: 0, positionSec: 0 }),
        JSON.stringify({ type: "queue_handoff", tracks: [{ id: "", title: "A", artist: "B" }], activeIndex: 0, positionSec: 0 }),
        JSON.stringify({ type: "track_chunk", transferId: "t1", trackId: "k1", chunkIndex: 2, totalChunks: 2, dataBase64: "" }),
        JSON.stringify({ type: "hello", deviceName: "Phone", protocolVersion: 2 }),
      ];

      for (const raw of badPayloads) {
        expect(parseP2pMessage(raw)).toBeNull();
      }
    });
  });

  describe("3. MobileP2pLinkSession lifecycle & dispatch", () => {
    it("degrades gracefully in environments without WebRTC (e.g. jsdom)", async () => {
      vi.stubGlobal("RTCPeerConnection", undefined);
      const errors: string[] = [];
      const statuses: P2pLinkStatus[] = [];

      const session = new MobileP2pLinkSession({
        deviceName: "Test Browser",
        onError: (e) => errors.push(e),
        onStatusChange: (s) => statuses.push(s),
      });

      expect(session.isSupported()).toBe(false);
      await expect(session.createOfferCode()).rejects.toThrow(/WebRTC is not supported/i);
      expect(session.getStatus()).toBe("error");
      expect(errors[0]).toMatch(/WebRTC is not supported/i);
      expect(statuses).toContain("error");
      expect(session.sendCommand("play")).toBe(false);
    });

    it("completes Host <-> Join handshake and dispatches commands & queue_handoff", async () => {
      let hostPc!: MockRtcPeerConnection;
      let joinPc!: MockRtcPeerConnection;

      const hostReceived: P2pLinkMessage[] = [];
      const joinReceived: P2pLinkMessage[] = [];

      const host = new MobileP2pLinkSession({
        deviceName: "Desktop Host",
        rtcPeerConnectionFactory: () => {
          hostPc = new MockRtcPeerConnection();
          return hostPc as unknown as RTCPeerConnection;
        },
        onMessage: (m) => hostReceived.push(m),
      });

      const join = new MobileP2pLinkSession({
        deviceName: "Mobile Peer",
        rtcPeerConnectionFactory: () => {
          joinPc = new MockRtcPeerConnection();
          return joinPc as unknown as RTCPeerConnection;
        },
        onMessage: (m) => joinReceived.push(m),
      });

      // Step 1: Host creates Offer code
      const offerCode = await host.createOfferCode();
      expect(host.getStatus()).toBe("awaiting_answer");
      expect(decodePairingSignal(offerCode)?.type).toBe("offer");

      // Reject wrong signal type on acceptAnswerCode
      await expect(host.acceptAnswerCode(offerCode)).rejects.toThrow(/Invalid P2P Answer/i);

      // Step 2: Join accepts Offer and creates Answer code
      const answerCode = await join.acceptOfferAndCreateAnswer(offerCode);
      expect(join.getStatus()).toBe("connecting");
      expect(join.getPeerDeviceName()).toBe("Desktop Host");

      // Reject wrong signal type on acceptOfferAndCreateAnswer
      await expect(join.acceptOfferAndCreateAnswer(answerCode)).rejects.toThrow(
        /Invalid P2P Offer/i
      );

      // Step 3: Host accepts Answer code
      await host.acceptAnswerCode(answerCode);
      expect(host.getPeerDeviceName()).toBe("Mobile Peer");

      // Wire mock DataChannels together as if ICE succeeded
      const hostChannel = hostPc.createdChannels[0];
      const joinChannel = new MockRtcDataChannel(hostChannel.label);
      hostChannel.peerChannel = joinChannel;
      joinChannel.peerChannel = hostChannel;

      joinPc.ondatachannel?.({ channel: joinChannel } as unknown as RTCDataChannelEvent);
      hostChannel.open();
      joinChannel.open();

      expect(host.getStatus()).toBe("connected");
      expect(join.getStatus()).toBe("connected");
      expect(joinReceived.some((m) => m.type === "hello" && m.deviceName === "Desktop Host")).toBe(
        true
      );
      expect(hostReceived.some((m) => m.type === "hello" && m.deviceName === "Mobile Peer")).toBe(
        true
      );

      // Dispatch control commands & queue_handoff
      expect(host.sendCommand("play")).toBe(true);
      expect(host.sendCommand("seek", 35)).toBe(true);
      expect(
        host.sendQueueHandoff({
          tracks: [
            { id: DEMO_TRACKS[0].id, title: DEMO_TRACKS[0].title, artist: DEMO_TRACKS[0].artist },
            { id: DEMO_TRACKS[1].id, title: DEMO_TRACKS[1].title, artist: DEMO_TRACKS[1].artist },
          ],
          activeIndex: 1,
          positionSec: 12,
          isPlaying: true,
        })
      ).toBe(true);

      expect(joinReceived).toContainEqual({ type: "command", action: "play" });
      expect(joinReceived).toContainEqual({ type: "command", action: "seek", value: 35 });
      expect(
        joinReceived.some(
          (m) =>
            m.type === "queue_handoff" &&
            m.tracks.length === 2 &&
            m.activeIndex === 1 &&
            m.positionSec === 12
        )
      ).toBe(true);

      host.disconnect();
      join.disconnect();
      expect(host.getStatus()).toBe("idle");
      expect(hostPc.closed).toBe(true);
      expect(joinPc.closed).toBe(true);
    });
  });

  describe("4. WebCrypto SHA-256 chunked transfer verification", () => {
    it("verifies multi-chunk transfers and detects tampered bytes or bad digests", async () => {
      const encoder = new TextEncoder();
      const chunks = [
        encoder.encode("gamify-audio-chunk-01:"),
        encoder.encode("lossless-frame-data-02:"),
        encoder.encode("final-frame-03"),
      ];

      const expectedHex = await computeSha256Hex(chunks);
      expect(expectedHex).toMatch(/^[0-9a-f]{64}$/);

      // Matching digest (also tests uppercase tolerance)
      const okResult = await verifyChunkedTransferSha256(chunks, expectedHex.toUpperCase());
      expect(okResult.ok).toBe(true);
      expect(okResult.actualSha256).toBe(expectedHex);
      expect(okResult.totalBytes).toBe(
        chunks.reduce((sum, c) => sum + c.byteLength, 0)
      );

      // Tamper 1 byte in chunk 1
      const tampered = chunks.map((c) => new Uint8Array(c));
      tampered[1][0] ^= 0xff;
      const failResult = await verifyChunkedTransferSha256(tampered, expectedHex);
      expect(failResult.ok).toBe(false);
      expect(failResult.actualSha256).not.toBe(expectedHex);

      // Invalid digest format
      const invalidHexResult = await verifyChunkedTransferSha256(chunks, "not-a-sha256");
      expect(invalidHexResult.ok).toBe(false);
    });
  });

  describe("5. MobileP2pLinkPanel UI integration", () => {
    it("renders cleanly without WebRTC and toggles between Host and Join modes", async () => {
      vi.stubGlobal("RTCPeerConnection", undefined);
      const user = userEvent.setup();

      render(createElement(MobileP2pLinkPanel));
      expect(
        screen.getByRole("heading", { name: /Direct P2P Link \(Serverless\)/i })
      ).toBeInTheDocument();
      expect(screen.getByText(/WebRTC is not available/i)).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: /^Join$/i }));
      expect(screen.getByLabelText(/Host offer pairing code/i)).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: /^Host$/i }));
      expect(screen.getByRole("button", { name: /Generate Pairing Code/i })).toBeDisabled();
    });

    it("generates offer code, pairs, sends remote commands, and triggers Queue Handoff", async () => {
      const user = userEvent.setup();
      let createdPc!: MockRtcPeerConnection;
      class TrackedMockPeerConnection extends MockRtcPeerConnection {
        constructor() {
          super();
          createdPc = this;
        }
      }
      vi.stubGlobal("RTCPeerConnection", TrackedMockPeerConnection);

      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });

      useEmifyStore.getState().enterDemoMode();
      useEmifyStore.setState({
        queue: DEMO_TRACKS.slice(0, 3),
        queueIndex: 0,
        currentTrack: DEMO_TRACKS[0],
        currentTime: 24,
        isPlaying: true,
      });

      render(createElement(MobileP2pLinkPanel));

      // Generate Host Offer
      await user.click(screen.getByRole("button", { name: /Generate Pairing Code/i }));
      const offerField = (await screen.findByLabelText(
        /Generated Host offer code/i
      )) as HTMLTextAreaElement;
      expect(offerField.value.startsWith(PAIRING_SIGNAL_PREFIX)).toBe(true);

      // Copy Offer Code
      await user.click(screen.getByRole("button", { name: /Copy Offer Code/i }));
      expect(writeText).toHaveBeenCalledWith(offerField.value);

      // Paste Peer Answer & complete pairing
      const answerCode = encodePairingSignal({
        type: "answer",
        sdp: "v=0\r\ns=peer-answer",
        deviceName: "iPhone 16",
      });
      await user.type(screen.getByLabelText(/Peer answer pairing code/i), answerCode);
      await user.click(screen.getByRole("button", { name: /Complete P2P Pairing/i }));

      // Open DataChannel
      const dc = createdPc.createdChannels[0];
      act(() => {
        dc.open();
      });

      expect(await screen.findByText(/Paired with iPhone 16/i)).toBeInTheDocument();

      // Send Play, Pause, Next, Prev commands + Queue Handoff
      await user.click(screen.getByRole("button", { name: "P2P play" }));
      await user.click(screen.getByRole("button", { name: "P2P pause" }));
      await user.click(screen.getByRole("button", { name: "P2P next track" }));
      await user.click(screen.getByRole("button", { name: "P2P previous track" }));
      await user.click(screen.getByRole("button", { name: /Handoff Queue/i }));

      const parsed = dc.sent.map((raw) => parseP2pMessage(raw));
      expect(parsed).toContainEqual({ type: "command", action: "play" });
      expect(parsed).toContainEqual({ type: "command", action: "pause" });
      expect(parsed).toContainEqual({ type: "command", action: "next" });
      expect(parsed).toContainEqual({ type: "command", action: "prev" });
      expect(
        parsed.some(
          (m) =>
            m?.type === "queue_handoff" &&
            m.tracks.length === 3 &&
            m.activeIndex === 0 &&
            m.positionSec === 24
        )
      ).toBe(true);
    });
  });
});
