// SPDX-License-Identifier: Apache-2.0
/**
 * How lamps light the room they hang in: how far one reaches, how strong it may
 * be, and the light the room's own surfaces give back.
 */
import { Color } from "three";
import { FLICKER_GROUPS } from "./walk-light";

/** What one lamp needs to say about itself, in scene metres. */
export interface RoomLamp {
  readonly pos: readonly [number, number, number];
  /** Height above the floor it lights. */
  readonly mountM: number;
  readonly intensity: number;
  readonly colorHex: number;
  /** How far its color passes for white (`lampWhiteness`). */
  readonly whiteness: number;
  /** Which lamps it flickers with. */
  readonly group: number;
}

/** The ceiling height the interior lamp limits were set for. */
const USUAL_MOUNT_M = 3;
/** Matches the falloff the lamps' spotlights use. */
export const LAMP_DECAY = 1.4;

/** Less light than this on a surface no longer shows, in the units of a lamp's intensity. */
const FADED = 0.35;
/** A lamp's light is let go this many of its heights away, so it stays in its own room and storey. */
const REACH_IN_HEIGHTS = 1.65;

/** How far a lamp's light goes: as far as it is strong enough to show, and no farther than its room. */
export function lampReachM(intensity: number, mountM: number): number {
  return Math.min((intensity / FADED) ** (1 / LAMP_DECAY), mountM * REACH_IN_HEIGHTS);
}

/**
 * How much stronger a lamp may be for hanging higher, never less than 1. The
 * limit is on how bright the floor gets, and a high lamp is a strong one.
 */
export function lampHeadroom(mountM: number, decay = LAMP_DECAY): number {
  return Math.max(1, mountM / USUAL_MOUNT_M) ** decay;
}

/** Lamps by where they are on plan, in any one unit, to ask which are near without going through them all. */
export class LampGrid<T> {
  private readonly cells = new Map<string, { readonly x: number; readonly z: number; readonly lamp: T }[]>();

  constructor(private readonly cell: number) {}

  add(x: number, z: number, lamp: T): void {
    const key = `${Math.floor(x / this.cell)},${Math.floor(z / this.cell)}`;
    const cell = this.cells.get(key);
    if (cell) cell.push({ x, z, lamp });
    else this.cells.set(key, [{ x, z, lamp }]);
  }

  /** Visits each lamp within `radius` on plan. Grows with the lamps that near, not with the model. */
  near(x: number, z: number, radius: number, visit: (lamp: T, distance: number) => void): void {
    const { cell } = this;
    for (let cx = Math.floor((x - radius) / cell); cx <= Math.floor((x + radius) / cell); cx++) {
      for (let cz = Math.floor((z - radius) / cell); cz <= Math.floor((z + radius) / cell); cz++) {
        for (const at of this.cells.get(`${cx},${cz}`) ?? []) {
          const d = Math.hypot(at.x - x, at.z - z);
          if (d <= radius) visit(at.lamp, d);
        }
      }
    }
  }
}

/** A lamp lights the air round someone this many times its height away. */
const ROOM_SPAN = 3;
const ROOM_SPAN_MAX_M = 30;
/**
 * What a room gives back for each unit of light its lamps put on the floor under
 * them: about a quarter of the light on the floor as a whole, as pale rooms do.
 */
const GIVEN_BACK = 0.07;
/** However many lamps there are, a room gives back less than this. The exposure is fixed, where an eye would adapt. */
const GIVEN_BACK_MOST = 2;
/** How much of all tint goes from what is given back outdoors, where eyes aren't used to the lamps. */
const PLAIN_OUTDOORS = 0.6;
/** What a room gives back, as a share of all the light on its floor. */
const OF_ALL = 0.25;

/**
 * The lamps round someone, summed up where they stand. Going through them again
 * is only needed once they have moved: a flicker, or eyes getting used to a
 * color, costs the same however many lamps there are.
 */
export class LampsNear {
  /** For each group that flickers together, what a room gives back of its white lamps and of its colored ones. */
  private readonly groups = Array.from({ length: FLICKER_GROUPS }, () => ({ white: new Color(), colored: new Color() }));
  private readonly scratch = new Color();

  /** Every lamp near `eye` on its own storey, less the farther off. It fades in and out as they walk, and doesn't change as they turn round. */
  gather(lamps: LampGrid<RoomLamp>, eye: { readonly x: number; readonly y: number; readonly z: number }): void {
    for (const { white, colored } of this.groups) {
      white.setRGB(0, 0, 0);
      colored.setRGB(0, 0, 0);
    }
    lamps.near(eye.x, eye.z, ROOM_SPAN_MAX_M, (lamp, away) => {
      const span = Math.min(ROOM_SPAN_MAX_M, lamp.mountM * ROOM_SPAN);
      if (away >= span) return;
      // On the storey the lamp lights, fading over a metre above it and below its floor.
      const over = eye.y - lamp.pos[1], under = lamp.pos[1] - lamp.mountM - eye.y;
      const storey = 1 - Math.min(1, Math.max(0, over, under));
      const group = this.groups[lamp.group];
      if (storey === 0 || !group) return;
      const near = (1 - (away / span) ** 2) ** 2;
      const light = lamp.intensity * lamp.mountM ** -LAMP_DECAY * near * storey * GIVEN_BACK;
      group.white.add(this.scratch.setHex(lamp.colorHex).multiplyScalar(light * lamp.whiteness));
      group.colored.add(this.scratch.setHex(lamp.colorHex).multiplyScalar(light * (1 - lamp.whiteness)));
    });
  }

  /** The light the white ones throw on the floor here while none of them flickers, written to `out`. */
  whites(out: Color): Color {
    out.setRGB(0, 0, 0);
    for (const { white } of this.groups) out.add(white);
    return out.multiplyScalar(1 / OF_ALL);
  }

  /**
   * The light the room gives back of them, written to `out`: each group lit as far as `levelOf` says, white ones as `seen`
   * by eyes used to them. `outdoors` from 0 to 1: there it is nearer to grey, so warm lamps don't turn the ground orange.
   */
  givenBack(levelOf: (group: number) => number, seen: Color, outdoors: number, out: Color): Color {
    out.setRGB(0, 0, 0);
    for (const [i, { white, colored }] of this.groups.entries()) {
      out.add(this.scratch.copy(white).multiply(seen).add(colored).multiplyScalar(levelOf(i)));
    }
    const grey = 0.2126 * out.r + 0.7152 * out.g + 0.0722 * out.b;
    out.lerp(this.scratch.setRGB(grey, grey, grey), PLAIN_OUTDOORS * outdoors);
    return out.multiplyScalar(1 / (1 + Math.max(out.r, out.g, out.b) / GIVEN_BACK_MOST));
  }
}
