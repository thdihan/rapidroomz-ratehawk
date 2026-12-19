// Room group resolution by exact rg_ext match (handover §04 "Room group resolution").
// Never guess, never fuzzy-match text, never use match_hash for room identity.
import { canonicalJson, sha256Hex } from '../security/canonical.js';

export const RG_EXT_KEYS = [
  'balcony', 'bathroom', 'bedding', 'bedrooms', 'capacity', 'class', 'club', 'family', 'floor', 'quality', 'sex', 'view',
];

/** Returns { complete, normalized, signature }. Incomplete/invalid rg_ext has signature null. */
export function rgExtSignature(rgExt) {
  if (!rgExt || typeof rgExt !== 'object') return { complete: false, normalized: null, signature: null };
  const normalized = {};
  for (const k of RG_EXT_KEYS) {
    const v = rgExt[k];
    if (!Number.isInteger(v)) return { complete: false, normalized: null, signature: null };
    normalized[k] = v;
  }
  return { complete: true, normalized, signature: sha256Hex(canonicalJson(normalized)) };
}

/**
 * Match a rate's rg_ext against a hotel's room groups.
 * rooms: [{ id, rg_ext_signature, ... }]
 * Returns { status: 'exact'|'unmatched'|'ambiguous'|'incomplete', room }
 */
export function matchRoomGroup(rateRgExt, rooms) {
  const sig = rgExtSignature(rateRgExt);
  if (!sig.complete) return { status: 'incomplete', room: null, signature: null };
  const hits = rooms.filter((r) => r.rg_ext_signature === sig.signature);
  if (hits.length === 1) return { status: 'exact', room: hits[0], signature: sig.signature };
  if (hits.length > 1) return { status: 'ambiguous', room: null, signature: sig.signature };
  return { status: 'unmatched', room: null, signature: sig.signature };
}

// ETG amenity conflict rules: no-window overrides window; shared bathroom overrides
// external-private then private; non-smoking overrides smoking.
const CONFLICTS = [
  { winner: 'no-window', losers: ['window'] },
  { winner: 'shared-bathroom', losers: ['external-private-bathroom', 'private-bathroom'] },
  { winner: 'external-private-bathroom', losers: ['private-bathroom'] },
  { winner: 'non-smoking', losers: ['smoking'] },
];

export function mergeAmenities(rateAmenities = [], roomAmenities = []) {
  const set = new Set([...(roomAmenities ?? []), ...(rateAmenities ?? [])]);
  for (const { winner, losers } of CONFLICTS) {
    if (set.has(winner)) losers.forEach((l) => set.delete(l));
  }
  return [...set];
}
