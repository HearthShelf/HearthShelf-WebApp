import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  applyAudioTextSettings,
  applyReadAlongSettings,
  type HSAudioTextSettings,
  type HSPluginId,
  type HSPluginStatus,
  type HSReadAlongSettings,
} from '@hearthshelf/core'
import type { AbsTarget } from '@/api/absLibrary'
import { pluginKeys, savePluginSettings } from '@/api/absPlugins'

type Patch = Partial<HSAudioTextSettings & HSReadAlongSettings>

function withPatch(p: HSPluginStatus, id: HSPluginId, patch: Patch): HSPluginStatus {
  if (p.id !== id) return p
  const { audioText, readAlong } = p
  return {
    ...p,
    ...(audioText && {
      audioText: { ...audioText, settings: applyAudioTextSettings(audioText.settings, patch) },
    }),
    ...(readAlong && {
      readAlong: { ...readAlong, settings: applyReadAlongSettings(readAlong.settings, patch) },
    }),
  }
}

/** Save a plugin's settings. A change shows straight away; the server's answer, or
 *  the next look at it, corrects it. */
export function usePluginSettings(target: AbsTarget, id: HSPluginId) {
  const qc = useQueryClient()
  const key = pluginKeys.all(target.serverId)
  return useMutation({
    mutationFn: (patch: Patch) => savePluginSettings(target, id, patch),
    onMutate: async (patch) => {
      await qc.cancelQueries({ queryKey: key })
      qc.setQueryData<HSPluginStatus[]>(key, (all) => all?.map((p) => withPatch(p, id, patch)))
    },
    onSuccess: (next) =>
      qc.setQueryData<HSPluginStatus[]>(key, (all) =>
        all?.map((p) => (p.id === next.id ? next : p)),
      ),
    onError: () => void qc.invalidateQueries({ queryKey: key }),
  })
}
