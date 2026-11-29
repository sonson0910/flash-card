import type { CardData } from '../types/card';
import type { LibraryFacets } from '../lib/cardRepository';
import { ALL_PRACTICE_DECK_SCOPE, type PracticeDeckScope } from '../lib/practiceScope';
import {
  applyCategoryDeltas,
  countCards,
  fetchAllCardsOnDemand,
  fetchCardPage,
  fetchPracticeCards,
} from '../lib/cardRepository';
import { withTimeout } from '../lib/async';
import { app, db, ensureAppCheck, ensureAppCheckForSignIn, isFirebaseConfigured } from '../lib/firebase';
import {
  createOwnerDeckMutationFirebaseAdapter,
  createOwnerLibrarySessionFirebaseAdapter,
} from '../features/librarySession/ownerLibrarySessionFirebaseAdapter';
import { createLibrarySessionHookDependencies } from '../features/librarySession/useLibrarySession';
import { useIdentitySession } from '../features/session/useIdentitySession';
import { createSharedDeckFirebaseAdapter } from '../features/sharing/sharedDeckFirebaseAdapter';
import type {
  SharedDeckAdapter,
  SharedDeckCardBatch,
} from '../features/sharing/sharedDeckSessionController';
import type { ShareCategorySelection } from '../features/intake/useIntakeSharingSession';
import { isQuotaError } from '../features/library/libraryStorage';
import { defaultLearningPersistenceHook } from '../features/learning/learningWorkspacePersistenceAdapter';
import { useCardIntakePort } from '../features/intake/useCardIntakePort';

const cloudAvailable = isFirebaseConfigured && db !== null;
const SHARE_CATEGORY_QUERY_TIMEOUT_MS = 20_000;

const libraryHooks = createLibrarySessionHookDependencies(
  () => useIdentitySession({ app, database: db, configured: isFirebaseConfigured, beforeSignIn: ensureAppCheckForSignIn }),
);

const ownerLibrary = createOwnerLibrarySessionFirebaseAdapter({
  app,
  database: db,
  configured: isFirebaseConfigured,
});

const ownerDecks = createOwnerDeckMutationFirebaseAdapter(db);

const sharedDeck = createSharedDeckFirebaseAdapter({
  app,
  database: db,
  configured: isFirebaseConfigured,
  beforeRead: ensureAppCheck,
});

const updateCategoryFacets = async (
  ownerId: string | null,
  deltas: Record<string, number>,
  operationId?: string,
  libraryEpoch?: number,
): Promise<LibraryFacets | null> => {
  if (!cloudAvailable || !db || !ownerId || Object.keys(deltas).length === 0) return null;
  if (libraryEpoch !== undefined) return applyCategoryDeltas(db, ownerId, deltas, operationId, undefined, libraryEpoch);
  return operationId === undefined
    ? applyCategoryDeltas(db, ownerId, deltas)
    : applyCategoryDeltas(db, ownerId, deltas, operationId);
};

const practiceDatabase = cloudAvailable ? db : null;
const practicePool = practiceDatabase ? {
  load: async (
    ownerId: string,
    maximum: number,
    options: { includeFuture: boolean; targetLanguage?: string; customDeck: PracticeDeckScope },
  ) => fetchPracticeCards(practiceDatabase, ownerId, maximum, { ...options, offline: globalThis.navigator?.onLine === false }),
  classifyFailure: (error: unknown) => isQuotaError(error) ? 'quota' as const : 'unavailable' as const,
} : null;

const loadAllCards = async (ownerId: string | null): Promise<CardData[] | null> => {
  if (!cloudAvailable || !db || !ownerId) return null;
  return fetchAllCardsOnDemand(db, ownerId);
};

const loadCategoryCards = async (
  ownerId: string | null,
  selection: ShareCategorySelection,
  targetLanguage?: string,
  nativeLanguage?: string,
): Promise<SharedDeckCardBatch> => {
  if (!cloudAvailable || !db || !ownerId) {
    return { cards: [], total: 0, hasNext: false };
  }
  const filters = {
    category: selection.category === 'All' ? null : selection.category,
    customDeck: selection.customDeck,
    difficulty: null,
    partOfSpeech: null,
    bookmarkedOnly: false,
    createdDate: null,
    wordPrefix: '',
    // Scopes outgoing shares to the active course: without this, sharing
    // from the "All" category could leak cards from another course's
    // target language into the recipient's import.
    targetLanguage,
  };
  const page = await withTimeout(fetchCardPage({
    db,
    userId: ownerId,
    filters,
    pageSize: 100,
  }), SHARE_CATEGORY_QUERY_TIMEOUT_MS);
  const total = page.hasNext
    ? await withTimeout(
      countCards(db, ownerId, filters),
      SHARE_CATEGORY_QUERY_TIMEOUT_MS,
    )
    : page.items.length;
  return {
    // Cards saved before both languages were stored belong to the active course; naming its pair
    // lets the share carry one, so the recipient is not left to guess the language.
    cards: targetLanguage && nativeLanguage
      ? page.items.map(card => ({
        ...card,
        language: card.language || targetLanguage,
        translationLanguage: card.translationLanguage || nativeLanguage,
      }))
      : page.items,
    total: Math.max(total, page.items.length),
    hasNext: page.hasNext,
  };
};

export const appDependencies = {
  configuration: {
    cloudConfigured: isFirebaseConfigured,
    cloudAvailable,
  },
  sessions: {
    libraryHooks,
    learningWorkspace: { usePersistence: defaultLearningPersistenceHook },
    intakeSharing: { useIntakePort: useCardIntakePort },
  },
  adapters: {
    ownerLibrary,
    ownerDecks,
    sharedDeck,
  },
  library: {
    updateCategoryFacets,
    loadAllCards,
    // Every card the owner holds, across courses: what clearing the library deletes.
    countOwnerCards: async (ownerId: string): Promise<number> => {
      if (!cloudAvailable || !db) throw new Error('Card storage is unavailable.');
      return countCards(db, ownerId, {
        category: null, customDeck: ALL_PRACTICE_DECK_SCOPE, difficulty: null, partOfSpeech: null,
        bookmarkedOnly: false, createdDate: null, wordPrefix: '',
      });
    },
    loadMultilingualCards: async (ownerId: string | null, maximum = 100) => {
      if (!cloudAvailable || !db || !ownerId) return null;
      const { createMultilingualFirebaseReader } = await import(
        '../features/multilingual/multilingualFirebaseReader'
      );
      return createMultilingualFirebaseReader(db).readOwnerLibrary(ownerId, maximum);
    },
  },
  catalog: {
    loadLearningStates: async (ownerId: string | null, maximum = 10_000) => {
      if (!cloudAvailable || !db || ownerId === null) {
        return null;
      }
      const { createCatalogLearningStateFirebaseReader } = await import(
        '../features/multilingual/catalogLearningStateFirebaseReader'
      );
      return createCatalogLearningStateFirebaseReader(db).read(ownerId, maximum);
    },
    install: async (manifest: unknown) => {
      const { installSameOriginCatalog } = await import('./catalogRuntime');
      return installSameOriginCatalog(manifest);
    },
    readPage: async (input: import('../features/catalogCache/catalogIndex').CatalogCacheQuery) => {
      const { readInstalledCatalogPage } = await import('./catalogRuntime');
      return readInstalledCatalogPage(input);
    },
  },
  practice: {
    pool: practicePool,
  },
  intake: {
    forOwner: (ownerId: string | null, targetLanguage?: string, nativeLanguage?: string): {
      adapter: SharedDeckAdapter;
      loadCards(selection: ShareCategorySelection): Promise<SharedDeckCardBatch>;
    } => ({
      adapter: sharedDeck,
      loadCards: selection => loadCategoryCards(ownerId, selection, targetLanguage, nativeLanguage),
    }),
  },
};
