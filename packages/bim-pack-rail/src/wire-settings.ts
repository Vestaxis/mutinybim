import { z } from "zod";
import { RAIL_PARAM } from "./ids";

// Only authoring may supply defaults. World-space paths alone cannot tell
// us contact height above the rail or stagger relative to a track axis.
export const wireSettings = z.object({
  contactHeightMm: z.number().finite().min(3500).max(7000),
  systemHeightMm: z.number().finite().min(600).max(2400),
  staggerMm: z.number().finite().min(0).max(600),
  maxStaggerMm: z.number().finite().min(50).max(500),
  minContactHeightMm: z.number().finite().positive(),
  maxContactHeightMm: z.number().finite().positive(),
  mastSpacingMm: z.number().finite().min(15_000).max(80_000),
});

type WireSettings = z.infer<typeof wireSettings>;
const keys = Object.keys(wireSettings.shape) as (keyof WireSettings)[];

export function wireParameters(wire: Partial<WireSettings>): Record<string, number> | null {
  const values: Record<string, number> = {};
  for (const key of keys) {
    const value = wire[key];
    if (value !== undefined) values[RAIL_PARAM[key]] = value;
  }
  return Object.keys(values).length ? values : null;
}

/** Absent settings permit length takeoff. Partial or invalid evidence stays linked. */
export function readWireSettings(properties: Readonly<Record<string, unknown>> | undefined): Partial<WireSettings> | null {
  if (!properties || !keys.some(key => RAIL_PARAM[key] in properties)) return {};
  const result = wireSettings.safeParse(Object.fromEntries(keys.map(key => [key, properties[RAIL_PARAM[key]]])));
  if (!result.success || result.data.minContactHeightMm > result.data.maxContactHeightMm) return null;
  return result.data;
}
