import * as session from '@deepseek-ai/dsh-session'

export type RecordApi = Pick<typeof import('@deepseek-ai/dsh-session-store'), 'appendPluginRecord' | 'pluginRecordOf'>

// DSH moved both helpers in 0.2.3-alpha.3. Use the host's own implementation
// because it accesses private fields on the live Session instance.
function hasRecordApi(api: object): api is RecordApi {
  return 'appendPluginRecord' in api && typeof api.appendPluginRecord === 'function'
    && 'pluginRecordOf' in api && typeof api.pluginRecordOf === 'function'
}

export async function loadRecordApi(): Promise<RecordApi> {
  if (hasRecordApi(session)) return session
  const store = await import('@deepseek-ai/dsh-session-store')
  if (!hasRecordApi(store)) throw new TypeError('The installed DSH runtime lacks session record support.')
  return store
}
