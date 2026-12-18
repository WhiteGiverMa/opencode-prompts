/**
 * Owned-region markers inside a role's system prompt.
 *
 * A managed role's system is seeded as BEGIN + rendered body + END. The
 * context renderer replaces exactly the body between one complete pair of
 * markers, preserving prefixes, suffixes and every other system part.
 * Duplicated, reordered or altered markers fail instead of degrading; a system
 * with no marker at all is reported as `missing` so a restarted process can
 * re-seed the role before using this request.
 */
import { AdapterError } from './failure.ts';

export interface SystemPartLike {
  text: string;
}

const MARKER_ROOT = '<<<opencode-prompts';

export function beginMarker(generation: string, agentID: string): string {
  return `${MARKER_ROOT}|g=${generation}|agent=${agentID}|begin>>>`;
}

export function endMarker(generation: string, agentID: string): string {
  return `${MARKER_ROOT}|g=${generation}|agent=${agentID}|end>>>`;
}

export function wrapSeed(generation: string, agentID: string, body: string): string {
  return `${beginMarker(generation, agentID)}\n${body}\n${endMarker(generation, agentID)}`;
}

export function hasMarkerNamespace(system: string | undefined): boolean {
  return system !== undefined && system.includes(`${MARKER_ROOT}|`);
}

/** Number of owned marker tokens, valid or not, in one system text. */
export function markerNamespaceCount(system: string): number {
  return occurrences(system, `${MARKER_ROOT}|`);
}

/** True when the system text carries exactly one complete owned region for this generation. */
export function hasOwnedRegion(system: string | undefined, generation: string, agentID: string): boolean {
  if (system === undefined) return false;
  const begin = beginMarker(generation, agentID);
  const end = endMarker(generation, agentID);
  const beginAt = system.indexOf(begin);
  const endAt = system.indexOf(end);
  return (
    markerNamespaceCount(system) === 2 &&
    beginAt !== -1 &&
    endAt > beginAt &&
    occurrences(system, begin) === 1 &&
    occurrences(system, end) === 1
  );
}

export type RegionReplacement = 'replaced' | 'missing';

export type OwnedRegionState = 'current' | 'stale' | 'none' | 'foreign';

const MARKER_LINE = /^[ \t]*<<<opencode-prompts\|g=[^|\r\n]*\|agent=[^|\r\n]*\|(?:begin|end)>>>[ \t]*\r?$/;

/**
 * Removes owned-region marker lines from every system part in place.
 *
 * The markers are an internal ownership protocol between this runtime and the
 * host registry: the model never needs to see them. Context rendering strips
 * them after the authoritative body has been written, so the request carries
 * the pure rendered prompt while the role's registered system keeps its seed
 * for the next request.
 */
export function stripManagedMarkers(system: SystemPartLike[]): void {
  for (let index = 0; index < system.length; index += 1) {
    const part = system[index];
    if (part === undefined || !part.text.includes(MARKER_ROOT)) continue;
    const kept = part.text.split('\n').filter((line) => !MARKER_LINE.test(line));
    let text = kept.join('\n');
    if (text.includes(MARKER_ROOT)) {
      text = text.replace(/<<<opencode-prompts\|g=[^|\r\n]*\|agent=[^|\r\n]*\|(?:begin|end)>>>/g, '');
    }
    system[index] = { ...part, text };
  }
}

/**
 * Extracts the owned body from one wrapped seed. The seed format is fixed by
 * `wrapSeed`, so the first and last newline are the protocol boundaries and the
 * body itself is returned byte for byte.
 */
export function ownedSeedBody(seed: string | undefined): string | undefined {
  if (seed === undefined) return undefined;
  const match =
    /^<<<opencode-prompts\|g=[^|\r\n]*\|agent=[^|\r\n]*\|begin>>>\r?\n([\s\S]*?)\r?\n<<<opencode-prompts\|g=[^|\r\n]*\|agent=[^|\r\n]*\|end>>>$/.exec(
      seed,
    );
  return match?.[1];
}

/**
 * Fallback for a system that was already stripped by an earlier request and is
 * reused verbatim by the host. When the previous rendered body is present
 * exactly once, it is the owned region and can be refreshed without markers.
 */
export function replacePlainOwnedRegion(
  system: SystemPartLike[],
  previousBody: string | undefined,
  body: string,
): RegionReplacement {
  if (previousBody === undefined || previousBody.length === 0) return 'missing';
  const location = locateText(system, previousBody);
  if (location !== undefined) {
    const part = system[location.index];
    if (part === undefined) return 'missing';
    system[location.index] = {
      ...part,
      text: `${part.text.slice(0, location.at)}${body}${part.text.slice(location.at + previousBody.length)}`,
    };
    return 'replaced';
  }
  return body.length === 0 || locateText(system, body) === undefined ? 'missing' : 'replaced';
}

function locateText(system: SystemPartLike[], search: string): { index: number; at: number } | undefined {
  let found: { index: number; at: number } | undefined;
  for (let index = 0; index < system.length; index += 1) {
    const part = system[index];
    if (part === undefined) continue;
    const at = part.text.indexOf(search);
    if (at === -1) continue;
    if (part.text.indexOf(search, at + 1) !== -1 || found !== undefined) return undefined;
    found = { index, at };
  }
  return found;
}

/**
 * Classifies a role system without mutating it. `stale` means exactly one
 * complete marker pair for this agent exists under another generation: the
 * host kept a seed from a previous plugin generation across a hot reload.
 * Foreign or malformed marker content stays fail-closed.
 */
export function classifyOwnedRegion(
  system: string | undefined,
  generation: string,
  agentID: string,
): OwnedRegionState {
  if (system === undefined) return 'none';
  const namespace = markerNamespaceCount(system);
  if (namespace === 0) return 'none';
  if (hasOwnedRegion(system, generation, agentID)) return 'current';
  if (namespace === 2 && scanAgentMarkers(system, agentID) !== undefined) return 'stale';
  return 'foreign';
}

/**
 * Replaces a complete owned region left by a previous plugin generation. The
 * marker namespace proves the region belongs to this plugin and the embedded
 * agent proves the role; the generation is internal. This lets a hot-reloaded
 * runtime take over without needing the previous generation's in-memory seed.
 */
export function replaceAnyOwnedRegion(
  system: SystemPartLike[],
  generation: string,
  agentID: string,
  body: string,
): RegionReplacement {
  let namespace = 0;
  let beginPart = -1;
  let beginAt = -1;
  let endAt = -1;
  let endToken = '';
  for (let index = 0; index < system.length; index += 1) {
    const part = system[index];
    if (part === undefined) continue;
    namespace += occurrences(part.text, `${MARKER_ROOT}|`);
    const scan = scanAgentMarkers(part.text, agentID);
    if (scan === undefined) continue;
    if (beginPart !== -1) throw regionFailure('region-duplicate', 1);
    beginPart = index;
    beginAt = scan.beginAt;
    endAt = scan.endAt;
    endToken = scan.endToken;
  }
  if (namespace === 0) return 'missing';
  if (namespace !== 2) throw regionFailure('region-malformed', namespace);
  if (beginPart === -1 || beginAt === -1 || endAt <= beginAt) throw regionFailure('region-malformed', namespace);
  const part = system[beginPart];
  if (part === undefined) throw regionFailure('region-malformed', namespace);
  const prefix = part.text.slice(0, beginAt);
  const suffix = part.text.slice(endAt + endToken.length);
  system[beginPart] = { ...part, text: `${prefix}${wrapSeed(generation, agentID, body)}${suffix}` };
  return 'replaced';
}

type MarkerScan = {
  readonly beginAt: number;
  readonly endAt: number;
  readonly endToken: string;
};

function scanAgentMarkers(system: string, agentID: string): MarkerScan | undefined {
  const escaped = escapeRegExp(agentID);
  const begins = [...system.matchAll(new RegExp(`${escapeRegExp(MARKER_ROOT)}[|]g=[^|]*[|]agent=${escaped}[|]begin>>>`, 'g'))];
  const ends = [...system.matchAll(new RegExp(`${escapeRegExp(MARKER_ROOT)}[|]g=[^|]*[|]agent=${escaped}[|]end>>>`, 'g'))];
  if (begins.length !== 1 || ends.length !== 1) return undefined;
  const begin = begins[0];
  const end = ends[0];
  if (begin === undefined || end === undefined || begin.index === undefined || end.index === undefined) return undefined;
  if (end.index <= begin.index) return undefined;
  return { beginAt: begin.index, endAt: end.index, endToken: end[0] };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Replaces exactly the owned body in one part. Returns `missing` when the host
 * rebuilt the role without any marker (a restarted process has no in-memory
 * seed), so the caller can re-seed that role. Duplicate or altered markers
 * still fail instead of being overwritten.
 */
export function replaceOwnedRegion(
  system: SystemPartLike[],
  generation: string,
  agentID: string,
  body: string,
): RegionReplacement {
  const begin = beginMarker(generation, agentID);
  const end = endMarker(generation, agentID);
  let namespace = 0;
  let beginPart = -1;
  let beginAt = -1;
  let endPart = -1;
  let endAt = -1;
  for (let index = 0; index < system.length; index += 1) {
    const part = system[index];
    if (part === undefined) continue;
    namespace += occurrences(part.text, `${MARKER_ROOT}|`);
    const currentBegin = part.text.indexOf(begin);
    if (currentBegin !== -1) {
      if (beginPart !== -1 || occurrences(part.text, begin) !== 1) throw regionFailure('region-duplicate', 1);
      beginPart = index;
      beginAt = currentBegin;
    }
    const currentEnd = part.text.indexOf(end);
    if (currentEnd !== -1) {
      if (endPart !== -1 || occurrences(part.text, end) !== 1) throw regionFailure('region-duplicate', 1);
      endPart = index;
      endAt = currentEnd;
    }
  }
  if (namespace === 0) return 'missing';
  if (namespace !== 2) throw regionFailure('region-malformed', namespace);
  if (beginPart === -1 || endPart === -1) return 'missing';
  if (beginPart !== endPart || beginAt === -1 || endAt <= beginAt) throw regionFailure('region-malformed', namespace);
  const part = system[beginPart];
  if (part === undefined) throw regionFailure('region-malformed', namespace);
  const prefix = part.text.slice(0, beginAt + begin.length);
  const suffix = part.text.slice(endAt);
  system[beginPart] = { ...part, text: `${prefix}\n${body}\n${suffix}` };
  return 'replaced';
}

/**
 * Swaps the one native system span of a role that lost its markers for a
 * freshly wrapped seed, preserving any prefix or suffix added by an earlier
 * context hook. An absent, empty, missing, or duplicated native text, or any
 * existing reserved marker token, has no unambiguous target and fails closed:
 * replacing an arbitrary part could delete a preceding plugin's instructions
 * or the host's default prompt.
 */
export function seedNativeRegion(system: SystemPartLike[], native: string | undefined, seed: string): void {
  if (native === undefined || native.length === 0) throw regionFailure('region-missing', 0);
  if (hasMarkerNamespace(native)) throw regionFailure('region-malformed', markerNamespaceCount(native));
  let namespace = 0;
  for (const part of system) {
    if (part !== undefined) namespace += occurrences(part.text, `${MARKER_ROOT}|`);
  }
  if (namespace > 0) throw regionFailure('region-malformed', namespace);
  const location = locateText(system, native);
  if (location === undefined) throw regionFailure('region-missing', 0);
  const part = system[location.index];
  if (part === undefined) throw regionFailure('region-missing', 0);
  system[location.index] = {
    ...part,
    text: `${part.text.slice(0, location.at)}${seed}${part.text.slice(location.at + native.length)}`,
  };
}

function occurrences(text: string, search: string): number {
  return text.split(search).length - 1;
}

function regionFailure(code: 'region-missing' | 'region-duplicate' | 'region-malformed', count: number): AdapterError {
  return new AdapterError({ code, slot: 'system', count });
}
