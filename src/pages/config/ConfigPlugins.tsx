import { useQuery } from '@tanstack/react-query'
import { getPlugins, pluginKeys } from '@/api/absPlugins'
import { useActiveServer } from '@/hooks/useActiveServer'
import { Icon } from '@/components/common/Icon'
import { LoadingSpinner } from '@/components/common/LoadingSpinner'
import { PluginCard } from '@/pages/config/PluginCard'

/** Admin page for plugins: each is added and removed on its own. */
export function ConfigPlugins() {
  const { target } = useActiveServer()
  const { data, isError } = useQuery({
    queryKey: pluginKeys.all(target?.serverId ?? ''),
    queryFn: () => getPlugins(target!),
    enabled: Boolean(target),
    refetchInterval: (q) => (q.state.data?.some((p) => p.running) ? 2000 : 15_000),
  })

  return (
    <>
      <div className="page-head">
        <div className="eyebrow">Admin</div>
        <h1 className="title-xl">Plugins</h1>
        <p className="page-sub">
          Extra features you can add to this server. They run in the background on the server
          itself, and nothing is sent anywhere else.
        </p>
      </div>

      {isError && !data && (
        <div className="rr-err">
          <Icon name="error" fill /> Could not load this page. Try again in a moment.
        </div>
      )}
      {data === undefined && !isError && <LoadingSpinner className="py-12" label="Loading..." />}
      {data === null && (
        <div className="banner info">
          <Icon name="info" /> Update HearthShelf on this server to use plugins.
        </div>
      )}
      {target && data?.map((p) => <PluginCard key={p.id} target={target} plugin={p} />)}
    </>
  )
}
