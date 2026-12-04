/**
 * Series-follow suggestions for the active server: series the reader has
 * finished 3+ books of and does not follow. Follow is a normal series follow;
 * No thanks means it is never suggested again. Either answer also clears the
 * tray row server-side, so suggestions, follows and notifications all refresh.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { seriesSuggestionFollow, type HSSeriesSuggestion } from '@hearthshelf/core'
import { useActiveServer } from '@/hooks/useActiveServer'
import {
  dismissSeriesSuggestion,
  getSeriesSuggestions,
  seriesSuggestionKeys,
} from '@/api/absSeriesSuggestions'
import { createSubscription, subscriptionKeys } from '@/api/absSubscriptions'
import { notificationKeys } from '@/api/absNotifications'

export function useSeriesSuggestions() {
  const { target } = useActiveServer()
  return useQuery<HSSeriesSuggestion[]>({
    queryKey: seriesSuggestionKeys.list(target?.serverId ?? ''),
    queryFn: () => (target ? getSeriesSuggestions(target) : Promise.resolve([])),
    enabled: Boolean(target),
    staleTime: 5 * 60 * 1000,
  })
}

function useRefresh() {
  const qc = useQueryClient()
  const { target } = useActiveServer()
  return () => {
    const id = target?.serverId ?? ''
    void qc.invalidateQueries({ queryKey: seriesSuggestionKeys.list(id) })
    void qc.invalidateQueries({ queryKey: subscriptionKeys.list(id) })
    void qc.invalidateQueries({ queryKey: notificationKeys.list(id) })
  }
}

export function useAcceptSeriesSuggestion() {
  const { target } = useActiveServer()
  const refresh = useRefresh()
  return useMutation({
    mutationFn: (s: HSSeriesSuggestion) => createSubscription(target!, seriesSuggestionFollow(s)),
    onSuccess: refresh,
  })
}

export function useDismissSeriesSuggestion() {
  const { target } = useActiveServer()
  const refresh = useRefresh()
  return useMutation({
    mutationFn: (absSeriesId: string) => dismissSeriesSuggestion(target!, absSeriesId),
    onSuccess: refresh,
  })
}
