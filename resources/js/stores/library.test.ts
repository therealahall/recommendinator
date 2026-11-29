import { describe, it, expect, vi, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { watch } from 'vue'
import { useLibraryStore } from './library'
import { MAX_SEARCH_LENGTH } from '@/constants/library'
import type { ContentItemResponse, FieldWriters } from '@/types/api'

const mockGet = vi.fn()
const mockPatch = vi.fn()
const mockPost = vi.fn()
const mockDelete = vi.fn()

vi.mock('@/composables/useApi', () => ({
  useApi: () => ({
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    put: vi.fn(),
    patch: (...args: unknown[]) => mockPatch(...args),
    delete: (...args: unknown[]) => mockDelete(...args),
  }),
}))

const QUEUED = {
  item_id: 7,
  message: 'Item 7 is queued for enrichment, everything it holds standing. Enriching it now.',
  run: 'started',
}

describe('useLibraryStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    mockGet.mockReset()
    mockPatch.mockReset()
    mockPost.mockReset()
    mockDelete.mockReset()
  })

  it('resetAndLoad fetches items', async () => {
    const items = [
      { db_id: 1, title: 'Book A', content_type: 'book', status: 'completed', ignored: false },
      { db_id: 2, title: 'Book B', content_type: 'book', status: 'unread', ignored: false },
    ]
    mockGet.mockResolvedValue(items)

    const store = useLibraryStore()
    await store.resetAndLoad()

    expect(store.items).toEqual(items)
    expect(store.offset).toBe(2)
    expect(store.hasMore).toBe(false)
  })

  it('loadMore appends items', async () => {
    const page1 = Array.from({ length: 50 }, (_, i) => ({
      db_id: i, title: `Item ${i}`, content_type: 'book', status: 'completed', ignored: false,
    }))
    const page2 = [{ db_id: 50, title: 'Item 50', content_type: 'book', status: 'unread', ignored: false }]

    mockGet.mockResolvedValueOnce(page1)
    const store = useLibraryStore()
    await store.resetAndLoad()
    expect(store.items.length).toBe(50)
    expect(store.hasMore).toBe(true)

    mockGet.mockResolvedValueOnce(page2)
    await store.loadMore()
    expect(store.items.length).toBe(51)
    expect(store.hasMore).toBe(false)
  })

  it('setFilter stores the enrichment filter and sends it as a query param', async () => {
    mockGet.mockResolvedValue([])
    const store = useLibraryStore()

    await store.setFilter('enrichment', 'not_enriched')

    expect(store.enrichmentFilter).toBe('not_enriched')
    const params = mockGet.mock.lastCall![1]
    expect(params.enrichment).toBe('not_enriched')
  })

  it('debounce coalesces rapid search changes into one request', async () => {
    vi.useFakeTimers()
    try {
      mockGet.mockResolvedValue([])
      const store = useLibraryStore()

      store.setFilter('search', 'd')
      store.setFilter('search', 'du')
      store.setFilter('search', 'dune')

      expect(mockGet).not.toHaveBeenCalled()
      await vi.runAllTimersAsync()

      expect(mockGet).toHaveBeenCalledTimes(1)
      expect(mockGet.mock.calls[0][1].search).toBe('dune')
    } finally {
      vi.useRealTimers()
    }
  })

  it('announces no results for an active query', async () => {
    vi.useFakeTimers()
    try {
      mockGet.mockResolvedValue([])
      const store = useLibraryStore()
      store.setFilter('search', 'zzz')
      await vi.runAllTimersAsync()
      expect(store.searchAnnouncement).toBe('No items match “zzz”')
    } finally {
      vi.useRealTimers()
    }
  })

  it('clamps an over-long search term to the length the API accepts', async () => {
    vi.useFakeTimers()
    try {
      mockGet.mockResolvedValue([])
      const store = useLibraryStore()

      store.setFilter('search', 'a'.repeat(MAX_SEARCH_LENGTH + 1))
      expect(store.searchQuery).toBe('a'.repeat(MAX_SEARCH_LENGTH))

      await vi.runAllTimersAsync()

      const params = mockGet.mock.lastCall![1]
      expect(params.search).toBe('a'.repeat(MAX_SEARCH_LENGTH))
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears searchLoading when a search is triggered while a load is in flight', async () => {
    vi.useFakeTimers()
    try {
      let resolveFirst: (v: unknown) => void = () => {}
      mockGet.mockReturnValueOnce(new Promise((r) => { resolveFirst = r }))
      const store = useLibraryStore()

      const firstLoad = store.resetAndLoad()
      expect(store.loading).toBe(true)

      mockGet.mockResolvedValue([])
      store.setFilter('search', 'dune')
      await vi.advanceTimersByTimeAsync(250)
      expect(store.searchLoading).toBe(true)

      resolveFirst([])
      await firstLoad
      await vi.runAllTimersAsync()
      expect(store.searchLoading).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('resets searchLoading and sets error when the search request rejects', async () => {
    vi.useFakeTimers()
    try {
      mockGet.mockRejectedValue(new Error('network down'))
      const store = useLibraryStore()

      store.setFilter('search', 'dune')
      await vi.runAllTimersAsync()

      expect(store.searchLoading).toBe(false)
      expect(store.error).toBe('network down')
    } finally {
      vi.useRealTimers()
    }
  })

  it('setFilter needsRating sends needs_rating, omits status, and leaves statusFilter untouched', async () => {
    mockGet.mockResolvedValue([])
    const store = useLibraryStore()

    await store.setFilter('needsRating', true)

    expect(store.needsRating).toBe(true)
    expect(store.statusFilter).toBe('')
    const params = mockGet.mock.lastCall![1] as Record<string, unknown>
    expect(params.needs_rating).toBe(true)
    expect(params.status).toBeUndefined()
    expect(store.offset).toBe(0)
  })

  it('toggling needsRating off restores the user\'s prior status filter', async () => {
    mockGet.mockResolvedValue([])
    const store = useLibraryStore()

    await store.setFilter('status', 'unread')
    await store.setFilter('needsRating', true)
    await store.setFilter('needsRating', false)

    expect(store.needsRating).toBe(false)
    expect(store.statusFilter).toBe('unread')
    const params = mockGet.mock.lastCall![1] as Record<string, unknown>
    expect(params.needs_rating).toBeUndefined()
    expect(params.status).toBe('unread')
  })

  it('clearFilters keeps Show ignored on, since it only ever adds rows', async () => {
    mockGet.mockResolvedValue([])
    const store = useLibraryStore()
    await store.setFilter('showIgnored', true)
    await store.setFilter('status', 'completed')

    await store.clearFilters()

    expect(store.showIgnored).toBe(true)
    expect(store.statusFilter).toBe('')
    expect(mockGet.mock.lastCall![1].include_ignored).toBe(true)
  })

  it('exports the whole library when no content type is selected', () => {
    const store = useLibraryStore()

    const url = new URL(store.exportUrl('csv'), 'http://localhost')

    expect(url.pathname).toBe('/api/items/export')
    expect(url.searchParams.get('type')).toBeNull()
    expect(url.searchParams.get('format')).toBe('csv')
  })

  it('exports only the selected content type when one is filtered', async () => {
    mockGet.mockResolvedValue([])
    const store = useLibraryStore()

    await store.setFilter('type', 'movie')

    expect(new URL(store.exportUrl('json'), 'http://localhost').searchParams.get('type')).toBe('movie')
  })

  it('sends the chosen sort order as sort_by, on the next page as well', async () => {
    const page = Array.from({ length: 50 }, (_, i) => ({
      db_id: i, title: `Item ${i}`, content_type: 'book', status: 'completed', ignored: false,
    }))
    mockGet.mockResolvedValueOnce(page).mockResolvedValueOnce([])
    const store = useLibraryStore()

    await store.setFilter('sort', 'rating')
    await store.loadMore()

    expect(store.sortBy).toBe('rating')
    expect(mockGet.mock.calls.map(call => call[1].sort_by)).toEqual(['rating', 'rating'])
    expect(mockGet.mock.lastCall![1].offset).toBe(50)
  })

  it('saveEdit updates item in list', async () => {
    const item = { db_id: 1, title: 'Book A', content_type: 'book', status: 'unread', rating: null, ignored: false }
    mockGet.mockResolvedValue([item])
    const store = useLibraryStore()
    await store.resetAndLoad()

    const updated = { ...item, status: 'completed', rating: 4 }
    mockPatch.mockResolvedValue(updated)
    store.editingItem = item as any
    await store.saveEdit(1, { status: 'completed', rating: 4 })

    expect(mockPatch.mock.lastCall![0]).toBe('/items/1')
    expect(store.items[0].status).toBe('completed')
    expect(store.items[0].rating).toBe(4)
    expect(store.editingItem).toBeNull()
  })

  it('saveEdit keeps a refused save on the dialog, not on the load banner', async () => {
    const item = { db_id: 1, title: 'Book A', content_type: 'book', status: 'unread', rating: null, ignored: false }
    mockGet.mockResolvedValue([item])
    const store = useLibraryStore()
    await store.resetAndLoad()

    mockPatch.mockRejectedValue(new Error('Review must be at most 10000 characters.'))
    store.editingItem = item as any
    await expect(store.saveEdit(1, { status: 'unread', review: 'x' })).rejects.toThrow()

    expect(store.editError).toBe('Review must be at most 10000 characters.')
    expect(store.error).toBe('')
    expect(store.editingItem).not.toBeNull()
    expect(store.editSaving).toBe(false)
  })

  it('saveEdit posts enrichment fields and flips the local enriched flag', async () => {
    const item = { db_id: 1, title: 'Book A', content_type: 'book', status: 'unread', rating: null, ignored: false, enriched: false, genres: [], tags: [], description: null }
    mockGet.mockResolvedValue([item])
    const store = useLibraryStore()
    await store.resetAndLoad()

    const updated = { ...item, enriched: true, genres: ['Sci-Fi'], tags: ['classic'], description: 'A tale.' }
    mockPatch.mockResolvedValue(updated)
    await store.saveEdit(1, { status: 'unread', genres: ['Sci-Fi'], tags: ['classic'], description: 'A tale.' })

    const body = mockPatch.mock.lastCall![1]
    expect(body).toMatchObject({ genres: ['Sci-Fi'], tags: ['classic'], description: 'A tale.' })
    expect(store.items[0].enriched).toBe(true)
    expect(store.items[0].genres).toEqual(['Sci-Fi'])
  })

  it('the merge search is scoped to the anchor type and never offers the anchor itself', async () => {
    vi.useFakeTimers()
    try {
      const amelie = { db_id: 1, title: 'Amelie', content_type: 'movie', status: 'unread', ignored: false }
      const french = { db_id: 2, title: 'Le Fabuleux Destin d’Amelie Poulain', content_type: 'movie', status: 'unread', ignored: false }
      mockGet.mockResolvedValue([amelie, french])
      const store = useLibraryStore()
      await store.resetAndLoad()

      store.openMerge(1)
      store.setMergeQuery('amelie')
      await vi.runAllTimersAsync()

      expect(store.mergeAnchor).toMatchObject({ db_id: 1 })
      expect(mockGet.mock.lastCall![1]).toMatchObject({
        search: 'amelie',
        type: 'movie',
        include_ignored: true,
      })
      expect(store.mergeCandidates.map((one) => one.db_id)).toEqual([2])
    } finally {
      vi.useRealTimers()
    }
  })

  it('mergeInto posts the pair, reloads the grid and announces which item survived', async () => {
    const amelie = { db_id: 1, title: 'Amelie', content_type: 'movie', status: 'unread', ignored: false }
    mockGet.mockResolvedValue([amelie])
    const store = useLibraryStore()
    await store.resetAndLoad()
    store.openMerge(1)

    mockPost.mockResolvedValue({
      id: 7,
      survivor_id: 1,
      survivor_title: 'Amelie',
      absorbed_id: 2,
      absorbed_title: 'Le Fabuleux Destin d’Amelie Poulain',
    })
    await store.mergeInto(1, 2)

    expect(mockPost.mock.lastCall![0]).toBe('/merges')
    expect(mockPost.mock.lastCall![1]).toEqual({ survivor_id: 1, absorbed_id: 2 })
    expect(store.mergeAnchor).toBeNull()
    expect(store.announcement).toContain('Merged “Le Fabuleux Destin d’Amelie Poulain” into “Amelie”')
    expect(store.items.map((one) => one.db_id)).toEqual([1])
  })

  it('a scrolled next page drops the merge sentence, so the count is what is heard', async () => {
    const page = Array.from({ length: 50 }, (_, i) => ({
      db_id: i, title: `Item ${i}`, content_type: 'movie', status: 'unread', ignored: false,
    }))
    mockGet.mockResolvedValue(page)
    const store = useLibraryStore()
    await store.resetAndLoad()

    mockPost.mockResolvedValue({
      id: 7,
      survivor_id: 1,
      survivor_title: 'Amelie',
      absorbed_id: 2,
      absorbed_title: 'Le Fabuleux Destin d’Amelie Poulain',
    })
    await store.mergeInto(1, 2)
    expect(store.announcement).not.toBe('')

    mockGet.mockResolvedValueOnce([])
    await store.loadMore()

    expect(store.announcement).toBe('')
  })

  it('deleteItem drops the card, and the next page skips no row the server moved up', async () => {
    const page = Array.from({ length: 50 }, (_, i) => ({
      db_id: i, title: `Item ${i}`, content_type: 'video_game', status: 'unread', ignored: false,
    }))
    mockGet.mockResolvedValue(page)
    const store = useLibraryStore()
    await store.resetAndLoad()
    mockGet.mockResolvedValueOnce({ db_id: 3, title: 'Item 3', merged_count: 2 })
    await store.askDelete(3)

    mockDelete.mockResolvedValue({ db_id: 3, title: 'Item 3', merged_count: 2 })
    await store.deleteItem(3)
    mockGet.mockResolvedValueOnce([])
    await store.loadMore()

    expect(mockDelete.mock.lastCall![0]).toBe('/items/3')
    expect(store.items.map((one) => one.db_id)).not.toContain(3)
    expect(store.deletion).toBeNull()
    expect(mockGet.mock.lastCall![1].offset).toBe(49)
  })

  it('deleteItem sends one DELETE for a double-clicked confirm, and reports no failure', async () => {
    mockGet.mockResolvedValue([{ db_id: 3, title: 'Doom', content_type: 'video_game', status: 'unread' }])
    const store = useLibraryStore()
    await store.resetAndLoad()
    store.deletion = { db_id: 3, title: 'Doom', merged_count: 0 }
    mockDelete.mockResolvedValue({ db_id: 3, title: 'Doom', merged_count: 0 })

    const first = store.deleteItem(3)
    expect(store.deletion).toBeNull()
    await Promise.all([first, store.deleteItem(3)])

    expect(mockDelete).toHaveBeenCalledTimes(1)
    expect(store.itemError).toBe('')
  })

  // A cleared-then-reset region repaints in one task, so screen readers heard the second delete as no change.
  it('deleteItem announces two same-title deletes as two different sentences, never blanking between', async () => {
    mockGet.mockResolvedValue([
      { db_id: 3, title: 'Doom', content_type: 'video_game', status: 'unread' },
      { db_id: 4, title: 'Doom', content_type: 'video_game', status: 'unread' },
    ])
    const store = useLibraryStore()
    await store.resetAndLoad()
    const announced: string[] = []
    watch(() => store.announcement, (said) => announced.push(said), { flush: 'sync' })

    mockDelete.mockResolvedValue({ db_id: 3, title: 'Doom', merged_count: 0 })
    await store.deleteItem(3)
    mockDelete.mockResolvedValue({ db_id: 4, title: 'Doom', merged_count: 0 })
    await store.deleteItem(4)

    expect(announced).toEqual(['Deleted “Doom”. All 1 item loaded.', 'Deleted “Doom”. All 0 items loaded.'])
  })

  // Catches a count that claims the whole library while later pages are still unloaded.
  it('deleteItem counts only the loaded rows while more pages remain', async () => {
    const page = Array.from({ length: 50 }, (_, i) => ({
      db_id: i, title: `Item ${i}`, content_type: 'video_game', status: 'unread', ignored: false,
    }))
    mockGet.mockResolvedValue(page)
    const store = useLibraryStore()
    await store.resetAndLoad()

    mockDelete.mockResolvedValue({ db_id: 3, title: 'Item 3', merged_count: 0 })
    await store.deleteItem(3)

    expect(store.announcement).toBe('Deleted “Item 3”. 49 items loaded.')
  })

  // Catches a refused delete announcing a removal that never happened.
  it('deleteItem leaves the announcement alone and reports a refused delete', async () => {
    mockGet.mockResolvedValue([{ db_id: 3, title: 'Doom', content_type: 'video_game', status: 'unread' }])
    const store = useLibraryStore()
    await store.resetAndLoad()
    store.announcement = 'Merged “A” into “B”.'

    mockDelete.mockRejectedValue(new Error('Item 3 not found'))
    await store.deleteItem(3)

    expect(store.announcement).toBe('Merged “A” into “B”.')
    expect(store.itemError).toBe('Could not delete the item: Item 3 not found')
    expect(store.error).toBe('')
    expect(store.items).toHaveLength(1)
  })

  // Catches a refused ignore or delete preview being bannered as a failed library load.
  it.each([
    ['toggleIgnore', 'update the item', (s: ReturnType<typeof useLibraryStore>) => s.toggleIgnore(3, true)],
    ['askDelete', 'read what deleting the item takes', (s: ReturnType<typeof useLibraryStore>) => s.askDelete(3)],
  ])('%s reports its failure as an item failure, not a load failure', async (_name, action, run) => {
    mockPatch.mockRejectedValue(new Error('Item 3 not found'))
    mockGet.mockRejectedValue(new Error('Item 3 not found'))
    const store = useLibraryStore()

    await run(store)

    expect(store.itemError).toBe(`Could not ${action}: Item 3 not found`)
    expect(store.error).toBe('')
  })

  // Catches the issue: an Edit click whose read failed showed "Failed to load library".
  it('openEdit reports a failed read as the item failing to open, not the library failing to load', async () => {
    mockGet.mockRejectedValue(new Error('Could not reach the server.'))
    const store = useLibraryStore()

    await store.openEdit(1)

    expect(store.error).toBe('')
    expect(store.editingItem).toBeNull()
    expect(store.itemError).toBe('Could not open the item: Could not reach the server.')
  })

  // Catches a stale failure staying on screen above an item that did open.
  it('openEdit clears the last failure to open once an item opens', async () => {
    const item = { db_id: 1, title: 'Book A', content_type: 'book', status: 'unread', ignored: false }
    mockGet.mockRejectedValueOnce(new Error('Could not reach the server.'))
    const store = useLibraryStore()
    await store.openEdit(1)

    mockGet.mockResolvedValueOnce(item).mockResolvedValueOnce({ item_id: 1, fields: [] })
    await store.openEdit(1)

    expect(store.itemError).toBe('')
    expect(store.editingItem).toEqual(item)
  })

  // Catches a re-read of the open dialog failing onto the page banner its overlay hides.
  it('openEdit reports a failed re-read of the open item inside the dialog', async () => {
    const item = { db_id: 1, title: 'Book A', content_type: 'book', status: 'unread', ignored: false }
    mockGet.mockResolvedValueOnce(item).mockResolvedValueOnce({ item_id: 1, fields: [] })
    const store = useLibraryStore()
    await store.openEdit(1)

    mockGet.mockRejectedValueOnce(new Error('Could not reach the server.'))
    await store.openEdit(1)

    expect(store.editError).toBe('Could not reach the server.')
    expect(store.itemError).toBe('')
  })

  it('mergeInto keeps a refused merge on the picker, leaving it open to correct', async () => {
    const book = { db_id: 1, title: 'Delicatessen', content_type: 'book', status: 'unread', ignored: false }
    mockGet.mockResolvedValue([book])
    const store = useLibraryStore()
    await store.resetAndLoad()
    store.openMerge(1)

    mockPost.mockRejectedValue(new Error('A book cannot absorb a movie.'))
    await store.mergeInto(1, 2)

    expect(store.mergeError).toBe('A book cannot absorb a movie.')
    expect(store.mergeAnchor).not.toBeNull()
    expect(store.merging).toBe(false)
    expect(store.announcement).toBe('')
  })

  it('openEdit refreshes the card behind the dialog and shows the item\'s pins', async () => {
    const item = { db_id: 1, title: 'Book A', content_type: 'book', status: 'unread', ignored: false, enriched: true, manual_fields: ['creator'] }
    mockGet.mockResolvedValueOnce([item])
    const store = useLibraryStore()
    await store.resetAndLoad()

    mockGet.mockResolvedValueOnce({
      ...item,
      enriched: false,
      manual_fields: [],
      pinned: { openlibrary: 'OL1W' },
    })
    await store.openEdit(1)

    expect(store.items[0].enriched).toBe(false)
    expect(store.items[0].manual_fields).toEqual([])
    expect(store.pinned).toEqual({ openlibrary: 'OL1W' })
  })

  it('openEdit reads the writers behind each field, so the switcher offers them', async () => {
    const item = { db_id: 1, title: 'Book A', content_type: 'book', status: 'unread', ignored: false }
    mockGet.mockResolvedValueOnce([item])
    const store = useLibraryStore()
    await store.resetAndLoad()

    const fields = [{
      field: 'genres',
      chosen: null,
      note: '',
      writers: [{ writer: 'openlibrary', band: 'provider', value: 'Sci-Fi' }],
    }]
    mockGet.mockResolvedValueOnce(item).mockResolvedValueOnce({ item_id: 1, fields })
    await store.openEdit(1)

    expect(mockGet.mock.lastCall![0]).toBe('/items/1/field-writers')
    expect(store.fieldWriters).toEqual(fields)
  })

  it('pinEnrichment keeps the words the server answered with, for the dialog to say', async () => {
    const store = useLibraryStore()
    mockPost.mockResolvedValue({
      item_id: 1,
      pinned: { rawg: '41494' },
      message: 'Item 1 now enriches from rawg record 41494',
    })

    await store.pinEnrichment(1, 'rawg', '41494')

    expect(store.pinned).toEqual({ rawg: '41494' })
    expect(store.pinMessage).toBe('Item 1 now enriches from rawg record 41494')
  })

  it('retryEnrichment asks the re-queue door, so a failed item keeps what the providers said', async () => {
    const store = useLibraryStore()
    mockPost.mockResolvedValue(QUEUED)

    await store.retryEnrichment(7)

    expect(mockPost.mock.lastCall![0]).toBe('/enrichment/requeue')
    expect(mockPost.mock.lastCall![1]).toMatchObject({ item_id: 7 })
    expect(store.pinMessage).toBe(QUEUED.message)
  })

  it('resetItemEnrichment asks the reset door for the one item, so its provider values go', async () => {
    const store = useLibraryStore()
    const reset = { message: 'Reset 1 item(s) for re-enrichment. Enriching it now.', count: 1, run: 'started' }
    mockPost.mockResolvedValue(reset)
    mockGet
      .mockResolvedValueOnce({ db_id: 7, title: 'Book', content_type: 'book', status: 'unread', genres: [] })
      .mockResolvedValueOnce({ item_id: 7, fields: [] })

    await store.resetItemEnrichment(7, true)

    expect(mockPost.mock.lastCall![0]).toBe('/enrichment/reset')
    expect(mockPost.mock.lastCall![1]).toEqual({ item_id: 7, hard: true, user_id: 1 })
    expect(store.pinMessage).toBe(reset.message)
  })

  it('resetItemEnrichment re-reads the item, so the dialog cannot save the dropped values back', async () => {
    const store = useLibraryStore()
    store.editingItem = { db_id: 7, title: 'Book', content_type: 'book', status: 'unread', genres: ['Wrong'] } as ContentItemResponse
    store.fieldWriters = [{ field: 'genres', chosen: null, note: '', writers: [{ writer: 'rawg', band: 'provider', value: 'Wrong' }] }] as FieldWriters[]
    mockPost.mockResolvedValue({ message: 'Reset 1 item(s) for re-enrichment.', count: 1, run: 'started' })
    mockGet
      .mockResolvedValueOnce({ db_id: 7, title: 'Book', content_type: 'book', status: 'unread', genres: [] })
      .mockResolvedValueOnce({ item_id: 7, fields: [] })

    await store.resetItemEnrichment(7, false)

    expect(mockGet.mock.calls.map((call) => call[0])).toEqual(['/items/7', '/items/7/field-writers'])
    expect(store.editingItem!.genres).toEqual([])
    expect(store.fieldWriters).toEqual([])
    expect(store.editError).toBe('')
  })

  it('resetItemEnrichment says a refused reset in the dialog, not as a stale note', async () => {
    const store = useLibraryStore()
    mockPost.mockResolvedValueOnce(QUEUED)
    await store.retryEnrichment(7)

    mockPost.mockRejectedValueOnce(new Error('Item not found'))
    await store.resetItemEnrichment(7, false)

    expect(store.pinMessage).toBe('')
    expect(store.editError).toBe('Item not found')
  })

  it('a repeat blanks the note while it waits, so the same sentence is announced again', async () => {
    const store = useLibraryStore()
    mockPost.mockResolvedValueOnce(QUEUED)
    await store.retryEnrichment(7)

    let answer: (value: unknown) => void = () => {}
    mockPost.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    const second = store.retryEnrichment(7)
    expect(store.pinMessage).toBe('')

    answer(QUEUED)
    await second
    expect(store.pinMessage).toBe(QUEUED.message)

    mockPost.mockRejectedValueOnce(new Error('Provider is down'))
    await store.pinEnrichment(7, 'rawg', '41494')

    expect(store.pinMessage).toBe('')
    expect(store.editError).toBe('Provider is down')
  })

  // Regression: the dialog read the search's failure off the shared editError,
  // so a refused save or pin passed for a failed search.
  it('only a failed provider search sets pinSearchError, and the next search or closing clears it', async () => {
    const store = useLibraryStore()

    mockGet.mockRejectedValueOnce(new Error('openlibrary: HTTP 500'))
    await store.findPinCandidates(1, '')
    expect(store.pinSearchError).toBe('openlibrary: HTTP 500')
    expect(store.editError).toBe('openlibrary: HTTP 500')

    mockGet.mockResolvedValueOnce({ item_id: 1, candidates: [], pinned: {} })
    await store.findPinCandidates(1, '')
    expect(store.pinSearchError).toBe('')

    mockPatch.mockRejectedValueOnce(new Error('Item 1 not found'))
    await expect(store.saveEdit(1, { title: 'B' })).rejects.toThrow('Item 1 not found')
    mockPost.mockRejectedValueOnce(new Error('Provider is down'))
    await store.pinEnrichment(1, 'rawg', '41494')
    expect(store.editError).toBe('Provider is down')
    expect(store.pinSearchError).toBe('')

    mockGet.mockRejectedValueOnce(new Error('openlibrary: HTTP 500'))
    await store.findPinCandidates(1, '')
    store.closeEdit()
    expect(store.pinSearchError).toBe('')
  })
})
