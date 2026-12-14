import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Loader2, AlertCircle } from 'lucide-react'
import { useServers } from '@/hooks/useServers'
import { mintGrant } from '@/api/controlPlane'
import { Button } from '@/components/ui/Button'

/**
 * On-box sign-in bounce. A user who opened a server's OWN page directly (not
 * signed into Clerk) is sent here by the box's "Sign in with HearthShelf" button:
 *   <box>/login -> app.hearthshelf.com/connect-box?server=<serverId>
 * This route requires Clerk auth (RequireAuth wraps it), so by the time it runs
 * the user is signed in. We mint a server-scoped grant and redirect the browser
 * BACK to that server with the grant in the URL FRAGMENT (never the query - so it
 * isn't logged), where the box's /hs/hosted/connect-land page redeems it.
 *
 * Return target (Plex-style): we send the user BACK to the exact origin they were
 * on (the box passes ?return=<its origin>), so someone who started on the LAN IP
 * stays on the LAN IP. The grant is aud-pinned to the server, but that is exactly
 * why the return host matters: whoever receives it can sign in to THIS server as
 * this user. So a return is honored straight away only when it is the server's
 * own public host (or another name under its hs.direct hash). A LAN, loopback or
 * .local address cannot be checked from here (the control plane only knows the
 * public URL), so the user is shown it and asked before we send the grant there.
 * Anything else falls back to the server's canonical public_url.
 */

// Is this hostname a private/LAN/loopback address? IPv4 RFC1918 + loopback +
// .local; not exhaustive for IPv6 but covers the common self-hosted cases.
function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase()
  if (h === 'localhost' || h.endsWith('.local')) return true
  if (h.startsWith('127.')) return true
  if (h.startsWith('10.')) return true
  if (h.startsWith('192.168.')) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true
  if (h === '[::1]' || h === '::1') return true
  return false
}

// <ip-label>.<hash>.d.hearthshelf.com -> "<hash>.d.hearthshelf.com", else null.
function hsDirectSuffix(host: string): string | null {
  const m = /^[^.]+\.([a-z0-9]+\.d\.hearthshelf\.com)$/.exec(host)
  return m ? m[1] : null
}

interface ReturnChoice {
  origin: string
  /** The origin is a LAN-style address we could not verify; ask first. */
  confirm: boolean
}

function pickReturnOrigin(returnParam: string | null, serverUrl: string): ReturnChoice {
  const canonical = serverUrl.replace(/\/$/, '')
  if (!returnParam) return { origin: canonical, confirm: false }
  try {
    const ret = new URL(returnParam)
    if (ret.protocol !== 'https:' && ret.protocol !== 'http:') return { origin: canonical, confirm: false }
    const origin = `${ret.protocol}//${ret.host}` // origin only - drop any path/query
    const serverHost = new URL(canonical).hostname.toLowerCase()
    const retHost = ret.hostname.toLowerCase()
    if (retHost === serverHost) return { origin, confirm: false }
    const suffix = hsDirectSuffix(serverHost)
    if (suffix && ret.protocol === 'https:' && hsDirectSuffix(retHost) === suffix) {
      return { origin, confirm: false }
    }
    if (isPrivateHost(retHost)) return { origin, confirm: true }
  } catch {
    // malformed return - fall through to canonical
  }
  return { origin: canonical, confirm: false }
}

export function ConnectBoxPage() {
  const [params] = useSearchParams()
  const serverId = params.get('server') || ''
  const { data: servers, isLoading, isError } = useServers()
  const [error, setError] = useState<string | null>(null)
  const ran = useRef(false)
  const [pending, setPending] = useState<{ lan: string; canonical: string } | null>(null)

  async function goTo(origin: string) {
    setPending(null)
    try {
      const { grant } = await mintGrant(serverId)
      // Grant in the fragment so it never hits a server log or referrer.
      // /connect-land is an SPA route on the box (NOT under /hs/, which nginx
      // proxies to the backend).
      window.location.replace(`${origin}/connect-land#grant=${encodeURIComponent(grant)}`)
    } catch {
      setError('Could not start sign-in. Please try again.')
    }
  }

  useEffect(() => {
    if (ran.current) return
    if (isLoading) return
    if (!serverId) {
      setError('Missing server.')
      return
    }
    if (isError || !servers) {
      setError('Could not load your servers.')
      return
    }
    const server = servers.find((s) => s.id === serverId)
    if (!server) {
      // The signed-in user isn't linked to this server - nothing to grant.
      setError('You are not linked to this server.')
      return
    }
    ran.current = true
    const choice = pickReturnOrigin(params.get('return'), server.url)
    if (choice.confirm) {
      setPending({ lan: choice.origin, canonical: server.url.replace(/\/$/, '') })
      return
    }
    void goTo(choice.origin)
  }, [serverId, servers, isLoading, isError])

  return (
    <div className="mx-auto max-w-md py-24 text-center">
      {error ? (
        <div className="flex flex-col items-center gap-3">
          <AlertCircle className="text-destructive" size={28} />
          <p className="t-body text-card-foreground">{error}</p>
        </div>
      ) : pending ? (
        <div className="flex flex-col items-center gap-4">
          <p className="t-body text-card-foreground">
            Sign in to your server at <b>{new URL(pending.lan).host}</b>?
          </p>
          <p className="t-body text-muted-foreground">
            Only continue if that is the address you just opened your server on. If you did not
            just click "Sign in with HearthShelf" on your own server, choose the other option.
          </p>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button onClick={() => void goTo(pending.lan)}>Continue to {new URL(pending.lan).host}</Button>
            <Button variant="secondary" onClick={() => void goTo(pending.canonical)}>
              Use {new URL(pending.canonical).host} instead
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-3 text-muted-foreground">
          <Loader2 className="animate-spin" size={24} />
          <p className="t-body">Signing you in to your server...</p>
        </div>
      )}
    </div>
  )
}
