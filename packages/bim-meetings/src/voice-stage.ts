/** How a voice reaches this person: `volume` is 0 to 1, `balance` -1 (left) to 1 (right). */
export interface VoicePlace {
  readonly volume: number;
  readonly balance: number;
}

/** Full volume from the middle: someone who has no place. */
export const IN_FULL: VoicePlace = { volume: 1, balance: 0 };

/** How quickly a voice moves to its new place. Long enough to hide the steps between updates. */
const EASE_S = 0.1;
/** A smaller move than this can't be heard. */
const SAME = 0.002;

export type VoiceStage = NonNullable<ReturnType<typeof voiceStage>>;

/**
 * Plays voices from the left or right, nearer or further. `changed` runs when
 * the browser starts or stops playing it. Null in a browser that can't.
 */
export function voiceStage(changed: () => void) {
  if (typeof AudioContext === "undefined") return null;
  let audio: AudioContext;
  try {
    audio = new AudioContext();
  } catch {
    // A browser at its audio context limit can still play the ordinary audio elements.
    return null;
  }
  // A browser may hold sound back until the person does something, and a phone takes it away for a call.
  const wake = () => { if (audio.state !== "running") audio.resume().catch(() => undefined); };
  const gestures = ["pointerdown", "keydown"] as const;
  for (const gesture of gestures) document.addEventListener(gesture, wake, true);
  audio.onstatechange = changed;
  wake();
  return {
    playing: () => audio.state === "running",
    add(voice: MediaStream, first: VoicePlace) {
      const source = audio.createMediaStreamSource(voice);
      const gain = audio.createGain();
      // One channel in, so the side comes only from the panner.
      gain.channelCount = 1;
      gain.channelCountMode = "explicit";
      const panner = audio.createStereoPanner();
      source.connect(gain).connect(panner).connect(audio.destination);
      let at = first;
      gain.gain.value = gainOf(first);
      panner.pan.value = first.balance;
      return {
        move(next: VoicePlace) {
          if (Math.abs(next.volume - at.volume) < SAME && Math.abs(next.balance - at.balance) < SAME) return;
          at = next;
          gain.gain.setTargetAtTime(gainOf(next), audio.currentTime, EASE_S);
          panner.pan.setTargetAtTime(next.balance, audio.currentTime, EASE_S);
        },
        close() {
          for (const node of [source, gain, panner]) node.disconnect();
        },
      };
    },
    close() {
      audio.onstatechange = null;
      for (const gesture of gestures) document.removeEventListener(gesture, wake, true);
      audio.close().catch(() => undefined);
    },
  };
}

/** The panner turns both ears down as it nears the middle. This puts the louder ear back at `volume`, so full is as loud as without it. */
function gainOf({ volume, balance }: VoicePlace): number {
  return volume / Math.cos(((1 - Math.abs(balance)) * Math.PI) / 4);
}
