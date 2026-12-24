import type { WalkRule } from "./game";
import { walkWordRow, type WalkHappening, type WalkNow } from "./word-point";
import { inRange, isKnownWord, WALK_WORDS, type WalkDo, type WalkIf, type WalkWhen } from "./words";

/** A rule that goes off more often than this in one chain of events is going round in a circle. */
export const WALK_RULE_MAX_PER_CHAIN = 16;
/** Every rule's firings in one chain together, which bounds the work one event can ask for. */
export const WALK_RULES_MAX_PER_CHAIN = 512;
/** Rules waiting out their `afterSeconds` at once. */
const MAX_WAITING = 256;
const NO_TIME = 1e-9;

/** An add-on's function that throws says no: a game goes on without it. */
function safely<T>(run: () => T, otherwise: T): T {
  try {
    return run();
  } catch {
    return otherwise;
  }
}

const same = (wanted: unknown, is: unknown) => wanted === undefined || wanted === is;

/** Whether this is what the word waits for. */
export function walkHappened(when: WalkWhen, event: WalkHappening, now: WalkNow): boolean {
  if (!isKnownWord("when", when)) {
    const row = walkWordRow("when", when.kind);
    return row !== null && safely(() => row.happens(when, event, now), false);
  }
  if (when.kind !== event.kind) return false;
  switch (when.kind) {
    case "begin":
      return true;
    case "used":
    case "state":
      return when.part === event.part && same(when.interaction, event.interaction) && same(when.state, event.state) && same("role" in when ? when.role : undefined, event.role);
    case "reading":
      return when.part === event.part && when.interaction === event.interaction && event.value !== undefined && inRange(when, event.value);
    case "enter":
    case "leave":
      return when.place === event.place && same(when.role, event.role);
    case "timer":
      return when.seconds === event.seconds && Boolean(when.every) === Boolean(event.every);
    case "counter":
      return when.counter === event.counter && inRange(when, event.value ?? NaN) && !inRange(when, event.before ?? NaN);
    case "pick":
      return when.part === event.part && same(when.role, event.role);
    case "drop":
      return when.part === event.part && same(when.role, event.role) && (when.place === undefined || (event.at !== undefined && now.covers(when.place, event.at) === true));
    case "done":
      return when.objective === event.objective;
  }
}

/** Undefined when it asks about something the game doesn't have. */
function reads(cond: WalkIf, event: WalkHappening, now: WalkNow): boolean | undefined {
  if (!isKnownWord("if", cond)) {
    const row = walkWordRow("if", cond.kind);
    return row ? safely(() => row.holds(cond, now, event), undefined) : undefined;
  }
  switch (cond.kind) {
    case "counter": {
      const value = now.counter(cond.counter);
      return value === undefined ? undefined : inRange(cond, value);
    }
    case "state": {
      const state = now.state(cond.part, cond.interaction);
      return state === undefined ? undefined : state === cond.state;
    }
    case "reading": {
      const value = now.reading(cond.part, cond.interaction);
      return value === undefined ? undefined : inRange(cond, value);
    }
    case "holds":
      return now.holds(cond.part, cond.role ?? event.role);
    case "role":
      return cond.role === event.role;
    case "inside":
      return now.inside(cond.place, cond.role ?? event.role);
    case "done":
      return now.done(cond.objective);
  }
}

/** Whether every condition holds. One that can't be read never does, whichever way round it is put. */
export function walkHolds(conditions: readonly WalkIf[] | undefined, event: WalkHappening, now: WalkNow): boolean {
  return (conditions ?? []).every((cond) => {
    const is = reads(cond, event, now);
    return is !== undefined && is !== (cond.not === true);
  });
}

/** The kernel's own actions a word stands for. */
export function walkActions(word: WalkDo, event: WalkHappening, now: WalkNow): readonly Extract<WalkDo, { kind: "set" | "count" | "say" | "sound" | "move" | "end" }>[] {
  if (isKnownWord("do", word)) return [word];
  const row = walkWordRow("do", word.kind);
  return row ? safely(() => row.does(word, now, event).slice(0, 8).filter((w) => isKnownWord("do", w)), []) : [];
}

interface Kept {
  readonly spec: WalkRule;
  fired: number;
  inChain: number;
  stopped: boolean;
}

/**
 * A game's rules in one play: which to try when something happens, which are
 * waiting, and which went round in a circle. It carries nothing out; the play
 * does what `happened` and `due` hand it.
 */
export class WalkRules {
  private readonly rules: readonly Kept[];
  /** Rules by the kinds that can set them off, in list order. A rule with an add-on's word is tried on everything. */
  private readonly byKind: ReadonlyMap<string, readonly Kept[]>;
  private readonly waiting: { readonly rule: Kept; readonly event: WalkHappening; readonly at: number }[] = [];
  private inChain = 0;

  constructor(rules: readonly WalkRule[], private readonly now: WalkNow) {
    this.rules = rules.map((spec) => ({ spec, fired: 0, inChain: 0, stopped: false }));
    this.byKind = new Map(Object.keys(WALK_WORDS.when).map((kind) => [kind, this.rules.filter(({ spec }) => spec.when.some((w) => w.kind === kind || !isKnownWord("when", w)))]));
  }

  /** A new chain: something happened that no rule caused. */
  chain(): void {
    this.inChain = 0;
    for (const rule of this.rules) rule.inChain = 0;
  }

  /** What to do about this, now. A rule that waits is kept for `due`. */
  *happened(event: WalkHappening, at: number): Generator<WalkDo> {
    for (const rule of this.byKind.get(event.kind) ?? []) {
      if (rule.stopped || !rule.spec.when.some((w) => walkHappened(w, event, this.now))) continue;
      if (rule.spec.afterSeconds !== undefined) {
        if (this.waiting.length < MAX_WAITING) this.waiting.push({ rule, event, at: at + rule.spec.afterSeconds });
        else rule.stopped = true;
      } else yield* this.fire(rule, event);
    }
  }

  /** When the next waiting rule is due. */
  next(): number {
    let at = Infinity;
    for (const w of this.waiting) at = Math.min(at, w.at);
    return at;
  }

  /** What the rules that have waited long enough do, the longest wait over first. */
  *due(at: number): Generator<{ readonly event: WalkHappening; readonly word: WalkDo }> {
    const over = this.waiting.filter((w) => w.at <= at + NO_TIME).sort((a, b) => a.at - b.at);
    if (over.length === 0) return;
    const still = this.waiting.filter((w) => w.at > at + NO_TIME);
    this.waiting.splice(0, this.waiting.length, ...still);
    for (const { rule, event } of over) for (const word of this.fire(rule, event)) yield { event, word };
  }

  report(): readonly { readonly id: string; readonly fired: number; readonly stopped: boolean }[] {
    return this.rules.map(({ spec, fired, stopped }) => ({ id: spec.id, fired, stopped }));
  }

  private *fire(rule: Kept, event: WalkHappening): Generator<WalkDo> {
    if (rule.stopped || (rule.spec.times !== undefined && rule.fired >= rule.spec.times) || !walkHolds(rule.spec.if, event, this.now)) return;
    if (rule.inChain >= WALK_RULE_MAX_PER_CHAIN || this.inChain >= WALK_RULES_MAX_PER_CHAIN) {
      rule.stopped = true;
      return;
    }
    rule.inChain++;
    this.inChain++;
    rule.fired++;
    yield* rule.spec.do;
  }
}
