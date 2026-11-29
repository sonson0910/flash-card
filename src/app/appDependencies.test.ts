import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_PRACTICE_DECK_SCOPE } from '../lib/practiceScope';

const mocks = vi.hoisted(() => {
  const readOwnerLibrary = vi.fn();
  const multilingualReader = { readOwnerLibrary };
  const identityHookFactories: Array<() => unknown> = [];
  return {
    database: { kind: 'database' },
    firebaseApp: { kind: 'app' },
    applyCategoryDeltas: vi.fn(),
    countCards: vi.fn(),
    fetchAllCardsOnDemand: vi.fn(),
    fetchCardPage: vi.fn(),
    fetchPracticeCards: vi.fn(),
    createLibraryHooks: vi.fn((factory: () => unknown) => {
      identityHookFactories.push(factory);
      return { kind: 'library-hooks' };
    }),
    identityHookFactories,
    createOwnerLibrary: vi.fn(() => ({ kind: 'owner-library' })),
    createOwnerDecks: vi.fn(() => ({ kind: 'owner-decks' })),
    createSharedDeck: vi.fn(() => ({ kind: 'shared-deck' })),
    readOwnerLibrary,
    multilingualReader,
    createMultilingualReader: vi.fn(() => multilingualReader),
    loadCatalogLearningStates: vi.fn(),
    catalogLearningStateReader: null as null | { read: ReturnType<typeof vi.fn> },
    installCatalog: vi.fn(),
    readCatalogPage: vi.fn(),
    useIdentitySession: vi.fn(() => ({ kind: 'identity-session' })),
    ensureAppCheck: vi.fn(),
    ensureAppCheckForSignIn: vi.fn(),
  };
});

vi.mock('../lib/firebase', () => ({
  app: mocks.firebaseApp,
  db: mocks.database,
  ensureAppCheck: mocks.ensureAppCheck,
  ensureAppCheckForSignIn: mocks.ensureAppCheckForSignIn,
  isFirebaseConfigured: true,
}));

vi.mock('../lib/cardRepository', () => ({
  applyCategoryDeltas: mocks.applyCategoryDeltas,
  countCards: mocks.countCards,
  fetchAllCardsOnDemand: mocks.fetchAllCardsOnDemand,
  fetchCardPage: mocks.fetchCardPage,
  fetchPracticeCards: mocks.fetchPracticeCards,
}));

vi.mock('../features/librarySession/useLibrarySession', () => ({
  createLibrarySessionHookDependencies: mocks.createLibraryHooks,
}));

vi.mock('../features/librarySession/ownerLibrarySessionFirebaseAdapter', () => ({
  createOwnerLibrarySessionFirebaseAdapter: mocks.createOwnerLibrary,
  createOwnerDeckMutationFirebaseAdapter: mocks.createOwnerDecks,
}));

vi.mock('../features/sharing/sharedDeckFirebaseAdapter', () => ({
  createSharedDeckFirebaseAdapter: mocks.createSharedDeck,
}));

vi.mock('../features/session/useIdentitySession', () => ({
  useIdentitySession: mocks.useIdentitySession,
}));

vi.mock('../features/multilingual/multilingualFirebaseReader', () => ({
  createMultilingualFirebaseReader: mocks.createMultilingualReader,
}));

vi.mock('../features/multilingual/catalogLearningStateFirebaseReader', () => ({
  createCatalogLearningStateFirebaseReader: vi.fn(() => {
    const reader = { read: mocks.loadCatalogLearningStates };
    mocks.catalogLearningStateReader = reader;
    return reader;
  }),
}));

vi.mock('./catalogRuntime', () => ({
  installSameOriginCatalog: mocks.installCatalog,
  readInstalledCatalogPage: mocks.readCatalogPage,
}));

import { appDependencies } from './appDependencies';

// Adapters are built when the module loads, before each test clears the recorded calls.
const sharedDeckAdapterOptions = (mocks.createSharedDeck.mock.calls as unknown[][])[0]?.[0];

describe('app dependency composition', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('exposes configured domain adapters without leaking Firebase handles', () => {
    expect(appDependencies.configuration).toEqual({
      cloudConfigured: true,
      cloudAvailable: true,
    });
    expect(appDependencies.sessions.libraryHooks).toEqual({ kind: 'library-hooks' });
    expect(appDependencies.sessions.learningWorkspace).toHaveProperty('usePersistence');
    expect(appDependencies.sessions.intakeSharing).toHaveProperty('useIntakePort');
    expect(appDependencies.adapters).toEqual({
      ownerLibrary: { kind: 'owner-library' },
      ownerDecks: { kind: 'owner-decks' },
      sharedDeck: { kind: 'shared-deck' },
    });
    expect(appDependencies).not.toHaveProperty('app');
    expect(appDependencies).not.toHaveProperty('db');
  });

  it('keeps infrastructure imports inside the non-presentation composition source', () => {
    const source = readFileSync(new URL('./appDependencies.ts', import.meta.url), 'utf8');

    expect(source).toContain("from '../lib/firebase'");
    expect(source).toContain("from '../lib/cardRepository'");
    expect(source).toContain("from '../features/sharing/sharedDeckFirebaseAdapter'");
    expect(source).not.toMatch(/export\s+\{[^}]*\b(?:app|db)\b[^}]*\}/s);
    expect(source).not.toMatch(/export\s+(?:const|let|var)\s+(?:app|db)\b/);
  });

  it('binds repository operations to the configured database', async () => {
    const facets = { categories: { IELTS: 3 }, complete: true };
    mocks.applyCategoryDeltas.mockResolvedValue(facets);
    mocks.fetchAllCardsOnDemand.mockResolvedValue([{ id: 'export' }]);

    await expect(appDependencies.library.updateCategoryFacets('owner-1', { IELTS: 2 }))
      .resolves.toEqual(facets);
    await expect(appDependencies.library.updateCategoryFacets('owner-1', { IELTS: 2 }, 'facet-operation'))
      .resolves.toEqual(facets);
    await expect(appDependencies.library.updateCategoryFacets('owner-1', { IELTS: 2 }, 'tagged-operation', 4))
      .resolves.toEqual(facets);
    await expect(appDependencies.library.loadAllCards('owner-1'))
      .resolves.toEqual([{ id: 'export' }]);

    expect(mocks.applyCategoryDeltas).toHaveBeenCalledWith(
      mocks.database,
      'owner-1',
      { IELTS: 2 },
    );
    expect(mocks.applyCategoryDeltas).toHaveBeenCalledWith(
      mocks.database,
      'owner-1',
      { IELTS: 2 },
      'facet-operation',
    );
    expect(mocks.applyCategoryDeltas).toHaveBeenCalledWith(
      mocks.database,
      'owner-1',
      { IELTS: 2 },
      'tagged-operation',
      undefined,
      4,
    );
    expect(mocks.fetchAllCardsOnDemand).toHaveBeenCalledWith(mocks.database, 'owner-1');
    expect(appDependencies.library).not.toHaveProperty('loadPracticeCards');
  });

  it('binds cloud-safety verification to the same configured database as the library', () => {
    const identityHook = mocks.identityHookFactories[0];
    expect(identityHook).toBeTypeOf('function');

    identityHook();

    expect(mocks.useIdentitySession).toHaveBeenCalledWith({
      app: mocks.firebaseApp,
      database: mocks.database,
      configured: true,
      beforeSignIn: mocks.ensureAppCheckForSignIn,
    });
    expect(sharedDeckAdapterOptions).toEqual({
      app: mocks.firebaseApp,
      database: mocks.database,
      configured: true,
      beforeRead: mocks.ensureAppCheck,
    });
  });

  it('exposes practice loading only through the bounded practice port', async () => {
    mocks.fetchPracticeCards.mockResolvedValue([{ id: 'practice' }]);

    await expect(appDependencies.practice.pool?.load('owner-1', 25, {
      includeFuture: false,
      customDeck: { kind: 'deck', name: 'IELTS' },
    }))
      .resolves.toEqual([{ id: 'practice' }]);
    expect(mocks.fetchPracticeCards).toHaveBeenCalledWith(
      mocks.database,
      'owner-1',
      25,
      { includeFuture: false, customDeck: { kind: 'deck', name: 'IELTS' }, offline: false },
    );
  });

  it('asks the practice pool for cached cards while the device reports no connection', async () => {
    mocks.fetchPracticeCards.mockResolvedValue([]);
    vi.stubGlobal('navigator', { onLine: false });
    try {
      await appDependencies.practice.pool?.load('owner-1', 25, { includeFuture: true, customDeck: { kind: 'all' } });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(mocks.fetchPracticeCards).toHaveBeenLastCalledWith(
      mocks.database,
      'owner-1',
      25,
      { includeFuture: true, customDeck: { kind: 'all' }, offline: true },
    );
  });

  it('binds the validated multilingual reader through the production composition root', async () => {
    const result = { cards: [{ id: 'v3-card' }], rejected: [] };
    mocks.readOwnerLibrary.mockResolvedValue(result);

    await expect(appDependencies.library.loadMultilingualCards('owner-1', 40))
      .resolves.toEqual(result);
    expect(mocks.createMultilingualReader).toHaveBeenCalledWith(mocks.database);
    expect(mocks.readOwnerLibrary).toHaveBeenCalledWith('owner-1', 40);
  });

  it('lazy-loads catalog delivery and one-step hydrated page reads through the composition root', async () => {
    const manifest = { manifestVersion: 1, releaseId: 'release-1' };
    const query = { catalogId: 'english', language: 'en', trackId: 'ielts' };
    mocks.installCatalog.mockResolvedValue({ releaseId: 'release-1', installedMemberships: 300 });
    mocks.readCatalogPage.mockResolvedValue({
      items: [{ membership: { membershipId: 'membership-1' }, lexeme: { id: 'lexeme-1' } }],
    });

    await expect(appDependencies.catalog.install(manifest)).resolves.toEqual({
      releaseId: 'release-1',
      installedMemberships: 300,
    });
    await expect(appDependencies.catalog.readPage(query)).resolves.toEqual({
      items: [{ membership: { membershipId: 'membership-1' }, lexeme: { id: 'lexeme-1' } }],
    });
    expect(mocks.installCatalog).toHaveBeenCalledWith(manifest);
    expect(mocks.readCatalogPage).toHaveBeenCalledWith(query);
  });

  it('lazy-loads the owner-bound catalog Learning State reader without a catalog join', async () => {
    const states = new Map([['lexeme-1', { lexemeId: 'lexeme-1' }]]);
    mocks.loadCatalogLearningStates.mockResolvedValue({ states, rejected: 0 });

    await expect(appDependencies.catalog.loadLearningStates('owner-1', 500))
      .resolves.toEqual({ states, rejected: 0 });
    expect(mocks.loadCatalogLearningStates).toHaveBeenCalledWith('owner-1', 500);

    await expect(appDependencies.catalog.loadLearningStates(null, 500))
      .resolves.toBeNull();
    expect(mocks.loadCatalogLearningStates).toHaveBeenCalledTimes(1);
  });

  it('keeps catalog cache and pilot code out of eager composition imports', () => {
    const source = readFileSync(new URL('./appDependencies.ts', import.meta.url), 'utf8');

    expect(source).toContain("await import('./catalogRuntime')");
    expect(source).not.toMatch(/^import(?!\s+type).*catalog(?:Cache|Pipeline|Runtime)/m);
    expect(source).not.toContain('pilotCatalog');
  });

  it('creates owner-bound intake sharing dependencies', async () => {
    mocks.fetchCardPage.mockResolvedValue({
      items: [{ id: 'shared-card' }],
      hasNext: false,
    });

    const sharing = appDependencies.intake.forOwner('owner-2');
    await expect(sharing.loadCards({ category: 'IELTS', customDeck: { kind: 'deck', name: 'Reading' } })).resolves.toEqual({
      cards: [{ id: 'shared-card' }],
      total: 1,
      hasNext: false,
    });
    expect(sharing.adapter).toEqual({ kind: 'shared-deck' });
    expect(mocks.fetchCardPage).toHaveBeenCalledWith({
      db: mocks.database,
      userId: 'owner-2',
      filters: {
        category: 'IELTS',
        customDeck: { kind: 'deck', name: 'Reading' },
        difficulty: null,
        partOfSpeech: null,
        bookmarkedOnly: false,
        createdDate: null,
        wordPrefix: '',
      },
      pageSize: 100,
    });
    expect(mocks.countCards).not.toHaveBeenCalled();
  });

  it('names the active course pair on cards saved without one so the share carries a language pair', async () => {
    mocks.fetchCardPage.mockResolvedValue({
      items: [{ id: 'old', word: 'apple', language: 'en' }, { id: 'newer', word: 'pear', language: 'en', translationLanguage: 'fr' }],
      hasNext: false,
    });

    await expect(appDependencies.intake.forOwner('owner-2', 'en', 'vi').loadCards({ category: 'IELTS', customDeck: { kind: 'deck', name: 'Reading' } }))
      .resolves.toMatchObject({
        cards: [
          { id: 'old', language: 'en', translationLanguage: 'vi' },
          { id: 'newer', language: 'en', translationLanguage: 'fr' },
        ],
      });
  });

  it('counts every card the owner holds, with no course or deck scope, for the clear-library confirmation', async () => {
    mocks.countCards.mockResolvedValue(250);

    await expect(appDependencies.library.countOwnerCards('owner-2')).resolves.toBe(250);

    const filters = mocks.countCards.mock.calls.at(-1)?.[2];
    expect(filters).toMatchObject({ category: null, difficulty: null, wordPrefix: '' });
    expect(filters).not.toHaveProperty('targetLanguage');
  });

  it('preserves exact truncation metadata for share batches larger than 100 cards', async () => {
    const cards = Array.from({ length: 100 }, (_, index) => ({ id: `shared-${index}` }));
    mocks.fetchCardPage.mockResolvedValue({ items: cards, hasNext: true });
    mocks.countCards.mockResolvedValue(120);

    await expect(appDependencies.intake.forOwner('owner-2').loadCards({ category: 'IELTS', customDeck: { kind: 'deck', name: 'Reading' } }))
      .resolves.toEqual({ cards, total: 120, hasNext: true });

    expect(mocks.countCards).toHaveBeenCalledWith(
      mocks.database,
      'owner-2',
      expect.objectContaining({ category: 'IELTS' }),
    );
  });

  it('keeps a literal reserved deck distinct from null-unassigned sharing', async () => {
    mocks.fetchCardPage.mockResolvedValue({ items: [{ id: 'literal' }], hasNext: false });

    await expect(appDependencies.intake.forOwner('owner-2').loadCards({
      category: 'Travel',
      customDeck: { kind: 'deck', name: 'unassigned' },
    })).resolves.toMatchObject({ cards: [{ id: 'literal' }] });

    expect(mocks.fetchCardPage).toHaveBeenCalledWith(expect.objectContaining({
      filters: expect.objectContaining({
        category: 'Travel',
        customDeck: { kind: 'deck', name: 'unassigned' },
      }),
    }));
  });

  it('returns safe empty signals when cloud storage or an owner is unavailable', async () => {
    await expect(appDependencies.library.updateCategoryFacets(null, { IELTS: 1 }))
      .resolves.toBeNull();
    await expect(appDependencies.library.loadAllCards(null)).resolves.toBeNull();
    await expect(appDependencies.library.loadMultilingualCards(null)).resolves.toBeNull();
    await expect(appDependencies.intake.forOwner(null).loadCards({ category: 'All', customDeck: ALL_PRACTICE_DECK_SCOPE })).resolves.toEqual({
      cards: [], total: 0, hasNext: false,
    });
    expect(mocks.applyCategoryDeltas).not.toHaveBeenCalled();
    expect(mocks.fetchPracticeCards).not.toHaveBeenCalled();
    expect(mocks.fetchAllCardsOnDemand).not.toHaveBeenCalled();
    expect(mocks.fetchCardPage).not.toHaveBeenCalled();
  });
});
