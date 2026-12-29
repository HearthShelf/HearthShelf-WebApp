import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { getReadAlongBooks, readAlongBooksKey } from '@/api/absReadAlong'
import { useActiveServer } from '@/hooks/useActiveServer'

/** The books on the selected server whose page can follow the audio, by item id. */
export function useReadAlongBooks(): ReadonlySet<string> {
  const { target } = useActiveServer()
  const { data } = useQuery({
    queryKey: readAlongBooksKey(target?.serverId ?? ''),
    queryFn: () => getReadAlongBooks(target!),
    enabled: Boolean(target),
    staleTime: 5 * 60 * 1000,
  })
  return useMemo(() => new Set(data), [data])
}
