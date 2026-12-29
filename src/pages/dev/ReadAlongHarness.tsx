import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { PlayerProvider, usePlayer } from '@/player/PlayerProvider'
import { MediaUIProvider, type MediaUI } from '@/components/shared/MediaUIContext'
import { setAbsToken } from '@/lib/absTokens'
import { ReaderPage } from '@/pages/ReaderPage'
import type { LinkedServer } from '@/types/server'

// DEV-ONLY harness for Read with audio: the real reader and the real player against
// any server that answers /api/items/:id, its ebook and audio, and
// /hs/readalong/:id. Pass ?server=<origin>&item=<id>&token=<token>&at=<seconds>.
// Gated to import.meta.env.DEV in the router.

const STUB_UI: MediaUI = { coverUrl: () => null, openItem: () => {}, playItem: () => {} }
const SERVER_ID = 'read-along-harness'
const SERVERS_KEY = ['servers']

function Harness({ server, item, at }: { server: string; item: string; at: number }) {
  const player = usePlayer()
  const { play } = player
  useEffect(() => {
    play({
      serverId: SERVER_ID,
      serverUrl: server,
      itemId: item,
      title: 'Read with audio harness',
      coverUrl: null,
      tracks: [
        { ino: '1', index: 1, startOffsetSec: 0, durationSec: 41295, url: `${server}/audio` },
      ],
      chapters: [],
      totalDurationSec: 41295,
      startAtSec: at,
      autoplay: false,
    })
  }, [play, server, item, at])
  return (
    <>
      <ReaderPage itemId={item} />
      <div className="fixed right-2 bottom-2 z-50 flex gap-2 rounded bg-black/80 p-2 text-xs text-white">
        <button onClick={player.togglePlay}>{player.playing ? 'pause' : 'play'}</button>
        <button onClick={() => player.seekTo(player.positionSec + 60)}>+60s</button>
        <span data-testid="pos">{player.positionSec.toFixed(1)}</span>
      </div>
    </>
  )
}

export function ReadAlongHarness() {
  const [params] = useSearchParams()
  const qc = useQueryClient()
  const server = params.get('server') ?? 'http://localhost:8931'
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const stub: LinkedServer = { id: SERVER_ID, name: 'Harness', url: server, status: 'online' }
    qc.setQueryDefaults(SERVERS_KEY, { queryFn: () => [stub], staleTime: Infinity })
    qc.setQueryData(SERVERS_KEY, [stub])
    setAbsToken(SERVER_ID, params.get('token') ?? 'dev')
    setReady(true)
  }, [params, qc, server])
  if (!ready) return null
  return (
    <PlayerProvider>
      <MediaUIProvider value={STUB_UI}>
        <Harness
          server={server}
          item={params.get('item') ?? 'book2'}
          at={Number(params.get('at') ?? 0)}
        />
      </MediaUIProvider>
    </PlayerProvider>
  )
}
