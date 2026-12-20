import { useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { HSContactSettings } from '@hearthshelf/core'
import { ContactLinks } from '@/components/social/ContactLinks'
import { ContactLinksSettings, contactKeys } from '@/components/settings/ContactLinksSettings'

// DEV-ONLY visual harness for contact links: the profile chips and the settings
// editor, seeded with mock account data (the real editor reads the control
// plane, which needs a signed-in session). Saving fails here; that's expected.
const SEED: HSContactSettings = {
  links: [
    { kind: 'discord', value: 'bramblewick' },
    { kind: 'bluesky', value: 'bramblewick.bsky.social' },
    { kind: 'storygraph', value: 'bramblewick' },
    { kind: 'goodreads', value: 'https://www.goodreads.com/user/show/1234-bramble-wick' },
  ],
  servers: [
    { serverId: 's1', name: 'Family Shelf', shared: true },
    { serverId: 's2', name: 'Book Club', shared: false },
  ],
}

export function ContactLinksHarness() {
  const [client] = useState(() => {
    const qc = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false } },
    })
    qc.setQueryData(contactKeys.settings, SEED)
    return qc
  })
  return (
    <QueryClientProvider client={client}>
      <div className="page fade-in" style={{ maxWidth: 900, margin: '0 auto', padding: 24 }}>
        <div className="page-head profile-head">
          <div>
            <div className="eyebrow">Community</div>
            <h1 className="title-xl">bramblewick</h1>
            <p className="page-sub">412h listened &middot; 58 books finished</p>
            <ContactLinks links={SEED.links} />
          </div>
        </div>
        <div style={{ marginTop: 40 }}>
          <ContactLinksSettings />
        </div>
      </div>
    </QueryClientProvider>
  )
}
