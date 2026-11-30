import {
  collection,
  deleteField,
  doc,
  documentId,
  endAt,
  getCountFromServer as getCount,
  getDocs,
  getDocsFromCache,
  getDocsFromServer,
  getDoc,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  startAfter,
  startAt,
  where,
  type DocumentSnapshot,
  type Firestore,
  type QueryConstraint,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
  type Unsubscribe,
} from 'firebase/firestore';
import type { CardData, CardLanguageCode } from '../types/card';
import type { AuthoritativeGamification } from './cardReviewRepository';
import { progressEvidenceCachePrefix, readLocalJson, removeLocalValue, writeLocalValue } from '../features/library/libraryStorage';
import type { LibraryStats } from './libraryStats';
export type { LibraryStats } from './libraryStats';
import { mapWithConcurrencyUntilFailure } from './asyncPool';
import {
  CLOUD_PAGE_SIZE,
  createDailyPracticePivot,
  createPage,
  normalizePrefixSearch,
  prioritizePracticeCards,
  type CardQueryState,
} from './cardQuery';
import {
  ALL_PRACTICE_DECK_SCOPE,
  type PracticeDeckScope,
} from './practiceScope';
import { normalizeCardData } from './cardNormalization';
import {
  cardWordKey,
  cardLogicalKey,
  createCardIdentityReservation,
  createCardIdentityReservationId,
  dedupeCardsByNormalizedWord,
  effectiveCardTargetLanguage as effectiveIdentityTargetLanguage,
  isCardIdentityReservationForWord,
  isMatchingCardIdentityReservation,
  normalizeCardWord,
  normalizeCardLanguage,
  preferCardWithLearningProgress,
} from './cardIdentity';
import type { RealtimeChangeType } from './realtimeSync';
import {
  app as firebaseApp,
  auth,
  getSonFlashFunctions,
  isFirebaseConfigured,
  protectedFunctionsCapability,
} from './firebase';
import {
  ProtectedFunctionError,
  runProtectedFunction,
} from './protectedFunctionsCapability';
import {
  BulkMutationEpochConflictError,
  bulkMutateCardsViaCallable,
  type BulkCardDeleteCommand,
  type BulkCardMutationItemResult,
  type BulkCardPatchCommand,
} from './bulkCardMutationRepository';
import {
  cardAlreadyHasPatch,
  MAX_PROTOCOL_COUNTER,
  normalizeCardOperationId,
  prepareCardForCreate,
  selectMutableCardPatch,
  type CardTombstone,
} from './cardMutationProtocol';

export interface CardPage {
  items: CardData[];
  firstCursor: QueryDocumentSnapshot | null;
  lastCursor: QueryDocumentSnapshot | null;
  hasNext: boolean;
}

export interface RealtimeCardPage extends CardPage {
  changeTypes: RealtimeChangeType[];
  fromCache: boolean;
  hasPendingWrites: boolean;
}

export interface FetchCardPageOptions {
  db: Firestore;
  userId: string;
  filters: CardQueryState;
  cursor?: DocumentSnapshot | null;
  pageSize?: number;
}

export interface LibraryFacets {
  categories: Record<string, number>;
  complete: boolean;
}

export interface LegacyMigrationResult {
  migrated: number;
  scanned: number;
  complete: boolean;
}

export interface LegacyMigrationProgress {
  scanned: number;
  complete: boolean;
}

const CARD_QUERY_MIGRATION_VERSION = 2;

interface StoredLegacyMigrationProgress extends LegacyMigrationProgress {
  lastDocumentId: string | null;
}

export interface PracticeCardOptions {
  includeFuture?: boolean;
  customDeck?: PracticeDeckScope;
  now?: Date;
  /** Course-scoped practice filters the primary collection by target language. */
  targetLanguage?: string;
  /**
   * The device reports no connection. A server-first read then only answers once Firestore itself has given up
   * on the server, which takes seconds while another tab's claim on the connection is still fresh (a tab that
   * was closed without unloading leaves one behind). The cache holds the same answer and gives it at once.
   */
  offline?: boolean;
}

const EMPTY_FILTERS: CardQueryState = {
  category: null,
  customDeck: ALL_PRACTICE_DECK_SCOPE,
  difficulty: null,
  partOfSpeech: null,
  bookmarkedOnly: false,
  createdDate: null,
  wordPrefix: '',
};

const UNSUPPORTED_CARD_QUERY_MESSAGE = 'The selected filters cannot be combined. Remove either the date, due, or prefix filter and try again.';

export class UnsupportedCardQueryError extends Error {
  readonly code = 'unsupported-card-query';

  constructor() {
    super(UNSUPPORTED_CARD_QUERY_MESSAGE);
    this.name = 'UnsupportedCardQueryError';
  }
}

export type CardQueryIndexField = { fieldPath: string; order: 'ASCENDING' | 'DESCENDING' };

const equalityIndexFields = (filters: CardQueryState): CardQueryIndexField[] => [
  ...(filters.targetLanguage ? [{ fieldPath: 'language', order: 'ASCENDING' as const }] : []),
  ...(filters.category ? [{ fieldPath: 'category', order: 'ASCENDING' as const }] : []),
  ...(filters.customDeck && filters.customDeck.kind !== 'all' ? [{ fieldPath: 'customDeck', order: 'ASCENDING' as const }] : []),
  ...(filters.difficulty && filters.difficulty !== 'due'
    ? [{ fieldPath: 'difficulty', order: 'ASCENDING' as const }]
    : []),
  ...(filters.partOfSpeech ? [{ fieldPath: 'partOfSpeech', order: 'ASCENDING' as const }] : []),
  ...(filters.bookmarkedOnly ? [{ fieldPath: 'bookmarked', order: 'ASCENDING' as const }] : []),
];

/** Reject combinations that need incompatible Firestore range/order families. */
export function assertSupportedCardQuery(filters: CardQueryState): void {
  const hasPrefix = Boolean(normalizePrefixSearch(filters.wordPrefix));
  const hasDate = Boolean(filters.createdDate && dateRange(filters.createdDate));
  const isDue = filters.difficulty === 'due';
  if ((hasPrefix && hasDate) || (isDue && hasDate) || (hasPrefix && isDue)) {
    throw new UnsupportedCardQueryError();
  }
}

/** The composite-index fields required by a supported library query. */
export function cardQueryIndexFields(filters: CardQueryState): CardQueryIndexField[] {
  assertSupportedCardQuery(filters);
  const prefix = normalizePrefixSearch(filters.wordPrefix);
  if (prefix) return [...equalityIndexFields(filters),
    { fieldPath: 'normalizedWord', order: 'ASCENDING' },
    { fieldPath: '__name__', order: 'ASCENDING' }];
  if (filters.difficulty === 'due') return [...equalityIndexFields(filters),
    { fieldPath: 'nextReviewDate', order: 'ASCENDING' },
    { fieldPath: '__name__', order: 'ASCENDING' }];
  return [...equalityIndexFields(filters),
    { fieldPath: 'createdAt', order: 'DESCENDING' },
    { fieldPath: '__name__', order: 'DESCENDING' }];
}

function cardsCollection(db: Firestore, userId: string) {
  return collection(db, 'users', userId, 'cards');
}

const legacyMigrationProgressRef = (db: Firestore, userId: string) =>
  doc(db, 'users', userId, 'profile', 'query_migration');

const parseLegacyMigrationProgress = (value: unknown): StoredLegacyMigrationProgress => {
  if (
    !value
    || typeof value !== 'object'
    || Array.isArray(value)
    || (value as Record<string, unknown>).migrationVersion !== CARD_QUERY_MIGRATION_VERSION
  ) {
    return { scanned: 0, complete: false, lastDocumentId: null };
  }
  const progress = value as Record<string, unknown>;
  const hasValidScanned = Number.isSafeInteger(progress.scanned) && Number(progress.scanned) >= 0;
  return {
    scanned: hasValidScanned ? Number(progress.scanned) : 0,
    complete: hasValidScanned && progress.complete === true,
    lastDocumentId: typeof progress.lastDocumentId === 'string'
      ? progress.lastDocumentId
      : null,
  };
};

export async function getLegacyCardQueryMigrationProgress(
  db: Firestore,
  userId: string,
): Promise<LegacyMigrationProgress> {
  const snapshot = await getDoc(legacyMigrationProgressRef(db, userId));
  const progress = parseLegacyMigrationProgress(snapshot.exists() ? snapshot.data() : null);
  return { scanned: progress.scanned, complete: progress.complete };
}

async function repairNormalizedWord(
  db: Firestore,
  userId: string,
  cardDocument: QueryDocumentSnapshot,
  normalizedWord: string,
): Promise<void> {
  const storedValue = (cardDocument.data() as Partial<CardData>).normalizedWord;
  if (storedValue === normalizedWord) return;
  try {
    const card = cardDocument.data() as Partial<CardData>;
    const libraryEpoch = await getLibraryEpoch(db, userId);
    await applyCardPatchIfCurrent(db, userId, {
      cardId: cardDocument.id,
      fields: { normalizedWord },
      fieldMask: ['normalizedWord'],
      baseRevision: normalizedLibraryEpoch(card.revision),
      libraryEpoch,
    });
  } catch (error) {
    console.warn('A legacy card was found but its search identity could not be repaired.', error);
  }
}

/** A pending reservation older than this was left by a closed tab or a crashed fetch. */
const PROGRESS_FORECAST_PENDING_TTL_MS = 2 * 60 * 1_000;

function dateRange(date: string): { start: string; end: string } | null {
  const parsed = new Date(`${date}T00:00:00`);
  if (Number.isNaN(parsed.getTime())) return null;
  const next = new Date(parsed);
  next.setDate(next.getDate() + 1);
  return { start: parsed.toISOString(), end: next.toISOString() };
}

function customDeckConstraints(scope: PracticeDeckScope | null | undefined): QueryConstraint[] {
  if (scope?.kind === 'unassigned') return [where('customDeck', '==', null)];
  if (scope?.kind === 'deck') return [where('customDeck', '==', scope.name)];
  return [];
}

function practiceDeckConstraints(scope: PracticeDeckScope): QueryConstraint[] {
  if (scope.kind === 'unassigned') return [where('customDeck', '==', null)];
  if (scope.kind === 'deck') return [where('customDeck', '==', scope.name)];
  return [];
}

function filterConstraints(filters: CardQueryState): QueryConstraint[] {
  const constraints: QueryConstraint[] = [];
  // Course-scoped queries filter the primary collection directly by target
  // language before any order/limit clause; there is no separate index sidecar.
  if (filters.targetLanguage) constraints.push(where('language', '==', filters.targetLanguage));
  if (filters.category) constraints.push(where('category', '==', filters.category));
  if (filters.partOfSpeech) constraints.push(where('partOfSpeech', '==', filters.partOfSpeech));
  constraints.push(...customDeckConstraints(filters.customDeck));
  if (filters.difficulty && filters.difficulty !== 'due') {
    constraints.push(filters.difficulty === 'learning'
      ? where('difficulty', 'in', ['good', 'hard'])
      : where('difficulty', '==', filters.difficulty));
  }
  if (filters.difficulty === 'due') {
    constraints.push(where('nextReviewDate', '<=', new Date().toISOString()));
  }
  if (filters.bookmarkedOnly) constraints.push(where('bookmarked', '==', true));
  const range = filters.createdDate ? dateRange(filters.createdDate) : null;
  if (range) {
    constraints.push(where('createdAt', '>=', range.start), where('createdAt', '<', range.end));
  }
  return constraints;
}

function orderedConstraints(filters: CardQueryState, cursor: DocumentSnapshot | null): QueryConstraint[] {
  const prefix = normalizePrefixSearch(filters.wordPrefix);
  if (prefix) {
    return [
      orderBy('normalizedWord', 'asc'),
      orderBy(documentId(), 'asc'),
      ...(cursor ? [startAfter(cursor)] : [startAt(prefix)]),
      endAt(`${prefix}\uf8ff`),
    ];
  }
  if (filters.difficulty === 'due') {
    return [
      orderBy('nextReviewDate', 'asc'),
      orderBy(documentId(), 'asc'),
      ...(cursor ? [startAfter(cursor)] : []),
    ];
  }
  return [
    orderBy('createdAt', 'desc'),
    orderBy(documentId(), 'desc'),
    ...(cursor ? [startAfter(cursor)] : []),
  ];
}

function buildCardsQuery(
  db: Firestore,
  userId: string,
  filters: CardQueryState,
  cursor: DocumentSnapshot | null,
  extra: QueryConstraint[] = [],
) {
  assertSupportedCardQuery(filters);
  return query(
    cardsCollection(db, userId),
    ...filterConstraints(filters),
    ...orderedConstraints(filters, cursor),
    ...extra,
  );
}

export async function fetchCardPage({
  db,
  userId,
  filters,
  cursor = null,
  pageSize = CLOUD_PAGE_SIZE,
}: FetchCardPageOptions): Promise<CardPage> {
  const snapshot = await getDocs(buildCardsQuery(db, userId, filters, cursor, [
    limit(pageSize + 1),
  ]));
  const visible = createPage(snapshot.docs, pageSize);
  return {
    items: dedupeCardsByNormalizedWord(
      visible.items.map(card => normalizeCardData(card.data() as Partial<CardData>, card.id)),
    ),
    firstCursor: visible.items[0] ?? null,
    lastCursor: visible.items[visible.items.length - 1] ?? null,
    hasNext: visible.hasNext,
  };
}

export function subscribeCardPage(
  {
    db,
    userId,
    filters,
    cursor = null,
    pageSize = CLOUD_PAGE_SIZE,
  }: FetchCardPageOptions,
  onPage: (page: RealtimeCardPage) => void,
  onError: (error: Error) => void,
): Unsubscribe {
  return onSnapshot(buildCardsQuery(db, userId, filters, cursor, [
    limit(pageSize + 1),
  ]), { includeMetadataChanges: true }, snapshot => {
    const visible = createPage(snapshot.docs, pageSize);
    onPage({
      items: dedupeCardsByNormalizedWord(
        visible.items.map(card => normalizeCardData(card.data() as Partial<CardData>, card.id)),
      ),
      firstCursor: visible.items[0] ?? null,
      lastCursor: visible.items[visible.items.length - 1] ?? null,
      hasNext: visible.hasNext,
      changeTypes: snapshot.docChanges().map(change => change.type),
      fromCache: snapshot.metadata.fromCache,
      hasPendingWrites: snapshot.metadata.hasPendingWrites,
    });
  }, onError);
}

export async function countCards(
  db: Firestore,
  userId: string,
  filters: CardQueryState,
): Promise<number> {
  assertSupportedCardQuery(filters);
  const prefix = normalizePrefixSearch(filters.wordPrefix);
  const prefixConstraints: QueryConstraint[] = prefix ? [
    orderBy('normalizedWord', 'asc'),
    startAt(prefix),
    endAt(`${prefix}\uf8ff`),
  ] : [];
  const snapshot = await getCount(query(
    cardsCollection(db, userId),
    ...filterConstraints(filters),
    ...prefixConstraints,
  ));
  return snapshot.data().count;
}

/**
 * Count cards the learner will face by the end of the next local calendar day,
 * including today's unreviewed backlog, without loading card documents.
 */
export async function countCardsDueTomorrow(
  db: Firestore,
  userId: string,
  targetLanguage?: string,
  now = new Date(),
): Promise<number> {
  const end = new Date(now);
  end.setHours(0, 0, 0, 0);
  end.setDate(end.getDate() + 2);
  const snapshot = await getCount(query(
    cardsCollection(db, userId),
    ...(targetLanguage ? [where('language', '==', targetLanguage)] : []),
    where('nextReviewDate', '<', end.toISOString()),
  ));
  return snapshot.data().count;
}

type ProgressEvidence = Pick<LibraryStats, 'dueForecast' | 'recentlyMastered'>;

const progressEvidenceCacheKey = (userId: string, targetLanguage: string | null) =>
  `${progressEvidenceCachePrefix(userId)}${targetLanguage ?? 'all'}`;

const localDateKey = (now: Date) => [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');

const pendingProgressForecasts = new Map<string, Promise<NonNullable<ProgressEvidence['dueForecast']>>>();
const resolvedProgressForecasts = new Map<string, { date: string; forecast: NonNullable<ProgressEvidence['dueForecast']> }>();

const dayBounds = (now: Date, offset: number) => {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() + offset);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { start: start.toISOString(), end: end.toISOString(), date: localDateKey(start) };
};

const cachedProgressForecast = (value: unknown, now: Date): NonNullable<ProgressEvidence['dueForecast']> | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const cache = value as { date?: unknown; dueForecast?: unknown };
  if (cache.date !== localDateKey(now) || !Array.isArray(cache.dueForecast) || cache.dueForecast.length !== 13) return null;
  for (let index = 0; index < 13; index++) {
    const day = cache.dueForecast[index];
    if (!day || typeof day !== 'object' || Array.isArray(day)
      || day.date !== dayBounds(now, index + 1).date
      || !Number.isSafeInteger(day.count) || day.count < 0) return null;
  }
  return cache.dueForecast as NonNullable<ProgressEvidence['dueForecast']>;
};

export async function fetchProgressEvidence(
  db: Firestore,
  userId: string,
  targetLanguage?: CardLanguageCode | null,
  now = new Date(),
): Promise<ProgressEvidence> {
  const language = targetLanguage ?? null;
  const localDate = localDateKey(now);
  const cacheKey = progressEvidenceCacheKey(userId, language);
  const cached = readLocalJson<unknown>(cacheKey, null);
  const languageConstraints: QueryConstraint[] = language ? [where('language', '==', language)] : [];
  const recentSnapshot = await getDocs(query(
    cardsCollection(db, userId), ...languageConstraints, orderBy('masteredAt', 'desc'), limit(4),
  ));
  const recentlyMastered = recentSnapshot.docs.flatMap(snapshot => {
    const card = normalizeCardData(snapshot.data() as Partial<CardData>, snapshot.id);
    return card.masteredAt ? [{ id: card.id, word: card.word, translation: card.translation, masteredAt: card.masteredAt }] : [];
  });
  const savedForecast = cachedProgressForecast(cached, now)
    ?? (resolvedProgressForecasts.get(cacheKey)?.date === localDate
      ? resolvedProgressForecasts.get(cacheKey)!.forecast : null);
  if (savedForecast) return { dueForecast: savedForecast, recentlyMastered };
  let pendingForecast = pendingProgressForecasts.get(`${cacheKey}_${localDate}`);
  if (!pendingForecast) {
    // Reserve today's query budget before starting the count queries. If local
    // storage is unavailable, keep forecast unavailable instead of repeating
    // thirteen queries on every Progress hydration.
    if (cached && typeof cached === 'object' && !Array.isArray(cached)
      && (cached as { date?: unknown; status?: unknown }).date === localDate
      && (cached as { status?: unknown }).status === 'pending'
      && now.getTime() - Number((cached as { startedAt?: unknown }).startedAt) < PROGRESS_FORECAST_PENDING_TTL_MS) {
      return { recentlyMastered };
    }
    if (!writeLocalValue(cacheKey, JSON.stringify({ date: localDate, status: 'pending', startedAt: now.getTime() }))) {
      return { recentlyMastered };
    }
    pendingForecast = Promise.all(Array.from({ length: 13 }, async (_, index) => {
      const bounds = dayBounds(now, index + 1);
      const snapshot = await getCount(query(
        cardsCollection(db, userId), ...languageConstraints,
        where('nextReviewDate', '>=', bounds.start), where('nextReviewDate', '<', bounds.end),
      ));
      return { date: bounds.date, count: snapshot.data().count };
    }));
    pendingProgressForecasts.set(`${cacheKey}_${localDate}`, pendingForecast);
    void pendingForecast.then(
      () => pendingProgressForecasts.delete(`${cacheKey}_${localDate}`),
      () => {
        pendingProgressForecasts.delete(`${cacheKey}_${localDate}`);
        // A failed attempt must not keep the day's reservation, or the forecast stays hidden until midnight.
        removeLocalValue(cacheKey);
      },
    );
  }
  const dueForecast = await pendingForecast;
  resolvedProgressForecasts.set(cacheKey, { date: localDate, forecast: dueForecast });
  writeLocalValue(cacheKey, JSON.stringify({ date: localDate, dueForecast }));
  return { dueForecast, recentlyMastered };
}

export async function migrateLegacyCardQueryFields(
  db: Firestore,
  userId: string,
  requestedBatchSize = 100,
): Promise<LegacyMigrationResult> {
  const batchSize = Math.max(1, Math.min(200, Math.floor(requestedBatchSize)));
  const progressRef = legacyMigrationProgressRef(db, userId);
  const progressSnapshot = await getDoc(progressRef);
  const currentProgress = parseLegacyMigrationProgress(
    progressSnapshot.exists() ? progressSnapshot.data() : null,
  );
  if (currentProgress.complete === true) return { migrated: 0, scanned: 0, complete: true };

  const { lastDocumentId } = currentProgress;
  const previouslyScanned = currentProgress.scanned;
  const snapshot = await getDocs(query(
    cardsCollection(db, userId),
    orderBy(documentId(), 'asc'),
    ...(lastDocumentId ? [startAfter(lastDocumentId)] : []),
    limit(batchSize),
  ));

  if (snapshot.empty) {
    await setDoc(progressRef, {
      migrationVersion: CARD_QUERY_MIGRATION_VERSION,
      lastDocumentId,
      complete: true,
      scanned: previouslyScanned,
      updatedAt: new Date().toISOString(),
    }, { merge: true });
    return { migrated: 0, scanned: 0, complete: true };
  }

  const libraryEpoch = await getLibraryEpoch(db, userId);
  const migrationResults = await mapWithConcurrencyUntilFailure(snapshot.docs, 8, async cardDocument => {
    const card = cardDocument.data() as Partial<CardData>;
    const updates: Partial<CardData> = {};
    if (!card.normalizedWord && card.word) updates.normalizedWord = normalizePrefixSearch(card.word);
    if (card.customDeck === undefined) updates.customDeck = null;
    if (!card.difficulty) updates.difficulty = 'unrated';
    if (card.bookmarked === undefined) updates.bookmarked = false;
    const result = await applyCardPatchIfCurrent(db, userId, {
      cardId: cardDocument.id,
      fields: updates,
      fieldMask: Object.keys(updates) as Array<keyof CardData>,
      baseRevision: normalizedLibraryEpoch(card.revision),
      libraryEpoch,
      requireIdentityReservation: true,
    });
    if (!result.applied && result.reason !== 'missing') {
      throw new Error(`Card query migration rejected: ${result.reason}.`);
    }
    return result.applied;
  });
  const migrated = migrationResults.filter(Boolean).length;

  const complete = snapshot.docs.length < batchSize;
  await setDoc(progressRef, {
    migrationVersion: CARD_QUERY_MIGRATION_VERSION,
    lastDocumentId: snapshot.docs[snapshot.docs.length - 1].id,
    complete,
    scanned: previouslyScanned + snapshot.docs.length,
    updatedAt: new Date().toISOString(),
  }, { merge: true });
  return { migrated, scanned: snapshot.docs.length, complete };
}

export async function loadLibraryFacets(db: Firestore, userId: string): Promise<LibraryFacets> {
  const facetsRef = doc(db, 'users', userId, 'profile', 'library_facets');
  const existing = await getDoc(facetsRef);
  if (existing.exists()) {
    const categories = existing.data().categories;
    if (categories && typeof categories === 'object' && !Array.isArray(categories)) {
      return {
        categories: categories as Record<string, number>,
        complete: existing.data().complete === true,
      };
    }
  }

  // A cache miss must not turn initial rendering into a full-collection scan.
  // New mutations maintain this document incrementally; legacy rebuilds remain explicit.
  return { categories: {}, complete: false };
}

export async function applyCategoryDeltas(
  db: Firestore,
  userId: string,
  deltas: Record<string, number>,
  operationId?: string,
  operationCreatedAt?: string,
  /** The library generation the card change was made under; the server ignores a delta older than its last clear. */
  libraryEpoch?: number,
): Promise<LibraryFacets> {
  void db;
  const operation = await libraryFacetOperation(operationId, operationCreatedAt);
  return callLibraryFacetMutation(userId, {
    op: 'delta',
    ownerId: userId,
    ...operation,
    delta: deltas,
    ...(libraryEpoch === undefined ? {} : { libraryEpoch }),
  });
}

let libraryFacetOperationSequence = 0;
const LIBRARY_FACET_OPERATION_TIMES_KEY = 'lingoflash_library_facet_operation_times_v1';
const LIBRARY_FACET_OPERATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const MAX_LIBRARY_FACET_OPERATION_TIMES = 256;
const pendingLibraryFacetOperationTimes = new Map<string, StoredLibraryFacetOperationTime>();

type StoredLibraryFacetOperationTime = {
  logicalOperationId: string;
  opId: string;
  operationCreatedAt: string;
};

const validStoredLibraryFacetOperationTime = (value: unknown, now: number): value is StoredLibraryFacetOperationTime => (
  Boolean(value)
  && typeof value === 'object'
  && !Array.isArray(value)
  && typeof (value as { logicalOperationId?: unknown }).logicalOperationId === 'string'
  && typeof (value as { opId?: unknown }).opId === 'string'
  && typeof (value as { operationCreatedAt?: unknown }).operationCreatedAt === 'string'
  && Number.isFinite(Date.parse((value as { operationCreatedAt: string }).operationCreatedAt))
  && Date.parse((value as { operationCreatedAt: string }).operationCreatedAt) <= now
  && Date.parse((value as { operationCreatedAt: string }).operationCreatedAt) > now - LIBRARY_FACET_OPERATION_RETENTION_MS
);

const readLibraryFacetOperationTimes = (now: number): StoredLibraryFacetOperationTime[] => {
  const stored = readLocalJson<unknown>(LIBRARY_FACET_OPERATION_TIMES_KEY, []);
  if (!Array.isArray(stored)) return [];
  const entries = stored.filter(entry => validStoredLibraryFacetOperationTime(entry, now));
  if (entries.length !== stored.length) writeLocalValue(LIBRARY_FACET_OPERATION_TIMES_KEY, JSON.stringify(entries));
  return entries.slice(-MAX_LIBRARY_FACET_OPERATION_TIMES);
};

const persistLibraryFacetOperationTime = (
  entries: readonly StoredLibraryFacetOperationTime[],
  entry: StoredLibraryFacetOperationTime,
): boolean => writeLocalValue(LIBRARY_FACET_OPERATION_TIMES_KEY, JSON.stringify([
  ...entries.filter(candidate => candidate.logicalOperationId !== entry.logicalOperationId && candidate.opId !== entry.opId),
  entry,
].slice(-MAX_LIBRARY_FACET_OPERATION_TIMES)));

const rememberPendingLibraryFacetOperationTime = (entry: StoredLibraryFacetOperationTime): void => {
  pendingLibraryFacetOperationTimes.delete(entry.logicalOperationId);
  pendingLibraryFacetOperationTimes.set(entry.logicalOperationId, entry);
  while (pendingLibraryFacetOperationTimes.size > MAX_LIBRARY_FACET_OPERATION_TIMES) {
    const oldest = pendingLibraryFacetOperationTimes.keys().next().value;
    if (oldest === undefined) break;
    pendingLibraryFacetOperationTimes.delete(oldest);
  }
};

const facetNonce = (): string => {
  const uuid = globalThis.crypto?.randomUUID?.().replace(/-/g, '');
  return uuid && /^[A-Za-z0-9_-]{8,32}$/.test(uuid) ? uuid : createLibraryFacetOperationId().replace(/[^A-Za-z0-9_-]/g, '').slice(-32).padEnd(8, '0');
};

const facetV2OperationId = async (timestamp: number, nonce: string): Promise<string> => {
  const source = new TextEncoder().encode(`library-facet-v2:${timestamp}:${nonce}`);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', source);
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  return `v2:${timestamp}:${nonce}:${hex}`;
};

const normalizeLibraryFacetOperationId = (operationId: string): string => operationId.startsWith('v2:')
  ? operationId
  : normalizeCardOperationId(operationId);

async function libraryFacetOperation(operationId?: string, value?: string): Promise<{
  opId: string;
  operationCreatedAt?: string;
}> {
  const now = Date.now();
  const entries = readLibraryFacetOperationTimes(now);
  const suppliedV2 = operationId?.startsWith('v2:') === true;
  const logicalOperationId = operationId
    ? (suppliedV2 ? normalizeLibraryFacetOperationId(operationId) : normalizeCardOperationId(operationId))
    : `new-${now}-${facetNonce()}`;
  const previous = entries.find(entry => suppliedV2
    ? entry.opId === logicalOperationId
    : entry.logicalOperationId === logicalOperationId);
  if (previous) return { opId: previous.opId, operationCreatedAt: previous.operationCreatedAt };
  const pending = Array.from(pendingLibraryFacetOperationTimes.values()).find(entry => suppliedV2
    ? entry.opId === logicalOperationId
    : entry.logicalOperationId === logicalOperationId);
  if (pending) {
    if (!persistLibraryFacetOperationTime(entries, pending)) {
      throw new Error('Library facet operation could not be stored safely. Retry when browser storage is available.');
    }
    pendingLibraryFacetOperationTimes.delete(pending.logicalOperationId);
    return { opId: pending.opId, operationCreatedAt: pending.operationCreatedAt };
  }
  if (suppliedV2 && value === undefined) {
    throw new Error('Library facet operation timestamp is unavailable. Start a new operation.');
  }
  const parsed = value ? new Date(value) : new Date(now);
  if (!Number.isFinite(parsed.getTime()) || parsed.getTime() > now || parsed.getTime() <= now - LIBRARY_FACET_OPERATION_RETENTION_MS) {
    throw new Error('Library facet operation timestamp is invalid.');
  }
  const createdAt = parsed.toISOString();
  const opId = suppliedV2 ? logicalOperationId : await facetV2OperationId(parsed.getTime(), facetNonce());
  const entry = { logicalOperationId, opId, operationCreatedAt: createdAt };
  if (!persistLibraryFacetOperationTime(entries, entry)) {
    rememberPendingLibraryFacetOperationTime(entry);
    throw new Error('Library facet operation could not be stored safely. Retry when browser storage is available.');
  }
  return { opId, operationCreatedAt: createdAt };
}

export function createLibraryFacetOperationId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  libraryFacetOperationSequence += 1;
  return `facet-${Date.now().toString(36)}-${libraryFacetOperationSequence.toString(36)}`;
}

export function deriveLibraryFacetOperationId(operationId: string, suffix: string): string {
  return normalizeCardOperationId(`facet:${operationId}:${suffix}`);
}

type LibraryFacetMutationRequest =
  | { op: 'delta'; ownerId: string; opId: string; operationCreatedAt?: string; delta: Record<string, number>; libraryEpoch?: number }
  | { op: 'clear'; ownerId: string; opId: string; operationCreatedAt?: string };

class LibraryFacetCallableResponseError extends Error {
  readonly code = 'failed-precondition';

  constructor() {
    super('The protected library facet service returned an invalid result.');
    this.name = 'LibraryFacetCallableResponseError';
  }
}

const parseLibraryFacetCallableResponse = (value: unknown): LibraryFacets => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new LibraryFacetCallableResponseError();
  const source = value as Record<string, unknown>;
  if (Object.keys(source).length !== 2 || typeof source.complete !== 'boolean'
    || !source.categories || typeof source.categories !== 'object' || Array.isArray(source.categories)) {
    throw new LibraryFacetCallableResponseError();
  }
  const categorySource = source.categories as Record<string, unknown>;
  const keys = Object.keys(categorySource);
  if (keys.length > 256 || keys.some(category => category.length < 1 || category.length > 128
    || ['__proto__', 'constructor', 'prototype'].includes(category)
    || !Number.isSafeInteger(categorySource[category])
    || Number(categorySource[category]) < 0
    || Number(categorySource[category]) > Number.MAX_SAFE_INTEGER)) {
    throw new LibraryFacetCallableResponseError();
  }
  return { categories: Object.fromEntries(keys.map(category => [category, Number(categorySource[category])])), complete: source.complete };
};

async function callLibraryFacetMutation(
  userId: string,
  request: LibraryFacetMutationRequest,
): Promise<LibraryFacets> {
  return runProtectedFunction(protectedFunctionsCapability, 'Library facet sync', async () => {
    if (!firebaseApp) throw Object.assign(new Error('Firebase app is unavailable.'), { code: 'failed-precondition' });
    if (auth?.currentUser?.uid !== userId) {
      throw new ProtectedFunctionError({
        message: 'Library facet sync stopped because the active account changed. Retry after sign-in settles.',
        kind: 'authentication',
        code: 'owner-mismatch',
        retryable: false,
      });
    }
    const { httpsCallable } = await import('firebase/functions');
    const callable = httpsCallable<LibraryFacetMutationRequest, unknown>(
      await getSonFlashFunctions(firebaseApp),
      'updateLibraryFacets',
    );
    if (auth?.currentUser?.uid !== userId) {
      throw new ProtectedFunctionError({
        message: 'Library facet sync stopped because the active account changed. Retry after sign-in settles.',
        kind: 'authentication',
        code: 'owner-mismatch',
        retryable: false,
      });
    }
    const response = await callable(request);
    return parseLibraryFacetCallableResponse(response.data);
  });
}

export async function clearLibraryFacets(
  db: Firestore,
  userId: string,
  opId?: string,
  operationCreatedAt?: string,
): Promise<LibraryFacets> {
  void db;
  const operation = await libraryFacetOperation(opId, operationCreatedAt);
  return callLibraryFacetMutation(userId, {
    op: 'clear',
    ownerId: userId,
    ...operation,
  });
}

export async function fetchLibraryStats(
  db: Firestore,
  userId: string,
  targetLanguage?: CardLanguageCode | null,
): Promise<LibraryStats & { dueAsOfDate: string }> {
  // Course-scoped, matching the `where('language', '==', ...)` convention
  // filterConstraints already applies to every other card query; an absent
  // targetLanguage (no active course resolved yet) keeps the unscoped count.
  const courseFilters: Pick<CardQueryState, 'targetLanguage'> = targetLanguage ? { targetLanguage } : {};
  const languageConstraints: QueryConstraint[] = targetLanguage ? [where('language', '==', targetLanguage)] : [];
  const dueAsOfDate = localDateKey(new Date());
  const [total, reviewedSnapshot, easy, good, hard, explicitlyUnrated, bookmarked, due] = await Promise.all([
    countCards(db, userId, { ...EMPTY_FILTERS, ...courseFilters }),
    getCount(query(cardsCollection(db, userId), ...languageConstraints, where('reviews', '>', 0))),
    countCards(db, userId, { ...EMPTY_FILTERS, ...courseFilters, difficulty: 'easy' }),
    countCards(db, userId, { ...EMPTY_FILTERS, ...courseFilters, difficulty: 'good' }),
    countCards(db, userId, { ...EMPTY_FILTERS, ...courseFilters, difficulty: 'hard' }),
    countCards(db, userId, { ...EMPTY_FILTERS, ...courseFilters, difficulty: 'unrated' }),
    countCards(db, userId, { ...EMPTY_FILTERS, ...courseFilters, bookmarkedOnly: true }),
    countCards(db, userId, { ...EMPTY_FILTERS, ...courseFilters, difficulty: 'due' }),
  ]);
  const legacyUnindexed = Math.max(0, total - easy - good - hard - explicitlyUnrated);
  const unrated = explicitlyUnrated + legacyUnindexed;
  return { total, reviewed: reviewedSnapshot.data().count, easy, good, hard, unrated, bookmarked, due, dueAsOfDate, legacyUnindexed };
}

/** One aggregate read used when only the local-day due count has expired. */
export async function fetchLibraryDueCount(
  db: Firestore,
  userId: string,
  targetLanguage?: CardLanguageCode | null,
): Promise<{ due: number; dueAsOfDate: string }> {
  const dueAsOfDate = localDateKey(new Date());
  return {
    due: await countCards(db, userId, {
      ...EMPTY_FILTERS,
      ...(targetLanguage ? { targetLanguage } : {}),
      difficulty: 'due',
    }),
    dueAsOfDate,
  };
}

export async function fetchPracticeCards(
  db: Firestore,
  userId: string,
  maximum = 50,
  options: PracticeCardOptions = {},
): Promise<CardData[]> {
  const maximumCards = Math.max(1, Math.min(100, Math.floor(maximum)));
  const read = options.offline ? getDocsFromCache : getDocs;
  const maxNewPracticeCards = 5;
  const now = options.now ?? new Date();
  const languageConstraint: QueryConstraint[] = options.targetLanguage
    ? [where('language', '==', options.targetLanguage)]
    : [];
  const deckConstraints = practiceDeckConstraints(options.customDeck ?? ALL_PRACTICE_DECK_SCOPE);
  let dueCards: CardData[] = [];
  let queueError: unknown;
  try {
    const dueSnapshot = await read(query(
      cardsCollection(db, userId),
      ...languageConstraint,
      ...deckConstraints,
      where('nextReviewDate', '<=', now.toISOString()),
      orderBy('nextReviewDate', 'asc'),
      limit(maximumCards),
    ));
    dueCards = dueSnapshot.docs.map(card => normalizeCardData(card.data() as Partial<CardData>, card.id));
  } catch (error) {
    queueError = error;
    console.warn('Due-card query unavailable; using the bounded fallback pool.', error);
  }

  if (options.includeFuture === false) {
    let newCards: CardData[] = [];
    if (dueCards.length < maximumCards) {
      try {
        const newSnapshot = await read(query(
          cardsCollection(db, userId),
          ...languageConstraint,
          ...deckConstraints,
          where('difficulty', '==', 'unrated'),
          orderBy('createdAt', 'desc'),
          limit(Math.min(maxNewPracticeCards, maximumCards - dueCards.length)),
        ));
        newCards = newSnapshot.docs.map(card => normalizeCardData(card.data() as Partial<CardData>, card.id));
      } catch (error) {
        queueError = error;
        console.warn('New-card query unavailable; continuing with due cards only.', error);
      }
    }
    const scheduledCards = prioritizePracticeCards(dueCards, newCards, maximumCards);
    if (scheduledCards.length === 0 && queueError) throw queueError;
    return scheduledCards;
  }

  let scheduledCards = dueCards;
  let weakCards: CardData[] = [];
  if (scheduledCards.length < maximumCards) {
    try {
      const weakSnapshot = await read(query(
        cardsCollection(db, userId),
        ...languageConstraint,
        ...deckConstraints,
        where('difficulty', '==', 'hard'),
        orderBy('createdAt', 'desc'),
        orderBy(documentId(), 'desc'),
        limit(maximumCards),
      ));
      weakCards = weakSnapshot.docs.map(card => normalizeCardData(card.data() as Partial<CardData>, card.id));
    } catch (error) {
      queueError = error;
      console.warn('Weak-card query unavailable; continuing with reviewed cards.', error);
    }
  }
  scheduledCards = prioritizePracticeCards(scheduledCards, weakCards, maximumCards);

  let newCards: CardData[] = [];
  if (scheduledCards.length < maximumCards) {
    try {
      const newSnapshot = await read(query(
        cardsCollection(db, userId),
        ...languageConstraint,
        ...deckConstraints,
        where('difficulty', '==', 'unrated'),
        orderBy('createdAt', 'desc'),
        limit(Math.min(maxNewPracticeCards, maximumCards - scheduledCards.length)),
      ));
      newCards = newSnapshot.docs.map(card => normalizeCardData(card.data() as Partial<CardData>, card.id));
    } catch (error) {
      queueError = error;
      console.warn('New-card query unavailable; continuing with rotated cards.', error);
    }
  }
  scheduledCards = prioritizePracticeCards(scheduledCards, newCards, maximumCards);

  let reviewedCards: CardData[] = [];
  if (scheduledCards.length < maximumCards) {
    try {
      const reviewedSnapshot = await read(query(
        cardsCollection(db, userId),
        ...languageConstraint,
        ...deckConstraints,
        where('difficulty', 'in', ['good', 'easy']),
        orderBy('createdAt', 'desc'),
        orderBy(documentId(), 'desc'),
        limit(maximumCards - scheduledCards.length),
      ));
      reviewedCards = reviewedSnapshot.docs.map(card => normalizeCardData(card.data() as Partial<CardData>, card.id));
    } catch (error) {
      queueError = error;
      console.warn('Reviewed-card query unavailable; continuing with rotated cards.', error);
    }
  }
  scheduledCards = prioritizePracticeCards(scheduledCards, reviewedCards, maximumCards);

  if (scheduledCards.length >= maximumCards) return scheduledCards;

  const sampleSize = Math.min(100, Math.max(maximumCards, (maximumCards - scheduledCards.length) * 2));
  const pivot = createDailyPracticePivot(userId, now);
  const rotatedSnapshot = await read(query(
    cardsCollection(db, userId),
    ...languageConstraint,
    ...deckConstraints,
    orderBy(documentId(), 'asc'),
    startAt(pivot),
    limit(sampleSize),
  ));
  const rotatedCards = rotatedSnapshot.docs.map(card => normalizeCardData(card.data() as Partial<CardData>, card.id));

  // The rotated page can run off the end of the collection before filling
  // sampleSize, but prioritizePracticeCards below only keeps the first
  // maximumCards cards anyway. A wrap-around query that starts from the
  // beginning is only worth its read cost when the combined pool is still
  // short of that cap; otherwise every card it would return is discarded.
  if (rotatedCards.length < sampleSize && scheduledCards.length + rotatedCards.length < maximumCards) {
    const wrappedSnapshot = await read(query(
      cardsCollection(db, userId),
      ...languageConstraint,
      ...deckConstraints,
      orderBy(documentId(), 'asc'),
      limit(sampleSize - rotatedCards.length),
    ));
    rotatedCards.push(...wrappedSnapshot.docs.map(card => normalizeCardData(card.data() as Partial<CardData>, card.id)));
  }

  return prioritizePracticeCards(scheduledCards, rotatedCards, maximumCards);
}

function legacyWordVariants(word: string): string[] {
  const preservedCase = word.normalize('NFKC').trim().replace(/\s+/g, ' ');
  const normalized = normalizePrefixSearch(preservedCase);
  if (!normalized) return [];
  const titleCase = normalized.charAt(0).toLocaleUpperCase('en-US') + normalized.slice(1);
  return [...new Set([
    preservedCase,
    normalized,
    titleCase,
    normalized.toLocaleUpperCase('en-US'),
  ].filter(Boolean))];
}

function explicitCardLibraryEpoch(card: Partial<CardData>): number | null {
  if (!Object.prototype.hasOwnProperty.call(card, 'libraryEpoch')) return null;
  return Number.isSafeInteger(card.libraryEpoch) && Number(card.libraryEpoch) >= 0
    ? Number(card.libraryEpoch)
    : Number.NaN;
}

const CARD_MATCHES_PER_WORD_LIMIT = 20;

function requestedLibraryEpoch(
  libraryEpoch: number | undefined,
): number | null {
  if (libraryEpoch === undefined) return 0;
  return Number.isSafeInteger(libraryEpoch) && libraryEpoch >= 0
    ? libraryEpoch
    : null;
}

const requestedCardTargetLanguage = (
  card: Pick<CardData, 'language'> | null,
): CardData['language'] | null => {
  if (!card || card.language === undefined) return 'en';
  const target = effectiveIdentityTargetLanguage(card);
  return target;
};

const cardMatchesTargetLanguage = (
  card: Partial<CardData>,
  targetLanguage: CardData['language'],
): boolean => effectiveIdentityTargetLanguage(card) === targetLanguage;

function cardHasExplicitLibraryEpoch(
  card: Partial<CardData>,
  libraryEpoch: number,
): boolean {
  return explicitCardLibraryEpoch(card) === libraryEpoch;
}

/** Reads the authoritative document by its immutable card id for conflict recovery. */
export async function findCardById(
  db: Firestore,
  userId: string,
  cardId: string,
): Promise<CardData | null> {
  if (!cardId) return null;
  const snapshot = await getDoc(doc(cardsCollection(db, userId), cardId));
  return snapshot.exists()
    ? normalizeCardData(snapshot.data() as Partial<CardData>, snapshot.id)
    : null;
}

/** Hydrates only the cards explicitly confirmed for one catalog unit. */
export async function fetchCatalogUnitCards(
  db: Firestore,
  userId: string,
  {
    lexemeIds,
    targetLanguage,
    libraryEpoch,
  }: {
    lexemeIds: readonly string[];
    targetLanguage: CardLanguageCode;
    libraryEpoch: number;
  },
): Promise<Map<string, CardData>> {
  const language = effectiveIdentityTargetLanguage({ language: targetLanguage });
  if (!userId || !language || !Number.isSafeInteger(libraryEpoch) || libraryEpoch < 0
    || lexemeIds.length > 20
    || lexemeIds.some(id => typeof id !== 'string' || !id || id !== id.trim())
    || new Set(lexemeIds).size !== lexemeIds.length) {
    throw new TypeError('Invalid catalog unit card request.');
  }
  if (lexemeIds.length === 0) return new Map();

  const snapshot = await getDocsFromServer(query(
    cardsCollection(db, userId),
    where('lexemeId', 'in', [...lexemeIds]),
    where('libraryEpoch', '==', libraryEpoch),
    where('language', '==', language),
    limit(20),
  ));
  const requested = new Set(lexemeIds);
  const cards = new Map<string, CardData>();
  for (const document of snapshot.docs) {
    const raw = document.data() as Partial<CardData>;
    if (!raw.lexemeId || !requested.has(raw.lexemeId)
      || !cardHasExplicitLibraryEpoch(raw, libraryEpoch)
      || !cardMatchesTargetLanguage(raw, language)) {
      throw new TypeError('Catalog unit card query returned an unexpected card.');
    }
    const card = normalizeCardData(raw, document.id);
    const existing = cards.get(raw.lexemeId);
    cards.set(raw.lexemeId, existing ? preferCardWithLearningProgress(existing, card) : card);
  }
  return cards;
}

/**
 * Reads the plain English cards (no lexeme id) the learner holds for up to 20 words, in one server
 * query. A catalog word the learner already holds this way is studied as that card, not added again.
 */
export async function fetchPlainEnglishCardsByWords(
  db: Firestore,
  userId: string,
  { words, libraryEpoch }: { words: readonly string[]; libraryEpoch: number },
): Promise<Map<string, CardData>> {
  const normalizedWords = [...new Set(words.map(normalizePrefixSearch).filter(Boolean))];
  if (!userId || !Number.isSafeInteger(libraryEpoch) || libraryEpoch < 0 || normalizedWords.length > 20) {
    throw new TypeError('Invalid plain English card request.');
  }
  const cards = new Map<string, CardData>();
  if (normalizedWords.length === 0) return cards;
  const snapshot = await getDocsFromServer(query(
    cardsCollection(db, userId),
    where('normalizedWord', 'in', normalizedWords),
    where('libraryEpoch', '==', libraryEpoch),
    limit(normalizedWords.length * CARD_MATCHES_PER_WORD_LIMIT),
  ));
  for (const document of snapshot.docs) {
    const raw = document.data() as Partial<CardData>;
    if (raw.lexemeId || !cardHasExplicitLibraryEpoch(raw, libraryEpoch) || !cardMatchesTargetLanguage(raw, 'en')) continue;
    const card = normalizeCardData(raw, document.id);
    const key = cardWordKey(card);
    if (!normalizedWords.includes(key)) continue;
    const existing = cards.get(key);
    cards.set(key, existing ? preferCardWithLearningProgress(existing, card) : card);
  }
  return cards;
}

export async function findCardByNormalizedWord(
  db: Firestore,
  userId: string,
  word: string | Pick<CardData, 'word' | 'normalizedWord' | 'lexemeId' | 'language'>,
  libraryEpoch?: number,
): Promise<CardData | null> {
  const requestedCard = typeof word === 'string' ? null : word;
  const requestedWord = typeof word === 'string' ? word : word.normalizedWord || word.word;
  const normalizedWord = normalizePrefixSearch(requestedWord);
  const activeLibraryEpoch = requestedLibraryEpoch(libraryEpoch);
  if (activeLibraryEpoch === null) return null;
  const targetLanguage = requestedCardTargetLanguage(requestedCard);
  if (!targetLanguage) return null;
  const targetConstraint: QueryConstraint[] = targetLanguage === 'en'
    ? []
    : [where('language', '==', targetLanguage)];
  if (requestedCard?.lexemeId) {
    const snapshot = await getDocsFromServer(query(
      cardsCollection(db, userId),
      where('lexemeId', '==', requestedCard.lexemeId),
      where('libraryEpoch', '==', activeLibraryEpoch),
      ...targetConstraint,
      limit(1),
    ));
    const matched = snapshot.docs
      .filter(card => cardHasExplicitLibraryEpoch(card.data() as Partial<CardData>, activeLibraryEpoch))
      .map(card => normalizeCardData(card.data() as Partial<CardData>, card.id))
      .filter(card => cardMatchesTargetLanguage(card, targetLanguage))
      .find(card => cardLogicalKey(card) === `lexeme:${requestedCard.lexemeId}`);
    return matched ?? null;
  }
  const normalizedSnapshot = await getDocsFromServer(query(
    cardsCollection(db, userId),
    where('normalizedWord', '==', normalizedWord),
    where('libraryEpoch', '==', activeLibraryEpoch),
    ...targetConstraint,
    limit(CARD_MATCHES_PER_WORD_LIMIT),
  ));
  const normalizedMatches = normalizedSnapshot.docs
    .filter(card => cardHasExplicitLibraryEpoch(
      card.data() as Partial<CardData>,
      activeLibraryEpoch,
    ));
  if (normalizedMatches.length > 0) {
    return normalizedMatches
      .map(card => normalizeCardData(card.data() as Partial<CardData>, card.id))
      .filter(card => cardMatchesTargetLanguage(card, targetLanguage))
      .reduce(preferCardWithLearningProgress);
  }

  if (activeLibraryEpoch !== 0) return null;

  const exactWordSnapshot = await getDocsFromServer(query(
    cardsCollection(db, userId),
    where('word', 'in', legacyWordVariants(requestedWord)),
    ...targetConstraint,
    limit(CARD_MATCHES_PER_WORD_LIMIT),
  ));
  const exactWordMatches = exactWordSnapshot.docs
    .filter(card => explicitCardLibraryEpoch(card.data() as Partial<CardData>) === null)
    .filter(card => cardMatchesTargetLanguage(card.data() as Partial<CardData>, targetLanguage));
  if (exactWordMatches.length > 0) {
    await Promise.all(exactWordMatches.map(card =>
      repairNormalizedWord(db, userId, card, normalizedWord)));
    return exactWordMatches
      .map(card => normalizeCardData(card.data() as Partial<CardData>, card.id))
      .filter(card => cardMatchesTargetLanguage(card, targetLanguage))
      .reduce(preferCardWithLearningProgress);
  }

  return null;
}

export async function findCardsByNormalizedWords(
  db: Firestore,
  userId: string,
  words: string[],
  libraryEpoch?: number,
  targetLanguage?: string,
): Promise<Map<string, CardData>> {
  const normalizedWords = [...new Set(words.map(normalizePrefixSearch).filter(Boolean))];
  const requestedWords = new Set(normalizedWords);
  const matches = new Map<string, CardData>();
  const activeLibraryEpoch = requestedLibraryEpoch(libraryEpoch);
  if (activeLibraryEpoch === null) return matches;
  const requestedTargetLanguage = targetLanguage === undefined
    ? undefined
    : effectiveIdentityTargetLanguage({ language: targetLanguage });
  if (targetLanguage !== undefined && !requestedTargetLanguage) return matches;
  const targetConstraint: QueryConstraint[] = requestedTargetLanguage === undefined
    || requestedTargetLanguage === 'en'
    ? []
    : [where('language', '==', requestedTargetLanguage)];
  const remember = (card: CardData) => {
    if (requestedTargetLanguage && !cardMatchesTargetLanguage(card, requestedTargetLanguage)) return;
    const key = cardWordKey(card);
    if (!requestedWords.has(key)) return;
    const existing = matches.get(key);
    matches.set(key, existing ? preferCardWithLearningProgress(existing, card) : card);
  };
  for (let offset = 0; offset < normalizedWords.length; offset += 30) {
    const chunk = normalizedWords.slice(offset, offset + 30);
    const snapshot = await getDocs(query(
      cardsCollection(db, userId),
      where('normalizedWord', 'in', chunk),
      where('libraryEpoch', '==', activeLibraryEpoch),
      ...targetConstraint,
      limit(chunk.length * CARD_MATCHES_PER_WORD_LIMIT),
    ));
    snapshot.docs
      .filter(card => cardHasExplicitLibraryEpoch(
        card.data() as Partial<CardData>,
        activeLibraryEpoch,
      ))
      .forEach(card => {
        const data = normalizeCardData(card.data() as Partial<CardData>, card.id);
        remember(data);
      });
  }

  if (activeLibraryEpoch !== 0) return matches;

  const missingWords = new Set(normalizedWords.filter(word => !matches.has(word)));
  const legacyVariants = [...new Set(words.flatMap(legacyWordVariants))]
    .filter(word => missingWords.has(normalizePrefixSearch(word)));
  for (let offset = 0; offset < legacyVariants.length; offset += 30) {
    const chunk = legacyVariants.slice(offset, offset + 30);
    const snapshot = await getDocs(query(
      cardsCollection(db, userId),
      where('word', 'in', chunk),
      ...targetConstraint,
      limit(chunk.length * CARD_MATCHES_PER_WORD_LIMIT),
    ));
    const currentMatches = snapshot.docs
      .filter(card => explicitCardLibraryEpoch(card.data() as Partial<CardData>) === null);
    await Promise.all(currentMatches.map(async card => {
      const normalizedWord = normalizePrefixSearch(String((card.data() as Partial<CardData>).word ?? ''));
      await repairNormalizedWord(db, userId, card, normalizedWord);
      remember(normalizeCardData(card.data() as Partial<CardData>, card.id));
    }));
  }
  return matches;
}

export interface CreateCardIfAbsentResult {
  card: CardData;
  created: boolean;
  restored?: true;
}

export interface CreateCardV2IfAbsentResult extends CreateCardIfAbsentResult {
  gamification: AuthoritativeGamification | null;
}

export type CardMutationPreconditionReason =
  | 'stale-library-epoch'
  | 'future-library-epoch'
  | 'deleted'
  | 'identity-conflict';

export interface CreateCardIfAbsentOptions {
  libraryEpoch?: number;
  baseRevision?: number;
  opId?: string;
  operationCreatedAt?: string;
  restore?: true;
}

export interface CreateCardV2IfAbsentOptions extends Omit<CreateCardIfAbsentOptions, 'restore' | 'opId'> {
  opId: string;
  timeZone: string;
}

export class CardMutationPreconditionError extends Error {
  constructor(public readonly reason: CardMutationPreconditionReason) {
    super(`Card mutation rejected: ${reason}.`);
    this.name = 'CardMutationPreconditionError';
  }
}

const normalizedLibraryEpoch = (value: unknown): number =>
  Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : 0;

const nextProtocolCounter = (value: number, field: string): number => {
  if (!Number.isSafeInteger(value) || value < 0 || value >= MAX_PROTOCOL_COUNTER) {
    throw new RangeError(`${field} cannot be advanced beyond the maximum safe integer.`);
  }
  return value + 1;
};

const normalizeCardForMutation = (
  card: Partial<CardData>,
  cardId: string,
): CardData => Object.fromEntries(
  Object.entries(normalizeCardData(card, cardId))
    .filter(([, value]) => value !== undefined),
  ) as unknown as CardData;

const prepareTargetAwareCardForCreate = (
  card: CardData,
  options: CreateCardIfAbsentOptions,
): CardData => {
  // Plain target-scoped cards use the additive target identity. Canonical
  // lexeme cards still go through the stricter tuple validation. Card
  // creation always writes an explicit language (defaulting to the legacy
  // English target) so course-scoped queries never depend on a missing
  // field meaning "en".
  if (!card.lexemeId && !card.senseKey && card.normalizedLemma === undefined) {
    const language = card.language || 'en';
    const { language: _existingLanguage, ...legacyIdentityFields } = card;
    return {
      ...prepareCardForCreate(legacyIdentityFields as CardData, options),
      language,
    };
  }
  return prepareCardForCreate(card, options);
};

const libraryStateRef = (db: Firestore, userId: string) =>
  doc(db, 'users', userId, 'profile', 'library_state');

const cardTombstoneRef = (db: Firestore, userId: string, cardId: string) =>
  doc(db, 'users', userId, 'card_tombstones', cardId);

/**
 * Reads the server-owned library generation and the generation of a clear that has
 * not finished yet. Missing v1 state is epoch zero with no clear pending.
 */
export async function getLibraryState(
  db: Firestore,
  userId: string,
): Promise<{ libraryEpoch: number; clearPendingEpoch: number | null }> {
  const snapshot = await getDoc(libraryStateRef(db, userId));
  const data = snapshot.exists() ? snapshot.data() as Record<string, unknown> : {};
  const pending = data.clearPendingEpoch;
  return {
    libraryEpoch: normalizedLibraryEpoch(data.libraryEpoch),
    clearPendingEpoch: Number.isSafeInteger(pending) && Number(pending) >= 0 ? Number(pending) : null,
  };
}

/**
 * Reads the server-owned library generation. Missing v1 state is epoch zero.
 */
export async function getLibraryEpoch(db: Firestore, userId: string): Promise<number> {
  return (await getLibraryState(db, userId)).libraryEpoch;
}

/**
 * Atomically advances the library generation before a destructive reset.
 * Flushers can reject every pending operation carrying an older epoch.
 * The new generation is also recorded as a pending clear until
 * settleLibraryClear removes it, so a clear that stops after this point can
 * be finished later.
 */
export async function incrementLibraryEpoch(db: Firestore, userId: string): Promise<number> {
  const stateRef = libraryStateRef(db, userId);
  return runTransaction(db, async transaction => {
    const snapshot = await transaction.get(stateRef);
    const current = snapshot.exists()
      ? normalizedLibraryEpoch((snapshot.data() as Record<string, unknown>).libraryEpoch)
      : 0;
    const next = nextProtocolCounter(current, 'libraryEpoch');
    transaction.set(
      stateRef,
      { libraryEpoch: next, schemaVersion: 2, clearPendingEpoch: next },
      { merge: true },
    );
    return next;
  });
}

/**
 * Marks the clear of one library generation as finished. A newer clear keeps
 * its own pending marker.
 */
export async function settleLibraryClear(db: Firestore, userId: string, libraryEpoch: number): Promise<void> {
  const stateRef = libraryStateRef(db, userId);
  await runTransaction(db, async transaction => {
    const snapshot = await transaction.get(stateRef);
    if (!snapshot.exists() || (snapshot.data() as Record<string, unknown>).clearPendingEpoch !== libraryEpoch) return;
    transaction.update(stateRef, { clearPendingEpoch: deleteField() });
  });
}

export type ApplyCardPatchResult =
  | { applied: true; revision: number }
  | { applied: false; reason: 'stale-library-epoch' | 'future-library-epoch' | 'missing' }
  | { applied: false; reason: 'revision-conflict'; currentRevision: number };

export async function applyCardPatchIfCurrent(
  db: Firestore,
  userId: string,
  command: {
    cardId: string;
    fields: Partial<CardData>;
    fieldMask: readonly (keyof CardData)[];
    baseRevision: number;
    libraryEpoch: number;
    requireIdentityReservation?: boolean;
  },
): Promise<ApplyCardPatchResult> {
  const stateRef = libraryStateRef(db, userId);
  const cardRef = doc(db, 'users', userId, 'cards', command.cardId);
  return runTransaction(db, async transaction => {
    const stateSnapshot = await transaction.get(stateRef);
    const serverEpoch = stateSnapshot.exists()
      ? normalizedLibraryEpoch((stateSnapshot.data() as Record<string, unknown>).libraryEpoch)
      : 0;
    if (command.libraryEpoch < serverEpoch) return { applied: false, reason: 'stale-library-epoch' };
    if (command.libraryEpoch > serverEpoch) return { applied: false, reason: 'future-library-epoch' };

    const cardSnapshot = await transaction.get(cardRef);
    if (!cardSnapshot.exists()) return { applied: false, reason: 'missing' };
    const storedCard = cardSnapshot.data() as Partial<CardData>;
    if (storedCard.language !== undefined && !normalizeCardLanguage(storedCard.language)) {
      throw new CardMutationPreconditionError('identity-conflict');
    }
    const storedEpoch = explicitCardLibraryEpoch(storedCard);
    // A reset makes pre-reset cards stale by design. Normal patches must not
    // revive them in the new epoch; an explicit create/re-import can do that.
    if (storedEpoch === null && serverEpoch > 0) {
      return { applied: false, reason: 'stale-library-epoch' };
    }
    if (storedEpoch !== null) {
      if (!Number.isSafeInteger(storedEpoch) || storedEpoch > serverEpoch) {
        return { applied: false, reason: 'future-library-epoch' };
      }
      if (storedEpoch < serverEpoch) {
        return { applied: false, reason: 'stale-library-epoch' };
      }
    }
    let patch = selectMutableCardPatch(command.fields, command.fieldMask);
    const hasStoredIdentity = typeof storedCard.normalizedWord === 'string'
      && storedCard.normalizedWord.length > 0;
    const patchesNormalizedWord = Object.prototype.hasOwnProperty.call(patch, 'normalizedWord');
    if (
      hasStoredIdentity
      && patchesNormalizedWord
      && patch.normalizedWord !== storedCard.normalizedWord
    ) {
      throw new CardMutationPreconditionError('identity-conflict');
    }
    const patchesWord = Object.prototype.hasOwnProperty.call(patch, 'word');
    const effectiveWord = patchesWord ? patch.word : storedCard.word;
    if (
      (
        hasStoredIdentity
        && normalizeCardWord(storedCard.word) !== normalizeCardWord(storedCard.normalizedWord)
      )
      || (patchesWord && patch.word !== storedCard.word)
    ) {
      throw new CardMutationPreconditionError('identity-conflict');
    }

    const currentRevision = normalizedLibraryEpoch(storedCard.revision);
    const nextRevision = nextProtocolCounter(currentRevision, 'revision');
    const isCurrentProtocolCard = storedCard.schemaVersion === 2
      && Number.isSafeInteger(storedCard.revision)
      && storedEpoch !== null
      && storedEpoch === serverEpoch;
    const needsIdentityClaim = command.requireIdentityReservation === true
      || !isCurrentProtocolCard
      || (!hasStoredIdentity && patchesNormalizedWord);
    const hasRevisionConflict = command.baseRevision !== currentRevision;
    const alreadyHasPatch = hasRevisionConflict
      && cardAlreadyHasPatch(storedCard, command.fields, command.fieldMask);
    if (hasRevisionConflict && (!alreadyHasPatch || !needsIdentityClaim)) {
      if (alreadyHasPatch) {
        return { applied: true, revision: currentRevision };
      }
      return { applied: false, reason: 'revision-conflict', currentRevision };
    }

    let sanitizedLegacyCard: CardData | null = null;
    if (!isCurrentProtocolCard) {
      sanitizedLegacyCard = normalizeCardForMutation({
        ...storedCard,
        ...patch,
        id: command.cardId,
        ...(hasStoredIdentity ? { normalizedWord: storedCard.normalizedWord } : {}),
      }, command.cardId);
    }

    if (needsIdentityClaim) {
      const identityToClaim = hasStoredIdentity
        ? normalizeCardWord(storedCard.normalizedWord)
        : normalizeCardWord(
          isCurrentProtocolCard ? patch.normalizedWord : sanitizedLegacyCard?.normalizedWord,
        );
      if (
        !identityToClaim
        || normalizeCardWord(effectiveWord) !== identityToClaim
        || (
          !hasStoredIdentity
          && (typeof storedCard.word !== 'string' || storedCard.word !== identityToClaim)
        )
      ) {
        throw new CardMutationPreconditionError('identity-conflict');
      }
      if (hasStoredIdentity && identityToClaim !== storedCard.normalizedWord) {
        throw new CardMutationPreconditionError('identity-conflict');
      }
      if (isCurrentProtocolCard && !hasStoredIdentity) {
        patch = { ...patch, normalizedWord: identityToClaim };
      } else if (sanitizedLegacyCard) {
        sanitizedLegacyCard = {
          ...sanitizedLegacyCard,
          normalizedWord: identityToClaim,
        };
        if (!hasStoredIdentity) {
          patch = { ...patch, normalizedWord: identityToClaim };
        }
      }
      const reservation = {
        schemaVersion: 1 as const,
        cardId: command.cardId,
        normalizedWord: identityToClaim,
        ...(
          normalizeCardLanguage(storedCard.language) && normalizeCardLanguage(storedCard.language) !== 'en'
            ? { targetLanguage: normalizeCardLanguage(storedCard.language) }
            : {}
        ),
      };
      const reservationTargetLanguage = 'targetLanguage' in reservation
        ? reservation.targetLanguage
        : undefined;
      const reservationRef = doc(
        db,
        'users',
        userId,
        'card_reservations',
        createCardIdentityReservationId(identityToClaim, reservationTargetLanguage),
      );
      const reservationSnapshot = await transaction.get(reservationRef);
      if (
        reservationSnapshot.exists()
        && !isMatchingCardIdentityReservation(
          reservationSnapshot.data(),
          reservation,
        )
      ) {
        throw new CardMutationPreconditionError('identity-conflict');
      }
      if (!reservationSnapshot.exists()) {
        transaction.set(reservationRef, reservation, { merge: false });
      }
    }

    if (hasRevisionConflict) {
      if (alreadyHasPatch) {
        return { applied: true, revision: currentRevision };
      }
      return { applied: false, reason: 'revision-conflict', currentRevision };
    }

    if (isCurrentProtocolCard && Object.keys(patch).length > 0) {
      transaction.set(cardRef, {
        ...patch,
        revision: nextRevision,
        updatedAt: serverTimestamp(),
      }, { merge: true });
    } else if (!isCurrentProtocolCard) {
      const legacyPatch = {
        ...patch,
        // Upgrade only the protocol and identity fields required for this
        // write. Do not materialize normalized review defaults from
        // normalizeCardForMutation into a client patch.
        ...(storedCard.id === command.cardId ? {} : { id: command.cardId }),
        schemaVersion: 2 as const,
        revision: nextRevision,
        libraryEpoch: serverEpoch,
        updatedAt: serverTimestamp(),
      };
      transaction.set(cardRef, legacyPatch, { merge: true });
    }
    return {
      applied: true,
      revision: isCurrentProtocolCard && Object.keys(patch).length === 0
        ? currentRevision
        : nextRevision,
    };
  });
}

export type DeleteCardWithTombstoneResult =
  // `deletedCard` is the card as it stood when a conflicting revision was rebased onto; only that recovery sets it.
  | { deleted: true; tombstone: CardTombstone; deletedCard?: CardData }
  | { deleted: false; reason: 'stale-library-epoch' | 'future-library-epoch' }
  | { deleted: false; reason: 'revision-conflict'; currentRevision: number; currentCard?: CardData };

export async function deleteCardWithTombstone(
  db: Firestore,
  userId: string,
  command: {
    cardId: string;
    opId: string;
    libraryEpoch: number;
    baseRevision: number;
  },
): Promise<DeleteCardWithTombstoneResult> {
  const operationId = normalizeCardOperationId(command.opId);
  const deleteCommand: BulkCardDeleteCommand = {
    cardId: command.cardId,
    baseRevision: command.baseRevision,
    opId: operationId,
  };
  let result: BulkCardMutationItemResult | undefined;
  try {
    [result] = await bulkMutateCardsViaCallable(db, userId, command.libraryEpoch, [], [deleteCommand]);
  } catch (cause) {
    if (cause instanceof BulkMutationEpochConflictError) {
      return { deleted: false, reason: cause.reason };
    }
    throw cause;
  }
  if (!result || result.cardId !== command.cardId || result.op !== 'delete') {
    throw new Error('The protected bulk mutation service returned an invalid delete result.');
  }
  if (!result.applied) {
    return {
      deleted: false,
      reason: 'revision-conflict',
      currentRevision: result.currentRevision,
      ...(result.currentCard ? { currentCard: result.currentCard } : {}),
    };
  }
  return {
    deleted: true,
    tombstone: {
      cardId: result.cardId,
      opId: result.opId,
      libraryEpoch: result.libraryEpoch,
      revision: result.revision,
      deletedAt: result.deletedAt,
    },
  };
}

async function createCardIfAbsentLocally(
  db: Firestore,
  userId: string,
  card: CardData,
  options: CreateCardIfAbsentOptions = {},
): Promise<CreateCardIfAbsentResult> {
  const targetLanguage = card.language === undefined
    ? undefined
    : normalizeCardLanguage(card.language);
  if (card.language !== undefined && !targetLanguage) {
    throw new CardMutationPreconditionError('identity-conflict');
  }
  const proposedReservation = createCardIdentityReservation(
    card.normalizedWord || card.word,
    targetLanguage || undefined,
  );
  if (
    !proposedReservation.normalizedWord
    || normalizeCardWord(card.word) !== proposedReservation.normalizedWord
  ) {
    throw new CardMutationPreconditionError('identity-conflict');
  }
  const reservationRef = doc(
    db,
    'users',
    userId,
    'card_reservations',
    createCardIdentityReservationId(proposedReservation.normalizedWord, proposedReservation.targetLanguage),
  );
  const stateRef = libraryStateRef(db, userId);
  return runTransaction(db, async transaction => {
    const stateSnapshot = await transaction.get(stateRef);
    const serverEpoch = stateSnapshot.exists()
      ? normalizedLibraryEpoch((stateSnapshot.data() as Record<string, unknown>).libraryEpoch)
      : 0;
    const commandEpoch = normalizedLibraryEpoch(options.libraryEpoch);
    if (commandEpoch < serverEpoch) throw new CardMutationPreconditionError('stale-library-epoch');
    if (commandEpoch > serverEpoch) throw new CardMutationPreconditionError('future-library-epoch');

    const reservationSnapshot = await transaction.get(reservationRef);
    let reservation = proposedReservation;
    if (reservationSnapshot.exists()) {
      const storedReservation = reservationSnapshot.data();
      if (!isCardIdentityReservationForWord(
        storedReservation,
        proposedReservation.normalizedWord,
        proposedReservation.targetLanguage,
      )) {
        throw new CardMutationPreconditionError('identity-conflict');
      }
      reservation = storedReservation;
    }
    const stableCard = prepareTargetAwareCardForCreate(
      normalizeCardForMutation({
        ...card,
        id: reservation.cardId,
        normalizedWord: reservation.normalizedWord,
      }, reservation.cardId),
      options,
    );
    const cardRef = doc(db, 'users', userId, 'cards', reservation.cardId);
    const tombstoneRef = cardTombstoneRef(db, userId, reservation.cardId);
    const tombstoneSnapshot = await transaction.get(tombstoneRef);
    const existing = await transaction.get(cardRef);
    const claimReservation = () => {
      if (!reservationSnapshot.exists()) {
        transaction.set(reservationRef, proposedReservation, { merge: false });
      }
    };
    if (existing.exists()) {
      const existingData = existing.data() as Partial<CardData>;
      const existingEpoch = explicitCardLibraryEpoch(existingData);
      const isOldGeneration = (existingEpoch === null && serverEpoch > 0)
        || (existingEpoch !== null && existingEpoch < serverEpoch);
      
      if (!isOldGeneration) {
        const persistedIdentity = typeof existingData.normalizedWord === 'string'
          ? existingData.normalizedWord
          : '';
        const normalizedExisting = normalizeCardData(existingData, reservation.cardId);
        if (normalizeCardWord(existingData.word) !== reservation.normalizedWord) {
          throw new CardMutationPreconditionError('identity-conflict');
        }
        if (effectiveIdentityTargetLanguage(normalizedExisting) !== (targetLanguage || 'en')) {
          throw new CardMutationPreconditionError('identity-conflict');
        }
        if (cardWordKey(normalizedExisting) !== reservation.normalizedWord) {
          throw new CardMutationPreconditionError('identity-conflict');
        }
        if (persistedIdentity && persistedIdentity !== reservation.normalizedWord) {
          throw new CardMutationPreconditionError('identity-conflict');
        }
        if (existingEpoch !== null) {
          if (!Number.isSafeInteger(existingEpoch) || existingEpoch > serverEpoch) {
            throw new CardMutationPreconditionError('future-library-epoch');
          }
        }
        if (!persistedIdentity) {
          if (
            Object.prototype.hasOwnProperty.call(existingData, 'revision')
            && (!Number.isSafeInteger(existingData.revision) || Number(existingData.revision) < 0)
          ) {
            throw new CardMutationPreconditionError('identity-conflict');
          }
          const upgradedCard = {
            ...normalizeCardForMutation({
              ...existingData,
              id: reservation.cardId,
              normalizedWord: reservation.normalizedWord,
            }, reservation.cardId),
            schemaVersion: 2 as const,
            revision: nextProtocolCounter(normalizedLibraryEpoch(existingData.revision), 'revision'),
            libraryEpoch: serverEpoch,
          };
          claimReservation();
          transaction.set(cardRef, {
            ...upgradedCard,
            updatedAt: serverTimestamp(),
          }, { merge: false });
          return { card: upgradedCard, created: false };
        }
        claimReservation();
        return {
          card: normalizedExisting,
          created: false,
        };
      }
    }
    const tombstoneData = tombstoneSnapshot.exists()
      ? tombstoneSnapshot.data() as Record<string, unknown>
      : null;
    const tombstoneRevision = tombstoneData
      && normalizedLibraryEpoch(tombstoneData.libraryEpoch) === serverEpoch
      ? normalizedLibraryEpoch(tombstoneData.revision)
      : 0;
    const baseRevision = normalizedLibraryEpoch(options.baseRevision);
    const operationCreatedAt = Date.parse(options.operationCreatedAt ?? card.createdAt ?? '');
    const tombstoneDeletedAt = Date.parse(
      typeof tombstoneData?.deletedAt === 'string' ? tombstoneData.deletedAt : '',
    );
    const explicitlyRecreatesAfterDeletion = tombstoneRevision > 0
      && Number.isFinite(operationCreatedAt)
      && Number.isFinite(tombstoneDeletedAt)
      && operationCreatedAt > tombstoneDeletedAt;
    if (tombstoneRevision > baseRevision && !explicitlyRecreatesAfterDeletion) {
      throw new CardMutationPreconditionError('deleted');
    }
    const createdCard = tombstoneRevision > 0
      ? { ...stableCard, revision: nextProtocolCounter(tombstoneRevision, 'revision') }
      : stableCard;
    claimReservation();
    transaction.set(cardRef, {
      ...createdCard,
      updatedAt: serverTimestamp(),
    });
    return { card: createdCard, created: true };
  });
}

const hasFirestoreTimestamp = (value: unknown): boolean => {
  if (!value || typeof value !== 'object') return false;
  if ('toDate' in value && typeof (value as { toDate?: unknown }).toDate === 'function') return true;
  return Array.isArray(value)
    ? value.some(hasFirestoreTimestamp)
    : Object.values(value).some(hasFirestoreTimestamp);
};

const CARD_MUTATION_PRECONDITION_REASONS = new Set<CardMutationPreconditionReason>([
  'stale-library-epoch',
  'future-library-epoch',
  'deleted',
  'identity-conflict',
]);

const readCallableMutationReason = (error: unknown): CardMutationPreconditionReason | null => {
  if (!error || typeof error !== 'object') return null;
  const source = error as Record<string, unknown>;
  const code = typeof source.code === 'string'
    ? source.code.trim().toLowerCase().replace(/^firebase\//, '').replace(/^functions\//, '')
    : '';
  if (code !== 'failed-precondition' || !source.details || typeof source.details !== 'object') return null;
  const reason = (source.details as Record<string, unknown>).reason;
  return typeof reason === 'string' && CARD_MUTATION_PRECONDITION_REASONS.has(reason as CardMutationPreconditionReason)
    ? reason as CardMutationPreconditionReason
    : null;
};

class ProtectedCardMutationError extends ProtectedFunctionError {
  constructor(public readonly mutationReason: CardMutationPreconditionReason) {
    super({
      message: 'Card creation was rejected by a cloud mutation precondition.',
      kind: 'configuration',
      code: 'failed-precondition',
      retryable: false,
    });
    this.name = 'ProtectedCardMutationError';
  }
}

class CardCallableResponseError extends Error {
  readonly code = 'failed-precondition';

  constructor() {
    super('The protected card service returned a card that requires migration.');
    this.name = 'CardCallableResponseError';
  }
}

const parseCallableCardResponse = (value: unknown): CreateCardIfAbsentResult => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new CardCallableResponseError();
  }
  const envelope = value as Record<string, unknown>;
  if (
    (Object.keys(envelope).length !== 2
      && !(Object.keys(envelope).length === 3 && envelope.restored === true))
    || typeof envelope.created !== 'boolean'
    || (envelope.restored === true && envelope.created !== true)
    || !envelope.card
    || typeof envelope.card !== 'object'
    || Array.isArray(envelope.card)
  ) throw new CardCallableResponseError();

  const rawCard = envelope.card as Record<string, unknown>;
  if (
    hasFirestoreTimestamp(rawCard)
    || rawCard.schemaVersion !== 2
    || !Number.isSafeInteger(rawCard.revision)
    || Number(rawCard.revision) < 1
    || !Number.isSafeInteger(rawCard.libraryEpoch)
    || Number(rawCard.libraryEpoch) < 0
    || typeof rawCard.id !== 'string'
    || !rawCard.id
    || typeof rawCard.word !== 'string'
    || typeof rawCard.normalizedWord !== 'string'
    || normalizeCardWord(rawCard.word) !== normalizeCardWord(rawCard.normalizedWord)
    || normalizeCardWord(rawCard.normalizedWord).length > 256
  ) throw new CardCallableResponseError();

  const card = normalizeCardData(rawCard as Partial<CardData>, rawCard.id);
  if (card.id !== rawCard.id || card.normalizedWord !== normalizeCardWord(rawCard.normalizedWord)) {
    throw new CardCallableResponseError();
  }
  return { created: envelope.created, card, ...(envelope.restored === true ? { restored: true } : {}) };
};

const parseAuthoritativeGamification = (value: unknown): AuthoritativeGamification => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CardCallableResponseError();
  const outcome = value as Record<string, unknown>;
  if (
    !Number.isSafeInteger(outcome.xp) || Number(outcome.xp) < 0
    || !Number.isSafeInteger(outcome.level) || Number(outcome.level) < 1
    || !Number.isSafeInteger(outcome.streak) || Number(outcome.streak) < 0
    || typeof outcome.studyDay !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(outcome.studyDay)
    || !Array.isArray(outcome.events)
    || outcome.events.some(event => event !== 'streak' && event !== 'levelup')
  ) throw new CardCallableResponseError();
  let rewardTimeZone: string;
  try {
    rewardTimeZone = typeof outcome.rewardTimeZone === 'string' && outcome.rewardTimeZone
      ? new Intl.DateTimeFormat('en-US', { timeZone: outcome.rewardTimeZone }).resolvedOptions().timeZone
      : '';
  } catch {
    throw new CardCallableResponseError();
  }
  if (!rewardTimeZone) throw new CardCallableResponseError();
  return {
    xp: Number(outcome.xp), level: Number(outcome.level), streak: Number(outcome.streak),
    studyDay: outcome.studyDay, events: outcome.events as AuthoritativeGamification['events'], rewardTimeZone,
  };
};

const parseCreateCardV2CallableResponse = (value: unknown): CreateCardV2IfAbsentResult => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CardCallableResponseError();
  const envelope = value as Record<string, unknown>;
  if (Object.keys(envelope).length !== 3 || !Object.prototype.hasOwnProperty.call(envelope, 'gamification')) {
    throw new CardCallableResponseError();
  }
  const result = parseCallableCardResponse({ created: envelope.created, card: envelope.card });
  return { ...result, gamification: envelope.gamification === null ? null : parseAuthoritativeGamification(envelope.gamification) };
};

export async function createCardIfAbsent(
  db: Firestore,
  userId: string,
  card: CardData,
  options: CreateCardIfAbsentOptions = {},
): Promise<CreateCardIfAbsentResult> {
  if (!isFirebaseConfigured) {
    return createCardIfAbsentLocally(db, userId, card, options);
  }
  try {
    return await runProtectedFunction(protectedFunctionsCapability, 'Card creation', async () => {
      if (!firebaseApp) throw new Error('Firebase is not initialized.');
      const { httpsCallable } = await import('firebase/functions');
      const callable = httpsCallable<
        {
          expectedOwnerId: string;
          card: CardData;
          libraryEpoch?: number;
          baseRevision?: number;
          opId?: string;
          operationCreatedAt?: string;
          restore?: true;
        },
        CreateCardIfAbsentResult
      >(await getSonFlashFunctions(firebaseApp), 'createCard');
      try {
        const normalizedCard = normalizeCardForMutation(card, card.id);
        const response = await callable({
          expectedOwnerId: userId,
          card: normalizedCard,
          ...(options.libraryEpoch === undefined ? {} : { libraryEpoch: options.libraryEpoch }),
          ...(options.baseRevision === undefined ? {} : { baseRevision: options.baseRevision }),
          ...(options.opId === undefined ? {} : { opId: options.opId }),
          ...(options.operationCreatedAt === undefined ? {} : { operationCreatedAt: options.operationCreatedAt }),
          ...(options.restore === undefined ? {} : { restore: options.restore }),
        });
        return parseCallableCardResponse(response.data);
      } catch (error) {
        const reason = readCallableMutationReason(error);
        if (reason) throw new ProtectedCardMutationError(reason);
        throw error;
      }
    });
  } catch (error) {
    if (error instanceof ProtectedCardMutationError) {
      throw new CardMutationPreconditionError(error.mutationReason);
    }
    throw error;
  }
}

/** Persists a fresh card through the verified create producer. Restores stay on V1. */
export async function createCardV2IfAbsent(
  db: Firestore,
  userId: string,
  card: CardData,
  options: CreateCardV2IfAbsentOptions,
): Promise<CreateCardV2IfAbsentResult> {
  if (!isFirebaseConfigured) return { ...await createCardIfAbsentLocally(db, userId, card, options), gamification: null };
  try {
    return await runProtectedFunction(protectedFunctionsCapability, 'Card creation', async () => {
      if (!firebaseApp) throw new Error('Firebase is not initialized.');
      const { httpsCallable } = await import('firebase/functions');
      const callable = httpsCallable<{
        expectedOwnerId: string; card: CardData; libraryEpoch?: number; baseRevision?: number; opId: string;
        operationCreatedAt?: string; timeZone: string;
      }, unknown>(await getSonFlashFunctions(firebaseApp), 'createCardV2');
      try {
        const response = await callable({
          expectedOwnerId: userId,
          card: normalizeCardForMutation(card, card.id),
          ...(options.libraryEpoch === undefined ? {} : { libraryEpoch: options.libraryEpoch }),
          ...(options.baseRevision === undefined ? {} : { baseRevision: options.baseRevision }),
          opId: options.opId,
          ...(options.operationCreatedAt === undefined ? {} : { operationCreatedAt: options.operationCreatedAt }),
          timeZone: options.timeZone,
        });
        return parseCreateCardV2CallableResponse(response.data);
      } catch (error) {
        const reason = readCallableMutationReason(error);
        if (reason) throw new ProtectedCardMutationError(reason);
        throw error;
      }
    });
  } catch (error) {
    if (error instanceof ProtectedCardMutationError) throw new CardMutationPreconditionError(error.mutationReason);
    throw error;
  }
}

export interface CreateStarterCardBatchResult {
  readonly created: readonly CardData[];
  readonly quotaExceeded: boolean;
}

class StarterCardCallableResponseError extends Error {
  readonly code = 'failed-precondition';

  constructor() {
    super('The protected card service returned a starter card batch that does not match the request.');
    this.name = 'StarterCardCallableResponseError';
  }
}

const parseCallableStarterCardsResponse = (value: unknown): { cardIds: readonly string[] } => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new StarterCardCallableResponseError();
  const envelope = value as Record<string, unknown>;
  if (
    (envelope.kind !== 'created' && envelope.kind !== 'completed')
    || !Array.isArray(envelope.cardIds)
    || envelope.cardIds.some(id => typeof id !== 'string' || !id)
  ) throw new StarterCardCallableResponseError();
  return { cardIds: envelope.cardIds as string[] };
};

/**
 * Creates the whole onboarding starter-card batch through one server call
 * (`createStarterCards`), which reserves the same monthly AI-card quota
 * `createCard` charges per word and writes every card atomically in a
 * single transaction. The write is all-or-nothing: a caller near its monthly
 * limit gets a clean `quotaExceeded: true` instead of a partial pack. A word
 * the learner already owns is kept as it is, and one they deleted earlier is
 * left out, so `created` lists only the starter cards the learner holds.
 * `operationId` must stay stable across a retry of the same logical
 * onboarding attempt — reusing it is what makes the retry free of a double
 * charge; a genuinely new attempt must mint a new one.
 */
export async function createStarterCardBatch(
  db: Firestore,
  userId: string,
  operationId: string,
  cards: readonly CardData[],
): Promise<CreateStarterCardBatchResult> {
  if (!isFirebaseConfigured) {
    // Local/offline demo mode has no server-side AI quota to reserve against.
    const created: CardData[] = [];
    for (const card of cards) {
      const result = await createCardIfAbsentLocally(db, userId, card);
      created.push(result.card);
    }
    return { created, quotaExceeded: false };
  }
  try {
    return await runProtectedFunction(protectedFunctionsCapability, 'Starter card creation', async () => {
      if (!firebaseApp) throw new Error('Firebase is not initialized.');
      // The callable acts on whoever is signed in once it is sent: a batch prepared for one account must not run as another.
      const assertActiveOwner = () => {
        if (auth?.currentUser?.uid !== userId) {
          throw new ProtectedFunctionError({
            message: 'Starter card creation stopped because the active account changed.',
            kind: 'authentication', code: 'owner-mismatch', retryable: false,
          });
        }
      };
      assertActiveOwner();
      const { httpsCallable } = await import('firebase/functions');
      const callable = httpsCallable<{ expectedOwnerId: string; operationId: string; cards: CardData[] }, unknown>(
        await getSonFlashFunctions(firebaseApp), 'createStarterCards',
      );
      const normalizedCards = cards.map(card => normalizeCardForMutation(card, card.id));
      assertActiveOwner();
      const response = await callable({ expectedOwnerId: userId, operationId, cards: normalizedCards });
      const parsed = parseCallableStarterCardsResponse(response.data);
      const expectedIds = new Set(cards.map(card => card.id));
      // The server leaves out a starter word the learner deleted earlier, so
      // the answer may be a subset of the request; it never names a card that
      // was not asked for.
      const returnedIds = new Set(parsed.cardIds);
      if (returnedIds.size !== parsed.cardIds.length || !parsed.cardIds.every(id => expectedIds.has(id))) {
        throw new StarterCardCallableResponseError();
      }
      return { created: cards.filter(card => returnedIds.has(card.id)), quotaExceeded: false };
    });
  } catch (error) {
    if (error instanceof ProtectedFunctionError && error.reason === 'ai-card-quota') {
      return { created: [], quotaExceeded: true };
    }
    throw error;
  }
}

export type CardHeadwordRenameReason =
  | 'missing'
  | 'stale-library-epoch'
  | 'future-library-epoch'
  | 'revision-conflict'
  | 'requires-migration'
  | 'duplicate-word';

export class CardHeadwordRenameError extends Error {
  constructor(public readonly reason: CardHeadwordRenameReason) {
    super(`Card headword rename rejected: ${reason}.`);
    this.name = 'CardHeadwordRenameError';
  }
}

const CARD_HEADWORD_RENAME_REASONS = new Set<CardHeadwordRenameReason>([
  'missing', 'stale-library-epoch', 'future-library-epoch', 'revision-conflict', 'requires-migration', 'duplicate-word',
]);

const readHeadwordRenameReason = (error: unknown): CardHeadwordRenameReason | null => {
  if (!error || typeof error !== 'object') return null;
  const source = error as Record<string, unknown>;
  const code = typeof source.code === 'string'
    ? source.code.trim().toLowerCase().replace(/^firebase\//, '').replace(/^functions\//, '')
    : '';
  if (
    !['failed-precondition', 'not-found', 'already-exists'].includes(code)
    || !source.details
    || typeof source.details !== 'object'
  ) return null;
  const reason = (source.details as Record<string, unknown>).reason;
  return typeof reason === 'string' && CARD_HEADWORD_RENAME_REASONS.has(reason as CardHeadwordRenameReason)
    ? reason as CardHeadwordRenameReason
    : null;
};

class HeadwordRenameCallableResponseError extends Error {
  readonly code = 'failed-precondition';

  constructor() {
    super('The protected card service returned a renamed card that requires migration.');
    this.name = 'HeadwordRenameCallableResponseError';
  }
}

const parseHeadwordRenameResponse = (value: unknown, cardId: string): CardData => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HeadwordRenameCallableResponseError();
  const envelope = value as Record<string, unknown>;
  if (
    Object.keys(envelope).length !== 1
    || !envelope.card
    || typeof envelope.card !== 'object'
    || Array.isArray(envelope.card)
  ) throw new HeadwordRenameCallableResponseError();

  const rawCard = envelope.card as Record<string, unknown>;
  if (
    hasFirestoreTimestamp(rawCard)
    || rawCard.schemaVersion !== 2
    || !Number.isSafeInteger(rawCard.revision)
    || Number(rawCard.revision) < 1
    || rawCard.id !== cardId
    || typeof rawCard.word !== 'string'
    || typeof rawCard.normalizedWord !== 'string'
    || normalizeCardWord(rawCard.word) !== normalizeCardWord(rawCard.normalizedWord)
  ) throw new HeadwordRenameCallableResponseError();

  const card = normalizeCardData(rawCard as Partial<CardData>, cardId);
  if (card.id !== cardId) throw new HeadwordRenameCallableResponseError();
  return card;
};

/**
 * Corrects a card's headword while keeping lexeme identity. Rules lock
 * `word`/`normalizedWord` on any card that already has an identity, so this
 * never goes through the plain patch pipeline — always the trusted
 * `renameCardHeadword` callable, one Firestore transaction on the server. The
 * callable swaps a legacy card's identity reservation itself; a canonical
 * (lexemeId) card's word is display-only and needs no reservation change.
 * Rejects with `CardHeadwordRenameError` on a precondition failure (stale
 * revision/epoch, duplicate word, or a card that still needs migration) so
 * the caller can show "this card changed elsewhere" instead of retrying blindly.
 */
export async function renameCardHeadword(
  userId: string,
  cardId: string,
  word: string,
  baseRevision: number,
  libraryEpoch: number,
): Promise<CardData> {
  return runProtectedFunction(protectedFunctionsCapability, 'Card headword rename', async () => {
    if (!firebaseApp) throw new Error('Firebase is not initialized.');
    // The rename acts on whoever is signed in; one prepared for another account must never run as them.
    const assertActiveOwner = () => {
      if (auth?.currentUser?.uid !== userId) {
        throw new ProtectedFunctionError({
          message: 'Card headword rename stopped because the active account changed. Retry after sign-in settles.',
          kind: 'authentication',
          code: 'owner-mismatch',
          retryable: false,
        });
      }
    };
    assertActiveOwner();
    const { httpsCallable } = await import('firebase/functions');
    const callable = httpsCallable<
      { cardId: string; word: string; baseRevision: number; libraryEpoch: number; expectedOwnerId: string },
      unknown
    >(await getSonFlashFunctions(firebaseApp), 'renameCardHeadword');
    assertActiveOwner();
    try {
      const response = await callable({ cardId, word, baseRevision, libraryEpoch, expectedOwnerId: userId });
      return parseHeadwordRenameResponse(response.data, cardId);
    } catch (error) {
      const reason = readHeadwordRenameReason(error);
      if (reason) throw new CardHeadwordRenameError(reason);
      throw error;
    }
  });
}

const CUSTOM_DECK_PATCH_MAX_ATTEMPTS = 3;
const CUSTOM_DECK_STALLED_BATCH_LIMIT = 3;

type ClearCustomDeckCardResult = ApplyCardPatchResult
  | { applied: false; reason: 'reassigned' };

async function clearCustomDeckAssignmentIfCurrent(
  db: Firestore,
  userId: string,
  deckName: string,
  cardDocument: QueryDocumentSnapshot,
  libraryEpoch: number,
): Promise<ClearCustomDeckCardResult> {
  const cardRef = doc(db, 'users', userId, 'cards', cardDocument.id);
  let baseRevision = normalizedLibraryEpoch(
    (cardDocument.data() as Partial<CardData>).revision,
  );

  for (let attempt = 0; attempt < CUSTOM_DECK_PATCH_MAX_ATTEMPTS; attempt += 1) {
    const result = await applyCardPatchIfCurrent(db, userId, {
      cardId: cardDocument.id,
      fields: { customDeck: null },
      fieldMask: ['customDeck'],
      baseRevision,
      libraryEpoch,
    });
    if (result.applied || result.reason !== 'revision-conflict') return result;
    if (attempt === CUSTOM_DECK_PATCH_MAX_ATTEMPTS - 1) return result;

    const currentSnapshot = await getDoc(cardRef);
    if (!currentSnapshot.exists()) return { applied: false, reason: 'missing' };
    const currentCard = currentSnapshot.data() as Partial<CardData>;
    if (currentCard.customDeck !== deckName) {
      return { applied: false, reason: 'reassigned' };
    }
    baseRevision = normalizedLibraryEpoch(currentCard.revision);
  }

  throw new Error('Unreachable custom deck patch retry state.');
}

const customDeckBatchKey = (documents: readonly QueryDocumentSnapshot[]): string =>
  JSON.stringify(documents
    .map(cardDocument => ({
      id: cardDocument.id,
      revision: normalizedLibraryEpoch(
        (cardDocument.data() as Partial<CardData>).revision,
      ),
    }))
    .sort((left, right) => left.id.localeCompare(right.id)));

// Firestore's per-batch write ceiling (500) minus headroom; matches the
// server callable's own bound so one query page always fits in one call.
const CUSTOM_DECK_CLEAR_BATCH_SIZE = 400;

export async function clearCustomDeckAssignments(
  db: Firestore,
  userId: string,
  deckName: string,
): Promise<void> {
  let libraryEpoch = await getLibraryEpoch(db, userId);
  let stalledBatchKey: string | null = null;
  let stalledBatchCount = 0;
  while (true) {
    const snapshot = await getDocs(query(
      cardsCollection(db, userId),
      where('customDeck', '==', deckName),
      limit(CUSTOM_DECK_CLEAR_BATCH_SIZE),
    ));
    if (snapshot.empty) return;
    const batchKey = customDeckBatchKey(snapshot.docs);

    // One Admin SDK callable replaces one client `runTransaction` per card:
    // Firestore Rules evaluate once per callable invocation instead of once
    // per document, cutting this bulk patch from ~10 billed rule reads per
    // card to a single per-batch server transaction.
    let results: BulkCardMutationItemResult[];
    try {
      results = await bulkMutateCardsViaCallable(db, userId, libraryEpoch, snapshot.docs.map(cardDocument => ({
        cardId: cardDocument.id,
        baseRevision: normalizedLibraryEpoch((cardDocument.data() as Partial<CardData>).revision),
        fields: { customDeck: null },
        fieldMask: ['customDeck'] as const,
      })));
    } catch (error) {
      if (error instanceof BulkMutationEpochConflictError) {
        if (error.reason === 'future-library-epoch') {
          throw new CardMutationPreconditionError('future-library-epoch');
        }
        libraryEpoch = await getLibraryEpoch(db, userId);
        continue;
      }
      throw error;
    }

    if (results.some(result => !result.applied && result.reason === 'future-library-epoch')) {
      throw new CardMutationPreconditionError('future-library-epoch');
    }

    let epochAdvanced = false;
    if (results.some(result => !result.applied && result.reason === 'stale-library-epoch')) {
      const refreshedEpoch = await getLibraryEpoch(db, userId);
      if (refreshedEpoch < libraryEpoch) {
        throw new CardMutationPreconditionError('future-library-epoch');
      }
      epochAdvanced = refreshedEpoch > libraryEpoch;
      libraryEpoch = refreshedEpoch;
    }

    // A card that has not gone through the identity/reservation protocol
    // cannot be validated by the bulk callable's simplified check; fall back
    // to the single-card path, which can upgrade it in place.
    const byId = new Map(snapshot.docs.map(cardDocument => [cardDocument.id, cardDocument]));
    const migrationCandidates = results
      .filter(result => !result.applied && result.reason === 'requires-migration')
      .map(result => byId.get(result.cardId))
      .filter((cardDocument): cardDocument is QueryDocumentSnapshot => Boolean(cardDocument));
    if (migrationCandidates.length > 0) {
      await mapWithConcurrencyUntilFailure(migrationCandidates, 8, cardDocument =>
        clearCustomDeckAssignmentIfCurrent(db, userId, deckName, cardDocument, libraryEpoch));
    }

    if (epochAdvanced || migrationCandidates.length > 0 || results.some(result => result.applied)) {
      stalledBatchKey = null;
      stalledBatchCount = 0;
      continue;
    }

    stalledBatchCount = batchKey === stalledBatchKey ? stalledBatchCount + 1 : 1;
    stalledBatchKey = batchKey;
    if (stalledBatchCount >= CUSTOM_DECK_STALLED_BATCH_LIMIT) {
      throw new Error(
        `Unable to clear custom deck "${deckName}": the same card batch made no progress.`,
      );
    }
  }
}

export type BulkCardPatchOutcome =
  | { cardId: string; applied: true; revision: number }
  | { cardId: string; applied: false; reason: 'missing' | 'revision-conflict' | 'conflict'; currentRevision?: number };

export interface BulkCardPatchBatchResult {
  /** The library epoch that was actually in effect when the batch settled. */
  libraryEpoch: number;
  outcomes: BulkCardPatchOutcome[];
}

// A fixed, caller-supplied card list (unlike clearCustomDeckAssignments' live
// query sweep) cannot be re-queried for progress, so epoch drift gets a
// bounded number of retries instead of an unbounded stalled-batch loop.
const BULK_PATCH_EPOCH_RETRY_LIMIT = 3;

/**
 * Patches an explicit, caller-known list of cards (e.g. a Library multi-select
 * action) in one Admin SDK callable instead of one client `runTransaction` per
 * card. Mirrors `clearCustomDeckAssignments`'s conflict handling: a card whose
 * protocol needs upgrading falls back to the single-card `applyCardPatchIfCurrent`
 * path; a genuine `revision-conflict` is reported back as a failure rather than
 * retried, since the caller (not this function) owns re-reading the card and
 * deciding whether to retry.
 */
export async function bulkPatchCards(
  db: Firestore,
  userId: string,
  patches: readonly BulkCardPatchCommand[],
  callerLibraryEpoch?: number,
): Promise<BulkCardPatchBatchResult> {
  if (patches.length === 0) return { libraryEpoch: callerLibraryEpoch ?? await getLibraryEpoch(db, userId), outcomes: [] };

  // The revisions in `patches` come from the caller's view of the library, so when the
  // caller names its epoch the batch is sent with it and never silently moved to a newer one.
  let libraryEpoch = callerLibraryEpoch ?? await getLibraryEpoch(db, userId);
  const outcomes = new Map<string, BulkCardPatchOutcome>();
  const pending = new Map(patches.map(patch => [patch.cardId, patch]));

  for (let attempt = 0; attempt < BULK_PATCH_EPOCH_RETRY_LIMIT && pending.size > 0; attempt += 1) {
    const requestBatch = [...pending.values()];
    let results: BulkCardMutationItemResult[];
    try {
      results = await bulkMutateCardsViaCallable(
        db,
        userId,
        libraryEpoch,
        requestBatch.map(patch => ({ ...patch, fieldMask: [...patch.fieldMask] })),
      );
    } catch (error) {
      if (error instanceof BulkMutationEpochConflictError) {
        if (error.reason === 'future-library-epoch') {
          throw new CardMutationPreconditionError('future-library-epoch');
        }
        if (callerLibraryEpoch !== undefined) throw new CardMutationPreconditionError('stale-library-epoch');
        libraryEpoch = await getLibraryEpoch(db, userId);
        continue;
      }
      throw error;
    }

    if (results.some(result => !result.applied && result.reason === 'future-library-epoch')) {
      throw new CardMutationPreconditionError('future-library-epoch');
    }

    if (callerLibraryEpoch !== undefined
      && results.some(result => !result.applied && result.reason === 'stale-library-epoch')) {
      throw new CardMutationPreconditionError('stale-library-epoch');
    }

    const migrationCandidates: BulkCardPatchCommand[] = [];
    let epochDrifted = false;
    for (const result of results) {
      if (result.op !== 'patch') continue;
      const request = pending.get(result.cardId);
      if (!request) continue;
      if (result.applied) {
        outcomes.set(result.cardId, { cardId: result.cardId, applied: true, revision: result.revision });
        pending.delete(result.cardId);
      } else if (result.reason === 'requires-migration') {
        migrationCandidates.push(request);
        pending.delete(result.cardId);
      } else if (result.reason === 'stale-library-epoch' && callerLibraryEpoch === undefined) {
        // Left pending; retried below once the epoch has been refreshed.
        epochDrifted = true;
      } else if (result.reason === 'revision-conflict') {
        outcomes.set(result.cardId, {
          cardId: result.cardId,
          applied: false,
          reason: 'revision-conflict',
          currentRevision: result.currentRevision,
        });
        pending.delete(result.cardId);
      } else {
        outcomes.set(result.cardId, { cardId: result.cardId, applied: false, reason: 'missing' });
        pending.delete(result.cardId);
      }
    }

    if (migrationCandidates.length > 0) {
      await mapWithConcurrencyUntilFailure(migrationCandidates, 8, async request => {
        try {
          const result = await applyCardPatchIfCurrent(db, userId, {
            cardId: request.cardId,
            fields: request.fields,
            fieldMask: request.fieldMask,
            baseRevision: request.baseRevision,
            libraryEpoch,
          });
          outcomes.set(request.cardId, result.applied
            ? { cardId: request.cardId, applied: true, revision: result.revision }
            : result.reason === 'revision-conflict'
              ? { cardId: request.cardId, applied: false, reason: 'revision-conflict', currentRevision: result.currentRevision }
              : { cardId: request.cardId, applied: false, reason: 'missing' });
        } catch (error) {
          if (error instanceof CardMutationPreconditionError) {
            outcomes.set(request.cardId, { cardId: request.cardId, applied: false, reason: 'conflict' });
            return;
          }
          throw error;
        }
      });
    }

    if (epochDrifted) libraryEpoch = await getLibraryEpoch(db, userId);
  }

  for (const cardId of pending.keys()) {
    if (!outcomes.has(cardId)) outcomes.set(cardId, { cardId, applied: false, reason: 'revision-conflict' });
  }

  return {
    libraryEpoch,
    outcomes: patches.map(patch => outcomes.get(patch.cardId) ?? { cardId: patch.cardId, applied: false, reason: 'missing' }),
  };
}

export async function fetchAllCardsOnDemand(
  db: Firestore,
  userId: string,
  onPage?: (loaded: number, page: CardData[]) => void | Promise<void>,
): Promise<CardData[]> {
  const allCards: CardData[] = [];
  await streamAllCardsInBatches(db, userId, async (page, loaded) => {
    allCards.push(...page);
    await onPage?.(loaded, page);
  });
  return allCards;
}

export async function streamAllCardsInBatches(
  db: Firestore,
  userId: string,
  onBatch: (page: CardData[], loaded: number) => void | Promise<void>,
  requestedBatchSize = 100,
): Promise<number> {
  const batchSize = Math.max(1, Math.min(100, Math.floor(requestedBatchSize)));
  let cursor: QueryDocumentSnapshot | null = null;
  let loaded = 0;
  do {
    const constraints: QueryConstraint[] = [
      orderBy(documentId(), 'asc'),
      ...(cursor ? [startAfter(cursor)] : []),
      limit(batchSize),
    ];
    const snapshot = await getDocs(query(cardsCollection(db, userId), ...constraints));
    const page = snapshot.docs.map(card => normalizeCardData(card.data() as Partial<CardData>, card.id));
    loaded += page.length;
    if (page.length > 0) await onBatch(page, loaded);
    cursor = snapshot.docs.length === batchSize ? snapshot.docs[snapshot.docs.length - 1] : null;
  } while (cursor);
  return loaded;
}

/**
 * Deletes every card older than libraryEpoch through the trusted callable and
 * returns the category counts of the current-generation cards it kept.
 */
export async function deleteAllCards(db: Firestore, userId: string, libraryEpoch: number): Promise<Record<string, number>> {
  const app = firebaseApp;
  if (!isFirebaseConfigured || !app) {
    throw new ProtectedFunctionError({
      message: 'Clear library is unavailable because protected cloud features are not configured for this build.',
      kind: 'configuration', code: 'firebase-unconfigured', retryable: false,
    });
  }
  return runProtectedFunction(protectedFunctionsCapability, 'Clear library', async () => {
    const keptCategories: Record<string, number> = {};
    const assertActiveOwner = () => {
      if (auth?.currentUser?.uid !== userId) {
        throw new ProtectedFunctionError({
          message: 'Clear library stopped because the active account changed. Retry after sign-in settles.',
          kind: 'authentication', code: 'owner-mismatch', retryable: false,
        });
      }
    };
    assertActiveOwner();
    const { httpsCallable } = await import('firebase/functions');
    const callable = httpsCallable<
      { expectedOwnerId: string; libraryEpoch: number; cardIds: string[] },
      { deletedCardIds: unknown; deletedProjectionLexemeIds: unknown }
    >(await getSonFlashFunctions(app), 'clearLibraryCardsPage');
    const clearPage = async (cardIds: string[]): Promise<void> => {
      try {
        const response = await callable({ expectedOwnerId: userId, libraryEpoch, cardIds });
        if (!Array.isArray(response.data?.deletedCardIds) || !Array.isArray(response.data?.deletedProjectionLexemeIds)) {
          throw new Error('The protected clear library service returned an invalid result.');
        }
      } catch (error) {
        const reason = error && typeof error === 'object' && 'details' in error
          && (error as { details?: { reason?: unknown } }).details?.reason;
        if (cardIds.length < 2 || reason !== 'transaction-too-large') throw error;
        const midpoint = Math.ceil(cardIds.length / 2);
        await clearPage(cardIds.slice(0, midpoint));
        await clearPage(cardIds.slice(midpoint));
      }
    };
    const plannedPages = (cards: readonly QueryDocumentSnapshot[]): string[][] => {
      const maximumBytes = 8 * 1024 * 1024;
      const pages: string[][] = [];
      let page: string[] = [];
      let bytes = 0;
      for (const card of cards) {
        const cardBytes = new TextEncoder().encode(JSON.stringify(card.data())).byteLength;
        if (page.length > 0 && bytes + cardBytes > maximumBytes) {
          pages.push(page);
          page = [];
          bytes = 0;
        }
        page.push(card.id);
        bytes += cardBytes;
      }
      if (page.length > 0) pages.push(page);
      return pages;
    };
    let cursor: QueryDocumentSnapshot | null = null;
    do {
      assertActiveOwner();
      const page: QuerySnapshot = await getDocsFromServer(query(
        cardsCollection(db, userId),
        orderBy(documentId(), 'asc'),
        ...(cursor ? [startAfter(cursor)] : []),
        limit(249),
      ));
      if (page.empty) break;
      for (const cardIds of plannedPages(page.docs)) {
        assertActiveOwner();
        await clearPage(cardIds);
      }
      for (const card of page.docs) {
        const data = card.data() as Record<string, unknown>;
        if (!Number.isSafeInteger(data.libraryEpoch) || Number(data.libraryEpoch) < libraryEpoch) continue;
        const category = typeof data.category === 'string' && data.category ? data.category : 'Other';
        keptCategories[category] = (keptCategories[category] ?? 0) + 1;
      }
      cursor = page.docs.length === 249 ? page.docs[page.docs.length - 1] : null;
    } while (cursor);
    return keptCategories;
  });
}
