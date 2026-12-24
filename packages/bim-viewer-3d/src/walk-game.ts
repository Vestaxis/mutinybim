import * as THREE from "three";
import {
  bindWalkGame,
  DEFAULT_WALKER_BODY,
  DEFAULT_WALK_RADIUS_MM,
  WALK_LOCKED,
  WalkGamePlay,
  type BimElement,
  type RunPoint,
  type UseEvent,
  type WalkGame,
  type WalkGameEffect,
  type WalkGameStatus,
} from "@permitzip/bim-kernel";
import { kernelToScene, MM, sceneToKernel } from "./coords";
import type { Wardrobe } from "./walk-avatars";
import { WalkBeacon } from "./walk-beacon";
import { CarriedPart } from "./walk-carried";
import type { Held } from "./walk-grip";
import { type WalkPartUse, type WalkPlay, type WalkPlayHost, type WalkPrompt } from "./walk-play";
import { WalkSign } from "./walk-sign";
import { WalkSounds } from "./walk-sounds";
import { avatar, type WalkPose } from "./walk-together";

type Place = { readonly x: number; readonly y: number; readonly z: number };

/** How far off what a walker looks at a thing may be, metres. */
const AIM_M = 0.4;
/** Looking down at least this far sets down what a walker carries. */
const LOOKING_DOWN_RAD = -0.45;
/** Where an NPC holds a thing. */
const NPC_HOLDS_AT_M = 1.05;
const NPC_EYE_M = DEFAULT_WALKER_BODY.eyeHeightMm * MM;
/** Words at a place are over its floor, and an NPC's over their name. */
const SIGN_AT_M = 1.7;
const SPEECH_AT_M = 2.45;
/** Words said this near are also written on the screen. */
const HEARD_M = 12;
/** A sound at a place is gone this far off. */
const SOUND_REACH_M = 40;
/** What is on the screen at once. The oldest goes first. */
const MAX_SAID = 4;
const MAX_SIGNS = 16;

/** What a host shows about a play. Every word in it came from a saved game: draw it as text. */
export interface WalkGameView {
  readonly status: WalkGameStatus;
  /** The role this person plays; null while they only watch. */
  readonly role: string | null;
  /** The last thing that cost points, for a moment on the screen. */
  readonly lastPenalty: { readonly label: string; readonly points: number } | null;
  /** What the walker can hear said now, oldest first. `from` is the NPC who says it; null for the game itself. */
  readonly said: readonly { readonly key: number; readonly text: string; readonly from: string | null }[];
}

/** What a play needs from the walk it is played on. */
export interface WalkGameHost {
  readonly scene: THREE.Scene;
  readonly drawing: WalkPlayHost;
  readonly parts: WalkPlay;
  /** Hear what people use and what moves, once each. Returns what stops it. */
  hear(listener: (event: UseEvent) => void): () => void;
  readonly wardrobe?: Wardrobe | undefined;
  /** The model as it is now, by id. */
  elements(): Readonly<Record<string, BimElement>>;
  /** Put every part people used back where the model has it. */
  resetParts(): void;
  /** Put the walker's feet here in the scene. `yaw` null: facing as they are. */
  stand(feet: Place, yaw: number | null): void;
  /** Dress the walker as this part type; null for what they chose themselves. */
  dress(typeId: string | null): void;
}

export interface WalkGameControls {
  /** The game's names with nothing behind them in this model, in words. */
  readonly missing: readonly string[];
  /** Play from the beginning in this role, with NPCs in the others. Null watches them all. */
  begin(role: string | null): void;
  /** Leave the game and go on walking. */
  end(): void;
  dispose(): void;
}

/** Forward is -Z in the scene, which is north in the model. */
const yawTo = (heading: { readonly x: number; readonly y: number }) => Math.atan2(-heading.x, heading.y);
const yawOf = (turnDeg: number) => THREE.MathUtils.degToRad(turnDeg - 90);

/**
 * A saved game played on this screen. The rules are the kernel's
 * `WalkGamePlay`; this feeds it where the walker stands and what they use, and
 * draws the NPCs, the markers and the things people carry. It is one person's
 * own play: nobody else in the walk sees it, and it never edits the model.
 *
 * A frame costs the open objectives, the NPCs and what is being carried.
 */
export class WalkGameRun {
  readonly group = new THREE.Group();
  private play: WalkGamePlay | null = null;
  private role: string | null = null;
  private readonly npcs = new Map<string, ReturnType<typeof avatar>>();
  private readonly beacons: WalkBeacon[] = [];
  private readonly carried = new Map<string, CarriedPart>();
  private readonly feet = new Map<string, Place>();
  private readonly spare = new THREE.Vector3();
  private readonly toItem = new THREE.Vector3();
  private camera: THREE.Camera | null = null;
  private pose: WalkPose | null = null;
  private lastPenalty: WalkGameView["lastPenalty"] = null;
  private said: { readonly key: number; readonly text: string; readonly from: string | null; left: number }[] = [];
  private saidCount = 0;
  private signs: { readonly sign: WalkSign; readonly role: string | null }[] = [];
  private sounds: WalkSounds | null = null;
  private shownRevision = -1;
  private shownSecond = -1;
  private readonly drawing: WalkPlayHost;
  private readonly parts: WalkPlay;
  private readonly unhear: () => void;

  constructor(private readonly host: WalkGameHost, private readonly game: WalkGame, private readonly report: (view: WalkGameView | null) => void) {
    this.drawing = host.drawing;
    this.parts = host.parts;
    this.group.name = "Walk game";
    this.group.visible = false;
    host.scene.add(this.group);
    const { parts } = this;
    this.unhear = host.hear((event) => this.play?.heard(event, this.role));
    parts.allows = (id, useId) => !this.locked(id, useId, true);
  }

  missing(): readonly string[] {
    return bindWalkGame(this.game, this.host.elements()).missing;
  }

  begin(role: string | null): void {
    this.clear();
    this.host.resetParts();
    const mine = role === null ? undefined : this.game.roles.find((r) => r.id === role && !r.npc);
    this.role = mine?.id ?? null;
    const bound = bindWalkGame(this.game, this.host.elements());
    const play = new WalkGamePlay(this.game, bound, { people: mine ? [mine.id] : [], parts: this.parts.play });
    this.play = play;
    this.sounds = new WalkSounds();
    for (const r of this.game.roles) {
      const npc = play.npc(r.id);
      if (!npc) continue;
      const [x, y, z] = kernelToScene(npc.at.x, npc.at.y, npc.at.z);
      const body = avatar({
        id: `npc-${r.id}`, name: `NPC · ${r.name}`,
        pose: { x, y, z, yaw: yawTo(npc.heading), pitch: 0, eyeHeight: NPC_EYE_M, ...(r.avatar !== undefined ? { avatar: r.avatar } : {}) },
      }, 0, this.host.wardrobe);
      body.root.name = `${r.name} (NPC)`;
      this.npcs.set(r.id, body);
      this.group.add(body.root);
    }
    this.host.dress(mine?.avatar ?? null);
    const start = mine && bound.places.get(mine.start);
    if (mine && start) {
      // Facing the way the start says, or else the first thing to do.
      const first = play.marks(mine.id)[0]?.at;
      const ahead = first && Math.hypot(first.x - start.at.x, first.y - start.at.y) > 1 ? { x: first.x - start.at.x, y: first.y - start.at.y } : null;
      this.stand(start.at, start.faces ? yawOf(start.turnDeg ?? 0) : ahead && yawTo(ahead));
    }
    this.show();
  }

  private stand(at: RunPoint, yaw: number | null): void {
    const [x, y, z] = kernelToScene(at.x, at.y, at.z);
    this.host.stand({ x, y, z }, yaw);
  }

  /** Why the walker can't use a part now, in the game's words. Null when they can. */
  refusal(partId: string, interactionId: string): string | null {
    return this.role === null ? null : this.play?.refusal(this.role, partId, interactionId) ?? null;
  }

  /** Whether a lock keeps something from the walker's hand now. `tried`: they pressed the key, so say why. */
  locked(id: string, useId: string, tried: boolean): boolean {
    const refused = this.refusal(id, useId);
    if (refused !== null && tried) this.say(refused, null, 3);
    return refused !== null;
  }

  end(): void {
    if (!this.play) return;
    this.clear();
    this.host.resetParts();
    this.report(null);
  }

  /** Advance one frame. True while the game draws something that moves. */
  step(pose: WalkPose | null, camera: THREE.Camera, dt: number): boolean {
    this.camera = camera;
    this.pose = pose;
    const { play, role } = this;
    if (!play) return false;
    const was = play.playing();
    if (role !== null) {
      if (pose) this.feet.set(role, { ...sceneToKernel(pose), z: pose.y / MM });
      else this.feet.delete(role);
    }
    for (const effect of play.step(dt, this.feet)) this.draw(effect);
    const talking = this.said.length > 0 || this.signs.length > 0;
    if (this.hush(dt, camera)) this.shownSecond = -1;
    for (const [id, body] of this.npcs) this.pace(play, id, body, camera, dt);
    this.hold(play);
    this.mark(play, dt);
    if (play.revision() !== this.shownRevision || Math.floor(play.secondsPlayed()) !== this.shownSecond) this.show();
    return was || talking;
  }

  /** The prompt for a part the walker faces, saying so when a lock keeps it shut. */
  prompted(prompt: WalkPrompt | null): WalkPrompt | null {
    if (!prompt || !this.locked(prompt.partId, prompt.interactionId, false)) return prompt;
    const { text: _shown, ...rest } = prompt;
    return { ...rest, action: WALK_LOCKED };
  }

  /** What E would do with a thing people carry, before anything else the walker faces. Null leaves E to the parts and doors. */
  facing(): WalkPrompt | null {
    const { play, role, camera } = this;
    if (!play || role === null || !camera) return null;
    const holding = play.carriedBy(role);
    if (holding) {
      if (!play.wantedHere(role) && (this.pose?.pitch ?? 0) > LOOKING_DOWN_RAD) return null;
      return this.prompt(holding, "Set down", this.thing(holding.partId).center);
    }
    const near = play.reachable(role);
    if (!near) return null;
    const { center } = this.thing(near.partId);
    this.toItem.subVectors(center, camera.position);
    const depth = camera.getWorldDirection(this.spare).dot(this.toItem);
    if (depth <= 0 || this.toItem.addScaledVector(this.spare, -depth).length() > AIM_M) return null;
    return this.prompt(near, "Pick up", center);
  }

  /** Pick up or set down what `facing` says. Null when it says nothing. */
  use(): WalkPartUse | null {
    const { play, role } = this;
    const prompt = this.facing();
    if (!prompt || !play || role === null) return null;
    return (play.carriedBy(role) ? play.putDown(role) : play.pickUp(role)) ? { prompt, state: 0, local: true } : null;
  }

  /** What the walker's hands hold of what they carry, brought along to where they stand now. Null with nothing in them. */
  holding(pose: WalkPose | null): Held | null {
    const { play, role } = this;
    const carried = play && role !== null ? play.carriedBy(role) : null;
    return carried && pose && this.thing(carried.partId).carry(pose);
  }

  /** Whether someone carried this part off, so it is not where the model has it. */
  moved(id: string): boolean {
    return this.carried.get(id)?.away() ?? false;
  }

  /** The model was drawn again: hide the still copy of whatever is being carried or was set down somewhere new. */
  redraw(): void {
    for (const [id, before] of this.carried) {
      const away = before.away();
      const next = away ? new CarriedPart(this.drawing, id) : null;
      if (next?.drawn()) {
        next.follow(before, this.group);
        this.carried.set(id, next);
      } else {
        next?.dispose(false);
        this.carried.delete(id);
      }
      before.dispose(false);
    }
  }

  dispose(): void {
    this.clear();
    this.unhear();
    this.parts.allows = null;
    this.group.removeFromParent();
  }

  private clear(): void {
    this.play = null;
    this.role = null;
    this.feet.clear();
    this.lastPenalty = null;
    this.said = [];
    for (const { sign } of this.signs) sign.dispose();
    this.signs = [];
    this.sounds?.dispose();
    this.sounds = null;
    this.host.dress(null);
    for (const body of this.npcs.values()) body.dispose();
    this.npcs.clear();
    for (const beacon of this.beacons) beacon.dispose();
    this.beacons.length = 0;
    for (const thing of this.carried.values()) thing.dispose(true);
    this.carried.clear();
  }

  private show(): void {
    const { play } = this;
    if (!play) return;
    this.shownRevision = play.revision();
    this.shownSecond = Math.floor(play.secondsPlayed());
    this.report({ status: play.status(), role: this.role, lastPenalty: this.lastPenalty, said: this.said.map(({ key, text, from }) => ({ key, text, from })) });
  }

  private say(text: string, from: string | null, seconds: number): void {
    this.said = [...this.said, { key: ++this.saidCount, text, from, left: seconds }].slice(-MAX_SAID);
    this.shownSecond = -1;
  }

  /** Let words go when their time is up. True when what is on the screen changed. */
  private hush(dt: number, camera: THREE.Camera): boolean {
    const before = this.said.length;
    for (const line of this.said) line.left -= dt;
    this.said = this.said.filter((line) => line.left > 0);
    this.signs = this.signs.filter(({ sign, role }) => {
      const body = role === null ? undefined : this.npcs.get(role)?.root.position;
      if (body) sign.root.position.set(body.x, body.y + SPEECH_AT_M, body.z);
      const up = sign.step(dt, camera);
      if (!up) sign.dispose();
      return up;
    });
    return this.said.length !== before;
  }

  /** How far the walker's eyes are from a place in the scene. */
  private away(at: Place): number {
    return this.camera ? this.camera.position.distanceTo(this.spare.set(at.x, at.y, at.z)) : 0;
  }

  private speak(effect: Extract<WalkGameEffect, { type: "say" }>): void {
    const speaker = effect.role === undefined ? undefined : this.npcs.get(effect.role);
    const at = effect.at ? kernelToScene(effect.at.x, effect.at.y, effect.at.z) : null;
    const where = at ? { x: at[0], y: at[1] + SIGN_AT_M, z: at[2] } : speaker ? speaker.root.position : null;
    if (where) {
      const sign = new WalkSign(effect.text, effect.seconds);
      sign.root.position.set(where.x, where.y, where.z);
      this.group.add(sign.root);
      this.signs.push({ sign, role: speaker && !at ? effect.role ?? null : null });
      if (this.signs.length > MAX_SIGNS) this.signs.shift()?.sign.dispose();
      if (this.away(where) > HEARD_M) return;
    }
    this.say(effect.text, speaker ? this.game.roles.find((r) => r.id === effect.role)?.name ?? null : null, effect.seconds);
  }

  private draw(effect: WalkGameEffect): void {
    switch (effect.type) {
      case "say":
        this.speak(effect);
        return;
      case "sound": {
        const at = effect.at && kernelToScene(effect.at.x, effect.at.y, effect.at.z);
        this.sounds?.play(effect.sound, at ? Math.max(0, 1 - this.away({ x: at[0], y: at[1], z: at[2] }) / SOUND_REACH_M) : 1);
        return;
      }
      case "move":
        if (effect.role === this.role) this.stand(effect.at, effect.turnDeg === undefined ? null : yawOf(effect.turnDeg));
        return;
      case "pick":
        this.thing(effect.partId).lift(this.group, this.yawOf(effect.role));
        return;
      case "drop": {
        const [x, y, z] = kernelToScene(effect.at.x, effect.at.y, effect.at.z);
        this.thing(effect.partId).put(x, y, z);
        return;
      }
      case "penalty": {
        const spec = this.game.penalties?.find((p) => p.id === effect.penaltyId);
        this.lastPenalty = spec ? { label: spec.label, points: effect.points } : null;
        return;
      }
      default:
    }
  }

  private thing(partId: string): CarriedPart {
    let thing = this.carried.get(partId);
    if (!thing) this.carried.set(partId, (thing = new CarriedPart(this.drawing, partId)));
    return thing;
  }

  private prompt(thing: { readonly partId: string; readonly name: string }, action: string, at: THREE.Vector3): WalkPrompt {
    return { partId: thing.partId, interactionId: "carry", name: thing.name, action, at: at.clone() };
  }

  private yawOf(role: string): number {
    return role === this.role ? this.pose?.yaw ?? 0 : this.npcs.get(role)?.root.rotation.y ?? 0;
  }

  private pace(play: WalkGamePlay, id: string, body: ReturnType<typeof avatar>, camera: THREE.Camera, dt: number): void {
    const npc = play.npc(id);
    if (npc) {
      const [x, y, z] = kernelToScene(npc.at.x, npc.at.y, npc.at.z);
      body.target = { ...body.target, x, y, z, yaw: yawTo(npc.heading) };
    }
    body.step(dt, camera);
  }

  /** What NPCs hold goes with them. The walker's goes with their hands. */
  private hold(play: WalkGamePlay): void {
    for (const [id, { root }] of this.npcs) {
      const partId = play.npc(id)?.carrying;
      if (!partId) continue;
      const thing = this.thing(partId);
      const ahead = .5 + Math.max(thing.size.x, thing.size.z) / 2;
      const { x, y, z } = root.position;
      const yaw = root.rotation.y;
      thing.put(x - Math.sin(yaw) * ahead, y + NPC_HOLDS_AT_M, z - Math.cos(yaw) * ahead, yaw);
    }
    this.holding(this.pose);
  }

  /** A marker on each thing the walker can do now: on the thing to fetch until they have it, then on where it goes. */
  private mark(play: WalkGamePlay, dt: number): void {
    const { role } = this;
    if (role === null) return;
    let used = 0;
    for (const { at, radiusMm, sizeMm } of play.marks(role)) {
      let beacon = this.beacons[used];
      if (!beacon) {
        beacon = new WalkBeacon(DEFAULT_WALK_RADIUS_MM);
        this.beacons.push(beacon);
        this.group.add(beacon.group);
      }
      used++;
      beacon.size(sizeMm ? Math.min(sizeMm.x, sizeMm.y) / 2 : radiusMm ?? DEFAULT_WALK_RADIUS_MM);
      beacon.group.position.set(...kernelToScene(at.x, at.y, at.z));
      beacon.step(dt, 1.35);
    }
    this.beacons.forEach((beacon, i) => { beacon.group.visible = i < used; });
  }
}
