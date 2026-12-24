class Param {
  value = 0;
  eased = 0;
  setTargetAtTime(value: number) {
    this.value = value;
    this.eased++;
  }
}
class Node {
  connected = false;
  readonly gain = new Param();
  readonly pan = new Param();
  channelCount = 2;
  channelCountMode = "max";
  connect(next: unknown) {
    this.connected = true;
    return next;
  }
  disconnect() {
    this.connected = false;
  }
}

/** Web Audio, as far as a voice in a meeting uses it. */
export class AudioStub {
  static all: AudioStub[] = [];
  /** False: the browser wants the person to do something first. */
  static allowed = true;
  static at(index: number): AudioStub {
    const found = AudioStub.all[index];
    if (!found) throw new Error(`no audio ${index}`);
    return found;
  }
  state = "suspended";
  resumed = 0;
  currentTime = 0;
  readonly destination = {};
  onstatechange: (() => void) | null = null;
  readonly voices: { readonly stream: unknown; readonly source: Node; readonly gain: Node; readonly panner: Node }[] = [];
  private readonly nodes: Node[] = [];
  constructor() {
    AudioStub.all.push(this);
  }
  private node() {
    const made = new Node();
    this.nodes.push(made);
    return made;
  }
  createMediaStreamSource(stream: unknown) {
    const [source, gain, panner] = [this.node(), this.node(), this.node()];
    this.voices.push({ stream, source, gain, panner });
    return source;
  }
  createGain() {
    return this.latest().gain;
  }
  createStereoPanner() {
    return this.latest().panner;
  }
  private latest() {
    const voice = this.voices.at(-1);
    if (!voice) throw new Error("no voice yet");
    return voice;
  }
  connected() {
    return this.nodes.filter((node) => node.connected).length;
  }
  resume() {
    this.resumed++;
    if (AudioStub.allowed) this.become("running");
    return Promise.resolve();
  }
  become(state: string) {
    if (this.state === state) return;
    this.state = state;
    this.onstatechange?.();
  }
  close() {
    this.state = "closed";
    return Promise.resolve();
  }
}
