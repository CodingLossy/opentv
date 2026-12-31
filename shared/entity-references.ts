import characterAmbiguityCopy from './character-ambiguity-copy.json' with { type: 'json' };
import type { NodeValidationIssue, NodeValidationLocale } from './node-validation.ts';
import type { CanvasDocument, CanvasNode } from './types.ts';

export interface StoryEntity {
  id: string;
  name: string;
  kind: 'character' | 'scene' | 'prop';
  description: string;
  visualPrompt: string;
  voiceId?: string;
  refAssetPath?: string;
  refNodeId?: string;
  /** Legacy canvas locks still use this shared ID until each shot is assigned. */
  lockRecovery?: { legacyId: string; shots: { canvasId: string; nodeId: string }[] };
}

export interface EntityReferenceMatch {
  entity: StoryEntity;
  index: number;
}

export type EntityReferenceResolution =
  | { status: 'resolved'; match: EntityReferenceMatch }
  | { status: 'ambiguous'; matches: EntityReferenceMatch[] }
  | { status: 'missing' };

export interface AmbiguousEntityReference {
  id: string;
  matches: EntityReferenceMatch[];
}

function compareText(left: string | undefined, right: string | undefined) {
  const a = left ?? '';
  const b = right ?? '';
  return a < b ? -1 : a > b ? 1 : 0;
}

// Candidate order must not depend on how the project's entity list was saved or reversed.
function compareMatches(left: EntityReferenceMatch, right: EntityReferenceMatch) {
  const a = left.entity;
  const b = right.entity;
  return compareText(a.name, b.name)
    || compareText(a.kind, b.kind)
    || compareText(a.description, b.description)
    || compareText(a.visualPrompt, b.visualPrompt)
    || compareText(a.voiceId, b.voiceId)
    || compareText(a.refNodeId, b.refNodeId)
    || compareText(a.refAssetPath, b.refAssetPath)
    || compareText(a.id, b.id);
}

function matchesFor(entities: readonly StoryEntity[], predicate: (entity: StoryEntity) => boolean) {
  const matches: EntityReferenceMatch[] = [];
  for (const [index, entity] of entities.entries()) {
    if (predicate(entity)) matches.push({ entity, index });
  }
  return matches.sort(compareMatches);
}

function resolveMatches(matches: EntityReferenceMatch[]): EntityReferenceResolution {
  if (matches.length === 0) return { status: 'missing' };
  if (matches.length === 1) return { status: 'resolved', match: matches[0] };
  return { status: 'ambiguous', matches };
}

function narrowByLabel(matches: EntityReferenceMatch[], label?: string) {
  if (matches.length <= 1 || !label) return matches;
  const labeled = matches.filter(match => match.entity.name === label);
  return labeled.length > 0 ? labeled : matches;
}

// Resolve a persisted entity ID. Duplicate IDs stay ambiguous unless the
// caller supplies a label that identifies exactly one candidate.
export function resolveEntityById(
  entities: readonly StoryEntity[] | undefined,
  id: string,
  label?: string,
): EntityReferenceResolution {
  return resolveMatches(narrowByLabel(entitiesForId(entities, id), label));
}

export function entitiesForId(entities: readonly StoryEntity[] | undefined, id: string,
  canvasId?: string, nodeId?: string) {
  if (!entities?.length) return [];
  const matches = matchesFor(entities, entity => entity.id === id || entity.lockRecovery?.legacyId === id);
  if (!canvasId || !nodeId) return matches;
  const assigned = matches.filter(({ entity }) => entity.lockRecovery?.legacyId === id &&
    entity.lockRecovery.shots.some(shot => shot.canvasId === canvasId && shot.nodeId === nodeId));
  return assigned.length ? assigned : matches;
}

// Mention resolution prefers an exact ID, then an exact name, then the mention
// label. A duplicate ID can still resolve when its label names one candidate.
export function resolveEntityReference(
  entities: readonly StoryEntity[] | undefined,
  reference: string,
  label?: string,
): EntityReferenceResolution {
  if (!entities?.length) return { status: 'missing' };
  const byId = entitiesForId(entities, reference);
  const byLabel = label ? matchesFor(entities, entity => entity.name === label) : [];
  if (byId.length > 0) {
    if (byId.length === 1 && (!label || byId[0].entity.name === label)) return { status: 'resolved', match: byId[0] };
    const labeled = label ? byId.filter(match => match.entity.name === label) : byId;
    if (labeled.length === 1) return { status: 'resolved', match: labeled[0] };
    if (labeled.length > 1) return { status: 'ambiguous', matches: labeled };
    // A saved mention can keep its old ID after duplicate IDs are repaired; its label still identifies the character.
    if (byLabel.length > 0) return resolveMatches(byLabel);
    return resolveMatches(byId);
  }
  const byName = matchesFor(entities, entity => entity.name === reference);
  if (byName.length > 0) return resolveMatches(narrowByLabel(byName, label));
  if (byLabel.length > 0) return resolveMatches(byLabel);
  return { status: 'missing' };
}

export interface CharacterLockRepair {
  canvasId: string;
  nodeId: string;
  characterId: string;
  selected: string;
  selectedEntityId?: string;
  selectedVoiceId?: string;
  candidates: string[];
  /** Voices in saved cast order, before the picker sorts its labels. */
  candidateVoices?: string[];
  castIds?: string[];
  scope: 'shot' | 'project';
}

// Match across voice edits and ID allocation by another shot. The lock itself
// identifies the group, so only compare the visual identity within that group.
export function lockCandidateKey({ kind, name, description, visualPrompt, refAssetPath, refNodeId }: StoryEntity) {
  return JSON.stringify([kind, name, description, visualPrompt, refAssetPath, refNodeId]);
}

export function lockCandidateVoice(entity: Pick<StoryEntity, 'voiceId'>): string {
  return entity.voiceId?.trim() ?? '';
}

export function selectLockRepairCandidate(
  matches: readonly EntityReferenceMatch[],
  repair: CharacterLockRepair,
  entities: readonly StoryEntity[],
): EntityReferenceMatch | null {
  const keys = matches.map(({ entity }) => lockCandidateKey(entity)).sort();
  if (JSON.stringify(keys) !== JSON.stringify(repair.candidates)) return null;

  const visualChoices = matches.filter(({ entity }) => lockCandidateKey(entity) === repair.selected);
  // Once a shot has allocated distinct IDs, a voice can move between characters.
  if (repair.selectedEntityId !== undefined) {
    const byId = visualChoices.filter(({ entity }) => entity.id === repair.selectedEntityId);
    return byId.length === 1 ? byId[0] : null;
  }
  if (visualChoices.length === 1) return visualChoices[0];
  if (visualChoices.length < 2 || typeof repair.selectedVoiceId !== 'string') return null;

  const selectedVoice = repair.selectedVoiceId.trim();
  if (!Array.isArray(repair.candidateVoices) || !repair.candidateVoices.every(voice => typeof voice === 'string')) {
    return null;
  }
  const expectedVoices = repair.candidateVoices.map(voice => voice.trim());
  if (expectedVoices.length !== visualChoices.length) return null;
  if (expectedVoices.filter(voice => voice === selectedVoice).length !== 1) return null;

  // Moving an unrelated character while swapping duplicate voices can produce the
  // same ID sequence as reversing the whole cast, so require exact saved cast order.
  const ids = repair.castIds;
  if (!Array.isArray(ids) || ids.length !== entities.length || ids.some((id, i) => id !== entities[i].id)) {
    return null;
  }
  visualChoices.sort((a, b) => a.index - b.index);
  const selectedPos = expectedVoices.indexOf(selectedVoice);

  const exactVoiceChoices = visualChoices.filter(({ entity }) => lockCandidateVoice(entity) === selectedVoice);
  if (exactVoiceChoices.length === 1) {
    return visualChoices[selectedPos] === exactVoiceChoices[0] ? exactVoiceChoices[0] : null;
  }
  if (exactVoiceChoices.length > 1) return null;

  // The selected candidate's voice changed concurrently. Match only when every
  // other candidate at its original position still has its expected voice.
  for (let i = 0; i < expectedVoices.length; i++) {
    if (i === selectedPos) continue;
    if (lockCandidateVoice(visualChoices[i].entity) !== expectedVoices[i]) return null;
  }
  const chosen = visualChoices[selectedPos];
  if (expectedVoices.includes(lockCandidateVoice(chosen.entity))) return null;
  return chosen;
}

function defaultEntityId() {
  const raw = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  return `ent-${raw.replaceAll('-', '').slice(0, 6)}`;
}

export function resolveDuplicateEntityId(
  entities: readonly StoryEntity[],
  duplicateId: string,
  selectedIndex: number,
  shot?: { canvasId: string; nodeId: string },
  createId: () => string = defaultEntityId,
): { entities: StoryEntity[]; selectedId: string } | null {
  const selected = entities[selectedIndex];
  if (!selected || selected.id !== duplicateId || entities.filter(entity => entity.id === duplicateId).length <= 1) {
    return null;
  }
  const used = new Set(entities.flatMap(entity => [entity.id, entity.lockRecovery?.legacyId]));
  const allocate = () => {
    let id = createId().trim();
    while (!id || id === duplicateId || used.has(id)) id = createId().trim();
    used.add(id);
    return id;
  };
  const repaired = entities.map((entity, index) => {
    if (entity.id !== duplicateId) return entity;
    if (!shot) return index === selectedIndex ? entity : { ...entity, id: allocate() };
    const shots = index === selectedIndex ? [shot] : [];
    return { ...entity, id: allocate(), lockRecovery: { legacyId: duplicateId, shots } };
  });
  return { entities: repaired, selectedId: repaired[selectedIndex].id };
}

export function ambiguousLockCharacters(
  canvas: Pick<CanvasDocument, 'id' | 'consistencyLock'> | undefined,
  entities: readonly StoryEntity[] | undefined,
  nodeId?: string,
): AmbiguousEntityReference[] {
  const lock = canvas?.consistencyLock;
  if (!lock?.locked || !entities?.length) return [];
  const ambiguous: AmbiguousEntityReference[] = [];
  const seen = new Set<string>();
  for (const id of lock.characterIds ?? []) {
    if (seen.has(id)) continue;
    seen.add(id);
    const matches = entitiesForId(entities, id, canvas?.id, nodeId);
    if (matches.length > 1) ambiguous.push({ id, matches });
  }
  return ambiguous.sort((left, right) => compareText(left.id, right.id));
}

export function hasConsistencyPrompt(
  canvas: CanvasDocument | undefined,
  node: CanvasNode,
  entities?: readonly StoryEntity[],
): boolean {
  const lock = canvas?.consistencyLock;
  if (!lock?.locked || (node.type !== 'image' && node.type !== 'video')) return false;
  if (lock.stylePrompt?.trim() || lock.styleId || lock.paletteId) return true;
  const characterIds = lock.characterIds ?? [];
  if (characterIds.length === 0) return false;
  if (!entities) return true;
  return characterIds.some((charId) => {
    const matches = entitiesForId(entities, charId, canvas?.id, node.id);
    if (matches.length > 0) return matches.some(({ entity }) => Boolean(entity.visualPrompt?.trim()));
    // Non-entity IDs may reference a MaterialPreset character snippet.
    return true;
  });
}

const ambiguityLocaleCopy: Record<NodeValidationLocale, typeof characterAmbiguityCopy.zh> = {
  'zh-CN': characterAmbiguityCopy.zh,
  'en-US': characterAmbiguityCopy.en,
  'ja-JP': characterAmbiguityCopy.en,
  'ko-KR': characterAmbiguityCopy.en,
};

function characterLabel(entity: StoryEntity) {
  return entity.name?.trim() || entity.id;
}

export interface CandidateLabelFormatter {
  withVoice: (name: string, voice: string) => string;
  withoutVoice: (name: string) => string;
}

const DEFAULT_CANDIDATE_LABEL_FORMATTER: CandidateLabelFormatter = {
  withVoice: (name, voice) => `${name} (voice: ${voice})`,
  withoutVoice: name => `${name} (no voice)`,
};

export function ambiguousCandidateLabel(
  entity: StoryEntity,
  matches: readonly EntityReferenceMatch[],
  format: CandidateLabelFormatter = DEFAULT_CANDIDATE_LABEL_FORMATTER,
): string {
  const name = characterLabel(entity);
  const sameName = matches.filter(match => characterLabel(match.entity) === name);
  if (sameName.length <= 1) return name;
  const distinctVoices = new Set(sameName.map(match => lockCandidateVoice(match.entity)));
  if (distinctVoices.size <= 1) return name;
  const voice = lockCandidateVoice(entity);
  return voice ? format.withVoice(name, voice) : format.withoutVoice(name);
}

export function consistencyCharacterAmbiguityIssue(
  canvas: CanvasDocument | undefined,
  node: CanvasNode,
  entities?: readonly StoryEntity[],
  locale: NodeValidationLocale = 'zh-CN',
): NodeValidationIssue | null {
  if (!canvas || (node.type !== 'image' && node.type !== 'video')) return null;
  const ambiguous = ambiguousLockCharacters(canvas, entities, node.id);
  if (ambiguous.length === 0) return null;
  const copy = ambiguityLocaleCopy[locale] ?? characterAmbiguityCopy.en;
  const format: CandidateLabelFormatter = {
    withVoice: (name, voice) => copy.candidateWithVoice.replace('{name}', name).replace('{voice}', voice),
    withoutVoice: name => copy.candidateNoVoice.replace('{name}', name),
  };
  const details = ambiguous.map(({ id, matches }) => {
    const names = [...new Set(matches.map(({ entity }) => ambiguousCandidateLabel(entity, matches, format)))]
      .join(copy.namesSeparator);
    return copy.match.replace('{id}', id).replace('{names}', names);
  });
  return {
    code: 'consistency_character_ambiguous',
    message: `${copy.base}${copy.detailPrefix}${details.join(copy.detailSeparator)}${copy.detailSuffix}`,
    nodeId: node.id,
    nodeType: node.type,
    ...(node.data.mode ? { mode: node.data.mode } : {}),
  };
}
