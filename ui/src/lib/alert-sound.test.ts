import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { alertSoundKind, createSoundGate, decodeDataUrl, normalizeAlertSounds, playAlertSound, previewAlertSound, updateAlertSound } from "./alert-sound";

describe("createSoundGate", () => {
  it("drops a second sound inside the burst window and the same kind for longer", () => {
    const allow = createSoundGate();
    expect(allow("finished", 10_000)).toBe(true);
    expect(allow("ask", 10_500)).toBe(false);
    expect(allow("ask", 11_300)).toBe(true);
    expect(allow("finished", 13_000)).toBe(false);
    expect(allow("finished", 14_100)).toBe(true);
  });
});

describe("normalizeAlertSounds", () => {
  it("starts both on and clamps a bad volume", () => {
    const sounds = normalizeAlertSounds({ ask: { volume: 9, custom: { name: "x", dataUrl: "javascript:1" } } });
    expect(sounds.finished).toEqual({ on: true, volume: 0.6, custom: null });
    expect(sounds.ask).toEqual({ on: true, volume: 1, custom: null });
  });
});

describe("alertSoundKind", () => {
  it("maps finished and asks, and nothing else", () => {
    expect(alertSoundKind("notify.finished")).toBe("finished");
    expect(alertSoundKind("notify.question")).toBe("ask");
    expect(alertSoundKind("notify.permission")).toBe("ask");
    expect(alertSoundKind("notify.crashed")).toBeNull();
  });
});

describe("decodeDataUrl", () => {
  it("decodes a base64 WAV data URL", () => {
    const bytes = new Uint8Array(decodeDataUrl(`data:audio/wav;base64,${btoa("RIFF\u0000ÿ\u0080WAVE")}`));
    expect(Array.from(bytes)).toEqual([0x52, 0x49, 0x46, 0x46, 0, 0xff, 0x80, 0x57, 0x41, 0x56, 0x45]);
  });

  it("decodes a percent-encoded data URL, including non-UTF-8 bytes", () => {
    const bytes = new Uint8Array(decodeDataUrl("data:audio/wav,RIFF%00%FF%80%20ab"));
    expect(Array.from(bytes)).toEqual([0x52, 0x49, 0x46, 0x46, 0, 0xff, 0x80, 0x20, 0x61, 0x62]);
  });

  it("rejects malformed data URLs", () => {
    expect(() => decodeDataUrl("https://example.com/a.wav")).toThrow("Not a data URL");
    expect(() => decodeDataUrl("data:audio/wav;base64")).toThrow("Not a data URL");
    expect(() => decodeDataUrl("data:audio/wav;base64,@@@")).toThrow("malformed");
    expect(() => decodeDataUrl("data:audio/wav,%ZZ")).toThrow("malformed");
  });
});

describe("custom sound playback", () => {
  const started: string[] = [];
  const decodeAudioData = vi.fn();
  const fetchSpy = vi.fn();
  const resumeSpy = vi.fn(async () => {});

  beforeEach(() => {
    started.length = 0;
    resumeSpy.mockReset();
    resumeSpy.mockResolvedValue(undefined);
    decodeAudioData.mockReset();
    fetchSpy.mockReset();
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubGlobal("AudioContext", class {
      currentTime = 0;
      destination = {};
      resume = resumeSpy;
      decodeAudioData = decodeAudioData;
      createBufferSource = () => ({ connect: (node: unknown) => node, start: () => started.push("custom") });
      createGain = () => ({ gain: { value: 1, setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect: (node: unknown) => node });
      createOscillator = () => ({ frequency: {}, connect: (node: unknown) => node, start: () => started.push("builtin"), stop() {} });
    });
    updateAlertSound("finished", { custom: { name: "a.wav", dataUrl: `data:audio/wav;base64,${btoa("RIFFxxxx")}` } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("plays a custom file without calling fetch", async () => {
    decodeAudioData.mockResolvedValue({});
    expect(await previewAlertSound("finished")).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(started).toEqual(["custom"]);
    expect(new Uint8Array(decodeAudioData.mock.calls[0]?.[0])).toEqual(new TextEncoder().encode("RIFFxxxx"));
  });

  it("reports a damaged file from the preview instead of playing the built-in sound", async () => {
    decodeAudioData.mockRejectedValue(new Error("bad audio"));
    expect(await previewAlertSound("finished")).toBe(false);
    expect(started).toEqual([]);
  });

  it("reports a preview as failed when audio output cannot start, and keeps a real alert quiet", async () => {
    resumeSpy.mockRejectedValue(new Error("no audio output"));
    vi.spyOn(Date, "now").mockReturnValue(1_000_000); // far from the real clock, so the shared sound gate lets it through
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await previewAlertSound("finished")).toBe(false);
    expect(() => playAlertSound("ask")).not.toThrow();
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    expect(started).toEqual([]);
  });

  it("falls back to the built-in sound for a real alert and logs it", async () => {
    decodeAudioData.mockRejectedValue(new Error("bad audio"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    playAlertSound("finished");
    await vi.waitFor(() => expect(started).toContain("builtin"));
    expect(warn).toHaveBeenCalled();
  });
});
