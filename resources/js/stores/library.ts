import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { useApi } from '@/composables/useApi'
import { useAppStore } from '@/stores/app'
import { DEFAULT_SORT, MAX_SEARCH_LENGTH, MERGE_CANDIDATE_LIMIT } from '@/constants/library'
import type {
  ContentItemResponse,
  EnrichmentCandidate,
  EnrichmentCandidatesResponse,
  EnrichmentPinResponse,
  EnrichmentRequeueResponse,
  EnrichmentResetResponse,
  FieldWriters,
  ItemDeletion,
  ItemEditRequest,
  ItemFieldWritersResponse,
  MergeRecord,
} from '@/types/api'

const PAGE_SIZE = 50
const SEARCH_DEBOUNCE_MS = 250

export const useLibraryStore = defineStore('library', () => {
  const api = useApi()

  const items = ref<ContentItemResponse[]>([])
  const offset = ref(0)
  const hasMore = ref(true)
  const loading = ref(false)
  const error = ref('')
  // A refused action on one card, kept off `error`: that banner says the
  // library failed to load, which a failed open or delete is not.
  const itemError = ref('')

  const typeFilter = ref('')
  const statusFilter = ref('')
  const enrichmentFilter = ref('')
  const showIgnored = ref(false)
  const needsRating = ref(false)
  const sortBy = ref(DEFAULT_SORT)

  const searchQuery = ref('')
  const searchLoading = ref(false)
  const searchAnnouncement = ref('')
  let searchTimer: ReturnType<typeof setTimeout> | null = null
  // A search started mid-load awaits the real settle, not a resolved promise.
  let inFlightLoad: Promise<void> | null = null

  // A refused save is the dialog's own, not the page's: the page banner sits
  // behind the overlay and says "Failed to load library" over it.
  const editingItem = ref<ContentItemResponse | null>(null)
  const editSaving = ref(false)
  const editError = ref('')

  // Which provider record enriches the item being edited, and what its
  // providers offer instead. The pins arrive with the item; the candidates cost
  // an API call to every enabled provider, so they are searched for on demand.
  const pinCandidates = ref<EnrichmentCandidate[]>([])
  const pinned = ref<Record<string, string>>({})
  const pinSearching = ref(false)
  const pinMessage = ref('')
  // The search's own failure, apart from editError: that ref is also written by
  // saves, pins and retries, none of which say anything about what was offered.
  const pinSearchError = ref('')

  // What every writer says about the fields of the item being edited, which is
  // what the switcher offers. Read with the item: a choice is made from it.
  const fieldWriters = ref<FieldWriters[]>([])

  // The item a merge is picked from. Its content type scopes the candidate
  // search, which is what puts a cross-type merge out of the picker's reach.
  const mergeAnchor = ref<ContentItemResponse | null>(null)
  const mergeQuery = ref('')
  const mergeCandidates = ref<ContentItemResponse[]>([])
  const mergeSearching = ref(false)
  const merging = ref(false)
  const mergeError = ref('')
  let mergeTimer: ReturnType<typeof setTimeout> | null = null

  // What deleting the item being confirmed takes with it, read before asking.
  const deletion = ref<ItemDeletion | null>(null)
  const deleting = new Set<number>()

  // The sentence the last merge or delete leaves for the live region.
  const announcement = ref('')

  const totalLoaded = computed(() => items.value.length)

  // Loaded, not a library total: pages arrive 50 at a time and the rest is unknown here.
  const loadedCount = computed(() => {
    const counted = items.value.length === 1 ? '1 item' : `${items.value.length} items`
    return hasMore.value ? `${counted} loaded` : `All ${counted} loaded`
  })

  function resetAndLoad() {
    offset.value = 0
    items.value = []
    hasMore.value = true
    error.value = ''
    // Cleared before the load a merge triggers, which sets it again afterwards.
    announcement.value = ''
    return load(true)
  }

  function load(isReset = false): Promise<void> {
    // Never undefined: the caller's finally clears searchLoading.
    if (loading.value) return inFlightLoad ?? Promise.resolve()
    inFlightLoad = runLoad(isReset).finally(() => {
      inFlightLoad = null
    })
    return inFlightLoad
  }

  async function runLoad(isReset: boolean): Promise<void> {
    const app = useAppStore()
    loading.value = true
    error.value = ''
    // A scrolled page would otherwise flip the live region back to the merge or
    // delete sentence, re-announcing it and burying the count this load is about.
    if (!isReset) announcement.value = ''

    try {
      const params: Record<string, string | number | boolean> = {
        user_id: app.currentUserId,
        limit: PAGE_SIZE,
        offset: offset.value,
        sort_by: sortBy.value,
      }
      if (typeFilter.value) params.type = typeFilter.value
      if (needsRating.value) {
        // needs-rating brings its own status rule, so a status param would contradict it.
        params.needs_rating = true
      } else if (statusFilter.value) {
        params.status = statusFilter.value
      }
      if (enrichmentFilter.value) params.enrichment = enrichmentFilter.value
      if (showIgnored.value) params.include_ignored = true
      if (searchQuery.value) params.search = searchQuery.value

      const result = await api.get<ContentItemResponse[]>('/items', params)

      if (result.length < PAGE_SIZE) {
        hasMore.value = false
      }

      if (isReset) {
        items.value = result
      } else {
        items.value = [...items.value, ...result]
      }

      offset.value += result.length

      if (isReset) announceSearch(result.length)
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Failed to load library'
    } finally {
      loading.value = false
    }
  }

  function announceSearch(count: number) {
    const query = searchQuery.value
    if (!query) {
      searchAnnouncement.value = ''
    } else if (count === 0) {
      searchAnnouncement.value = `No items match “${query}”`
    } else if (count === 1) {
      searchAnnouncement.value = `1 item matches “${query}”`
    } else {
      searchAnnouncement.value = `${count} items match “${query}”`
    }
  }

  async function runSearch(): Promise<void> {
    searchLoading.value = true
    try {
      await resetAndLoad()
    } finally {
      searchLoading.value = false
    }
  }

  function cleanup() {
    if (searchTimer) {
      clearTimeout(searchTimer)
      searchTimer = null
    }
    if (mergeTimer) {
      clearTimeout(mergeTimer)
      mergeTimer = null
    }
  }

  function loadMore() {
    if (!loading.value && hasMore.value) {
      return load(false)
    }
  }

  function setFilter(
    key: 'type' | 'status' | 'enrichment' | 'showIgnored' | 'search' | 'needsRating' | 'sort',
    value: string | boolean,
  ) {
    if (key === 'search') {
      // Clamped so a programmatic caller cannot send the API a 422.
      searchQuery.value = (value as string).slice(0, MAX_SEARCH_LENGTH)
      if (searchTimer) clearTimeout(searchTimer)
      searchTimer = setTimeout(() => {
        searchTimer = null
        runSearch()
      }, SEARCH_DEBOUNCE_MS)
      return
    }
    if (key === 'type') typeFilter.value = value as string
    else if (key === 'status') statusFilter.value = value as string
    else if (key === 'enrichment') enrichmentFilter.value = value as string
    else if (key === 'showIgnored') showIgnored.value = value as boolean
    else if (key === 'needsRating') needsRating.value = value as boolean
    else if (key === 'sort') sortBy.value = value as string
    return resetAndLoad()
  }

  /** One reload, not one per field: setFilter reloads on every call, so
   *  clearing five of them in a row would fire five requests. */
  function clearFilters() {
    typeFilter.value = ''
    statusFilter.value = ''
    enrichmentFilter.value = ''
    needsRating.value = false
    return resetAndLoad()
  }

  function syncRow(dbId: number, fields: Partial<ContentItemResponse>) {
    const index = items.value.findIndex((i) => i.db_id === dbId)
    if (index >= 0) items.value[index] = { ...items.value[index], ...fields }
  }

  async function readEditing(dbId: number) {
    const item = await api.get<ContentItemResponse>(`/items/${dbId}`, {
      user_id: useAppStore().currentUserId,
    })
    editingItem.value = item
    pinned.value = item.pinned ?? {}
    syncRow(dbId, item)
    await loadFieldWriters(dbId)
  }

  function failItem(action: string, err: unknown) {
    itemError.value = err instanceof Error ? `Could not ${action}: ${err.message}` : `Could not ${action}.`
  }

  async function openEdit(dbId: number) {
    itemError.value = ''
    try {
      await readEditing(dbId)
    } catch (err) {
      // Clearing a hold re-reads the open dialog, whose overlay hides the page banner.
      if (editingItem.value?.db_id === dbId) {
        editError.value = err instanceof Error ? err.message : 'Failed to reload the item'
      } else {
        failItem('open the item', err)
      }
    }
  }

  function closeEdit() {
    itemError.value = ''
    editingItem.value = null
    editSaving.value = false
    editError.value = ''
    pinCandidates.value = []
    pinned.value = {}
    pinMessage.value = ''
    pinSearchError.value = ''
    fieldWriters.value = []
  }

  async function loadFieldWriters(dbId: number) {
    try {
      const found = await api.get<ItemFieldWritersResponse>(`/items/${dbId}/field-writers`, {
        user_id: useAppStore().currentUserId,
      })
      fieldWriters.value = found.fields
    } catch (err) {
      editError.value = err instanceof Error ? err.message : 'Failed to read the writers'
      fieldWriters.value = []
    }
  }

  // Throws, like the manual release the switcher sits beside: the dialog that
  // asked is the only surface that can say the refusal where the click happened.
  async function chooseFieldWriter(dbId: number, field: string, writer: string | null) {
    const updated = await api.put<ContentItemResponse>(`/items/${dbId}/field-writers/${field}`, {
      writer,
      user_id: useAppStore().currentUserId,
    })
    editingItem.value = updated
    syncRow(dbId, updated)
    await loadFieldWriters(dbId)
  }

  async function findPinCandidates(dbId: number, query: string) {
    pinSearching.value = true
    editError.value = ''
    pinMessage.value = ''
    pinSearchError.value = ''
    try {
      const found = await api.get<EnrichmentCandidatesResponse>('/enrichment/candidates', {
        item_id: dbId,
        user_id: useAppStore().currentUserId,
        ...(query.trim() ? { query: query.slice(0, MAX_SEARCH_LENGTH) } : {}),
      })
      pinCandidates.value = found.candidates
      pinned.value = found.pinned
    } catch (err) {
      pinSearchError.value = err instanceof Error ? err.message : 'Failed to search'
      editError.value = pinSearchError.value
      pinCandidates.value = []
    } finally {
      pinSearching.value = false
    }
  }

  // Blanked before the request, not just replaced after it: the server answers a
  // repeat with the same sentence, and an unchanged region announces nothing.
  async function pinEnrichment(dbId: number, provider: string, recordId: string | null) {
    editError.value = ''
    pinMessage.value = ''
    try {
      const result = await api.post<EnrichmentPinResponse>('/enrichment/pin', {
        item_id: dbId,
        provider,
        record_id: recordId,
        user_id: useAppStore().currentUserId,
      })
      pinned.value = result.pinned
      pinMessage.value = result.message
    } catch (err) {
      editError.value = err instanceof Error ? err.message : 'Failed to pin'
    }
  }

  // Re-queuing, not resetting: a retry after a failed run keeps what the
  // providers already said, and a pin would bind a record it never asked for.
  async function retryEnrichment(dbId: number) {
    editError.value = ''
    pinMessage.value = ''
    try {
      const result = await api.post<EnrichmentRequeueResponse>('/enrichment/requeue', {
        item_id: dbId,
        user_id: useAppStore().currentUserId,
      })
      pinMessage.value = result.message
    } catch (err) {
      editError.value = err instanceof Error ? err.message : 'Failed to queue a retry'
    }
  }

  // The destructive door retry deliberately is not: the providers' values go
  // and the item is rebuilt, as the CLI's `enrichment reset --id` does. Re-read
  // after, or a save from the open dialog writes the deleted values back as holds.
  async function resetItemEnrichment(dbId: number, hard: boolean) {
    editError.value = ''
    pinMessage.value = ''
    try {
      const result = await api.post<EnrichmentResetResponse>('/enrichment/reset', {
        item_id: dbId,
        hard,
        user_id: useAppStore().currentUserId,
      })
      pinMessage.value = result.message
      await readEditing(dbId)
    } catch (err) {
      editError.value = err instanceof Error ? err.message : 'Failed to reset enrichment'
    }
  }

  async function saveEdit(dbId: number, data: ItemEditRequest) {
    const app = useAppStore()
    editSaving.value = true
    editError.value = ''
    try {
      const updated = await api.patch<ContentItemResponse>(
        `/items/${dbId}`,
        { ...data, user_id: app.currentUserId },
      )

      syncRow(dbId, updated)
      closeEdit()
    } catch (err) {
      editError.value = err instanceof Error ? err.message : 'Failed to save'
      editSaving.value = false
      throw err
    }
  }

  function openMerge(dbId: number) {
    mergeAnchor.value = items.value.find((one) => one.db_id === dbId) ?? null
    mergeQuery.value = ''
    mergeCandidates.value = []
    mergeError.value = ''
    announcement.value = ''
  }

  function closeMerge() {
    if (mergeTimer) {
      clearTimeout(mergeTimer)
      mergeTimer = null
    }
    mergeAnchor.value = null
    mergeSearching.value = false
    merging.value = false
  }

  function setMergeQuery(value: string) {
    mergeQuery.value = value.slice(0, MAX_SEARCH_LENGTH)
    if (mergeTimer) clearTimeout(mergeTimer)
    mergeTimer = setTimeout(() => {
      mergeTimer = null
      findMergeCandidates()
    }, SEARCH_DEBOUNCE_MS)
  }

  async function findMergeCandidates(): Promise<void> {
    const anchor = mergeAnchor.value
    if (!anchor || !mergeQuery.value.trim()) {
      mergeCandidates.value = []
      return
    }
    mergeSearching.value = true
    mergeError.value = ''
    try {
      const found = await api.get<ContentItemResponse[]>('/items', {
        user_id: useAppStore().currentUserId,
        search: mergeQuery.value,
        type: anchor.content_type,
        include_ignored: true,
        limit: MERGE_CANDIDATE_LIMIT,
      })
      // The anchor matches its own title, and no item may absorb itself.
      mergeCandidates.value = found.filter((one) => one.db_id !== anchor.db_id)
    } catch (err) {
      mergeError.value = err instanceof Error ? err.message : 'Failed to search'
      mergeCandidates.value = []
    } finally {
      mergeSearching.value = false
    }
  }

  async function mergeInto(survivorId: number, absorbedId: number) {
    merging.value = true
    mergeError.value = ''
    try {
      const record = await api.post<MergeRecord>(
        '/merges',
        { survivor_id: survivorId, absorbed_id: absorbedId },
        { user_id: useAppStore().currentUserId },
      )
      closeMerge()
      await resetAndLoad()
      announcement.value =
        `Merged “${record.absorbed_title}” into “${record.survivor_title}”.` +
        ' Undo it from Review duplicates.'
    } catch (err) {
      mergeError.value = err instanceof Error ? err.message : 'Failed to merge'
    } finally {
      merging.value = false
    }
  }

  async function toggleIgnore(dbId: number, ignored: boolean) {
    const app = useAppStore()
    itemError.value = ''
    try {
      await api.patch(`/items/${dbId}/ignore`, {
        ignored,
        user_id: app.currentUserId,
      })

      syncRow(dbId, { ignored })
    } catch (err) {
      failItem('update the item', err)
    }
  }

  async function askDelete(dbId: number) {
    itemError.value = ''
    try {
      deletion.value = await api.get<ItemDeletion>(`/items/${dbId}/deletion`, {
        user_id: useAppStore().currentUserId,
      })
    } catch (err) {
      failItem('read what deleting the item takes', err)
    }
  }

  function cancelDelete() {
    deletion.value = null
  }

  async function deleteItem(dbId: number) {
    // A second confirm would send a DELETE that 404s on the row the first removed.
    deletion.value = null
    if (deleting.has(dbId)) return
    deleting.add(dbId)
    itemError.value = ''
    try {
      const gone = await api.delete<ItemDeletion>(`/items/${dbId}`, {
        user_id: useAppStore().currentUserId,
      })
      const index = items.value.findIndex((one) => one.db_id === dbId)
      if (index >= 0) {
        items.value.splice(index, 1)
        // The next page counts from the server's list, which this row has left.
        offset.value -= 1
      }
      // The count drops on every delete, so a same-title repeat is still a change the live region reads.
      announcement.value = `Deleted “${gone.title}”. ${loadedCount.value}.`
    } catch (err) {
      failItem('delete the item', err)
    } finally {
      deleting.delete(dbId)
    }
  }

  // One content type, or the whole library; no other filter narrows it.
  function exportUrl(format: 'csv' | 'json'): string {
    const app = useAppStore()
    const params = new URLSearchParams({
      format,
      user_id: app.currentUserId.toString(),
    })
    if (typeFilter.value) params.set('type', typeFilter.value)

    return `/api/items/export?${params}`
  }

  function exportLibrary(format: 'csv' | 'json') {
    window.location.href = exportUrl(format)
  }

  return {
    items,
    offset,
    hasMore,
    loading,
    error,
    itemError,
    typeFilter,
    statusFilter,
    enrichmentFilter,
    showIgnored,
    needsRating,
    sortBy,
    searchQuery,
    searchLoading,
    searchAnnouncement,
    editingItem,
    editSaving,
    editError,
    pinCandidates,
    pinned,
    pinSearching,
    pinMessage,
    pinSearchError,
    fieldWriters,
    mergeAnchor,
    mergeQuery,
    mergeCandidates,
    mergeSearching,
    merging,
    mergeError,
    deletion,
    announcement,
    totalLoaded,
    loadedCount,
    resetAndLoad,
    load,
    loadMore,
    cleanup,
    setFilter,
    clearFilters,
    openEdit,
    closeEdit,
    saveEdit,
    findPinCandidates,
    pinEnrichment,
    retryEnrichment,
    resetItemEnrichment,
    loadFieldWriters,
    chooseFieldWriter,
    openMerge,
    closeMerge,
    setMergeQuery,
    mergeInto,
    toggleIgnore,
    askDelete,
    cancelDelete,
    deleteItem,
    exportUrl,
    exportLibrary,
  }
})
