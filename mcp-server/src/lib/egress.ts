/**
 * Resolve-then-check guard for outbound fetches to addresses a user supplied.
 *
 * Checking only the hostname's spelling misses an ordinary name whose DNS
 * points at private space. Before fetching, look the name up over DNS-over-HTTPS
 * and refuse when any A/AAAA answer is non-public. Cloudflare's runtime already
 * refuses connections to private ranges, so this is the second layer, and it
 * keeps a rebinding window (the fetch resolves again); its job is to refuse the
 * common case outright and consistently.
 *
 * A copy of this file lives in control-plane/src/lib/egress.ts (separate Worker,
 * no shared package); keep the two in step.
 */

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/

/** True for any IPv4/IPv6 literal outside public unicast space. */
export function isNonPublicIp(raw: string): boolean {
  let ip = raw.toLowerCase()
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1)
  if (IPV4.test(ip)) {
    const o = ip.split('.').map(Number)
    if (o.some((n) => n > 255)) return true
    const [a, b] = o
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) || // CGNAT
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0) || // 192.0.0.0/24 + 192.0.2.0/24
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) || // benchmarking
      a >= 224
    )
  }
  if (ip.includes(':')) {
    if (ip === '::' || ip === '::1') return true
    if (/^f[cd]/.test(ip)) return true // fc00::/7
    if (/^fe[89ab]/.test(ip)) return true // fe80::/10
    if (/^ff/.test(ip)) return true // multicast
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip)
    if (mapped) return isNonPublicIp(mapped[1])
    if (/^64:ff9b::/.test(ip)) return true // NAT64
    return false
  }
  return false
}

type DohAnswer = { type: number; data: string }

async function lookup(host: string, type: 'A' | 'AAAA'): Promise<string[]> {
  const res = await fetch(
    `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`,
    { headers: { Accept: 'application/dns-json' } },
  )
  if (!res.ok) throw new Error(`doh_${res.status}`)
  const body = (await res.json()) as { Answer?: DohAnswer[] }
  const want = type === 'A' ? 1 : 28
  return (body.Answer ?? []).filter((a) => a.type === want).map((a) => a.data)
}

/**
 * Refusal reason when `origin` must not be fetched, else null. Fails closed:
 * a lookup that cannot be completed refuses the fetch.
 */
export async function checkEgress(origin: string): Promise<string | null> {
  let host: string
  try {
    host = new URL(origin).hostname
  } catch {
    return 'bad_origin'
  }
  if (!host) return 'bad_origin'
  if (IPV4.test(host) || host.includes(':') || host.startsWith('[')) {
    return isNonPublicIp(host) ? 'private_ip' : null
  }
  try {
    const [v4, v6] = await Promise.all([lookup(host, 'A'), lookup(host, 'AAAA')])
    if ([...v4, ...v6].some(isNonPublicIp)) return 'private_ip'
  } catch {
    return 'dns_failed'
  }
  return null
}
