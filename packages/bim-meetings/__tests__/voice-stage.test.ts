/** @jest-environment jsdom */
import { IN_FULL, voiceStage } from "../src/voice-stage";
import { AudioStub } from "./audio-stub";

beforeEach(() => { AudioStub.all = []; Object.assign(globalThis, { AudioContext: AudioStub }); });
afterEach(() => { Reflect.deleteProperty(globalThis, "AudioContext"); });

const voice = {} as MediaStream;
/** What each ear gets from one channel, by the panner's own rule. */
function ears({ gain, panner }: { gain: { gain: { value: number } }; panner: { pan: { value: number } } }) {
  const angle = ((panner.pan.value + 1) * Math.PI) / 4;
  return { left: gain.gain.value * Math.cos(angle), right: gain.gain.value * Math.sin(angle) };
}

test("full volume from the middle is as loud as without it, and the louder ear is never turned up past it", () => {
  const stage = voiceStage(jest.fn());
  const placed = stage?.add(voice, IN_FULL);
  const [heard] = AudioStub.at(0).voices;
  if (!heard) throw new Error("no voice");
  expect(ears(heard).left).toBeCloseTo(1);
  expect(ears(heard).right).toBeCloseTo(1);
  for (const balance of [-0.8, -0.3, 0.5]) {
    placed?.move({ volume: 0.6, balance });
    const { left, right } = ears(heard);
    expect(Math.max(left, right)).toBeCloseTo(0.6);
    expect(Math.sign(right - left)).toBe(Math.sign(balance));
  }
  // Two channels in would be turned up on one side.
  expect(heard.gain).toMatchObject({ channelCount: 1, channelCountMode: "explicit" });
});

test("moves a voice gradually, and does nothing for someone standing still", () => {
  const stage = voiceStage(jest.fn());
  const placed = stage?.add(voice, { volume: 1, balance: 0 });
  const [heard] = AudioStub.at(0).voices;
  placed?.move({ volume: 1, balance: 0 });
  placed?.move({ volume: 1, balance: 0.001 });
  expect(heard?.gain.gain.eased).toBe(0);
  placed?.move({ volume: 0.5, balance: 0.4 });
  expect([heard?.gain.gain.eased, heard?.panner.pan.eased]).toEqual([1, 1]);
});

test("waits for the person when the browser holds sound back, and lets go of everything", () => {
  AudioStub.allowed = false;
  const changed = jest.fn();
  const stage = voiceStage(changed);
  const audio = AudioStub.at(0);
  expect(stage?.playing()).toBe(false);
  AudioStub.allowed = true;
  document.dispatchEvent(new Event("pointerdown"));
  expect(stage?.playing()).toBe(true);
  expect(changed).toHaveBeenCalledTimes(1);
  stage?.add(voice, IN_FULL).close();
  expect(audio.connected()).toBe(0);
  stage?.close();
  expect(audio.state).toBe("closed");
  audio.resumed = 0;
  document.dispatchEvent(new Event("pointerdown"));
  expect(audio.resumed).toBe(0);
  expect(changed).toHaveBeenCalledTimes(1);
});

test("a browser without Web Audio has no stage", () => {
  Reflect.deleteProperty(globalThis, "AudioContext");
  expect(voiceStage(jest.fn())).toBeNull();
});
