import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Route, Routes, useParams, useSearchParams } from 'react-router-dom'
import { PlayerProvider, usePlayer } from '@/player/PlayerProvider'
import { ActiveServerMediaUI } from '@/components/shared/ActiveServerMediaUI'
import { useMediaUI } from '@/components/shared/MediaUIContext'
import { useApplySettings } from '@/hooks/useApplySettings'
import { setAbsToken } from '@/lib/absTokens'
import { ConfigPlugins } from '@/pages/config/ConfigPlugins'
import { HomePage } from '@/pages/HomePage'
import { ItemDetailPage } from '@/pages/ItemDetailPage'
import { LibraryPage } from '@/pages/LibraryPage'
import { PlayerPage } from '@/pages/PlayerPage'
import { ReaderPage } from '@/pages/ReaderPage'
import type { LinkedServer } from '@/types/server'

// DEV-ONLY harness for plugins: the real pages and player against a HearthShelf
// server that allows this origin (HS_APP_ORIGIN), without signing in to the app.
//   /dev/plugins?server=<origin>&token=<admin token>     the admin page
//   /dev/plugins/home?server=...&token=...               Home
//   /dev/plugins/library?server=...&token=...            the library
//   /dev/plugins/book/<itemId>?server=...&token=...      a book
//   /dev/plugins/reader/<itemId>?server=...&token=...    its reader
//   /dev/plugins/player/<itemId>?server=...&token=...    the player, with it loaded
// Gated to import.meta.env.DEV in the router.

const SERVER_ID = 'plugins-harness'
const SERVERS_KEY = ['servers']

function PlayerReadout() {
  const player = usePlayer()
  return (
    <div className="fixed right-2 bottom-2 z-50 flex gap-2 rounded bg-black/80 p-2 text-xs text-white">
      <button onClick={player.togglePlay}>{player.playing ? 'pause' : 'play'}</button>
      <span data-testid="pos">{player.positionSec.toFixed(1)}</span>
    </div>
  )
}

function LoadedPlayer() {
  const { itemId } = useParams()
  const { playItem } = useMediaUI()
  const loaded = useRef(false)
  useEffect(() => {
    if (!itemId || loaded.current) return
    loaded.current = true
    void playItem(itemId, { autoplay: false })
  }, [itemId, playItem])
  return <PlayerPage />
}

export function PluginsHarness() {
  useApplySettings()
  const [params] = useSearchParams()
  const qc = useQueryClient()
  // Read once: moving between the pages below drops the query string.
  const [server] = useState(() => params.get('server') ?? 'http://localhost:9277')
  const [token] = useState(() => params.get('token') ?? 'dev')
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const stub: LinkedServer = { id: SERVER_ID, name: 'Harness', url: server, status: 'online' }
    qc.setQueryDefaults(SERVERS_KEY, { queryFn: () => [stub], staleTime: Infinity })
    qc.setQueryData(SERVERS_KEY, [stub])
    setAbsToken(SERVER_ID, token)
    setReady(true)
  }, [qc, server, token])
  if (!ready) return null
  return (
    <PlayerProvider>
      <ActiveServerMediaUI>
        <Routes>
          <Route
            index
            element={
              <div className="page">
                <ConfigPlugins />
              </div>
            }
          />
          <Route path="home" element={<HomePage />} />
          <Route path="library" element={<LibraryPage />} />
          <Route path="book/:itemId" element={<ItemDetailPage />} />
          <Route path="reader/:itemId" element={<ReaderPage />} />
          <Route path="player/:itemId" element={<LoadedPlayer />} />
        </Routes>
      </ActiveServerMediaUI>
      <PlayerReadout />
    </PlayerProvider>
  )
}
