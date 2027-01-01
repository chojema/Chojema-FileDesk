import type { PaneSide, ServerConnection, ServerProfile, ServerProtocol } from '@shared/types'
import { alertBox, busy, choose } from './dialogs'
import { api, el, t } from './util'

const defaults = (): ServerProfile => ({ id: '', name: '', protocol: 'ftps', host: '', port: 21, username: '', remoteDir: '', privateKeyPath: '', rememberPassword: false })
const portFor = (p: string): number => p === 'sftp' ? 22 : p === 'ftps-implicit' ? 990 : 21

export async function connectDialog(initial?: { profileId?: string; side?: PaneSide }): Promise<{ connection: ServerConnection; side: PaneSide } | null> {
  let profiles = await api.serverProfiles()
  let profile = profiles.find(p => p.id === initial?.profileId) || defaults()
  let password = '', passphrase = '', saveProfile = true, side: PaneSide = initial?.side || 'right'
  let portValue = profile.id ? String(profile.port) : ''
  while (true) {
    const saved = el('select', { id: 'server-saved' })
    saved.append(el('option', { value: '', textContent: t('server.new') }))
    profiles.forEach(p => saved.append(el('option', { value: p.id, textContent: `${p.name} · ${p.protocol.toUpperCase()}`, selected: p.id === profile.id })))
    const name = el('input', { type: 'text', id: 'server-name', value: profile.name })
    const protocol = el('select', { id: 'server-protocol' })
    ;([['ftps', 'FTPS · TLS'], ['sftp', 'SFTP · SSH'], ['ftp', 'FTP · No TLS'], ['ftps-implicit', 'FTPS · Implicit TLS']] as const).forEach(([value, label]) => protocol.append(el('option', { value, textContent: label, selected: value === profile.protocol })))
    const host = el('input', { type: 'text', id: 'server-host', value: profile.host, placeholder: 'server.example.com / sftp://user@host:22/folder', autocomplete: 'off' })
    const port = el('input', { type: 'number', id: 'server-port', value: portValue, min: '1', max: '65535' })
    const portHint = el('p', { class: 'hint', id: 'server-port-hint' })
    port.setAttribute('aria-describedby', portHint.id)
    const username = el('input', { type: 'text', id: 'server-user', value: profile.username, autocomplete: 'off' })
    const secret = el('input', { type: 'password', id: 'server-password', value: password, autocomplete: 'off', placeholder: profile.hasPassword ? t('server.savedPassword') : '' })
    const dir = el('input', { type: 'text', id: 'server-path', value: profile.remoteDir, placeholder: '/' })
    const key = el('input', { type: 'text', id: 'server-key', value: profile.privateKeyPath })
    const pick = el('button', { type: 'button', class: 'btn', title: t('server.keyPick'), textContent: '…' })
    pick.addEventListener('click', () => { void api.pickPrivateKey().then(p => { if (p) key.value = p }) })
    const phrase = el('input', { type: 'password', id: 'server-passphrase', value: passphrase, autocomplete: 'off' })
    const save: HTMLInputElement = el('input', { type: 'checkbox', id: 'server-save', checked: saveProfile })
    const remember = el('input', { type: 'checkbox', id: 'server-remember', checked: profile.rememberPassword })
    const pane = el('select', { id: 'server-pane' }, ...(['left', 'right'] as const).map(s => el('option', { value: s, textContent: t(s === 'left' ? 'server.left' : 'server.right'), selected: s === side })))
    const field = (label: Parameters<typeof t>[0], control: HTMLElement): HTMLDivElement => {
      const target = control.matches('input, select') ? control : control.querySelector('input, select')
      return el('div', { class: 'field' }, el('label', { textContent: t(label), htmlFor: target?.id || '' }), control)
    }
    const sshFields = el('div', { class: 'server-ssh' }, field('server.key', el('div', { class: 'input-action' }, key, pick)), field('server.passphrase', phrase))
    const tls = () => {
      sshFields.hidden = protocol.value !== 'sftp'
      port.placeholder = String(portFor(protocol.value))
      portHint.textContent = t('server.portHint', { port: portFor(protocol.value) })
    }
    save.addEventListener('change', () => { remember.disabled = !save.checked; if (!save.checked) remember.checked = false })
    remember.disabled = !save.checked
    protocol.addEventListener('change', tls)
    const importUrl = () => {
      if (!/^[a-z]+:\/\//i.test(host.value.trim())) return
      try {
        const u = new URL(host.value.trim())
        if (!['ftp:', 'ftps:', 'sftp:'].includes(u.protocol)) return
        protocol.value = u.protocol.slice(0, -1)
        host.value = u.hostname
        port.value = u.port || ''
        if (u.username) username.value = decodeURIComponent(u.username)
        if (u.password) secret.value = decodeURIComponent(u.password)
        if (u.pathname && u.pathname !== '/') dir.value = decodeURIComponent(u.pathname).replace(/^\/(?=~(\/|$))/, '') // sftp://host/~/dir means the home folder
        tls()
      } catch { /* validation below keeps the dialog's input intact */ }
    }
    host.addEventListener('change', importUrl)
    saved.addEventListener('change', () => {
      profile = profiles.find(p => p.id === saved.value) || defaults()
      name.value = profile.name; protocol.value = profile.protocol; host.value = profile.host; port.value = profile.id ? String(profile.port) : ''
      username.value = profile.username; dir.value = profile.remoteDir; key.value = profile.privateKeyPath
      secret.value = ''; phrase.value = ''; secret.placeholder = profile.hasPassword ? t('server.savedPassword') : ''
      remember.checked = profile.rememberPassword; tls()
    })
    tls()
    const form = el('div', { class: 'server-form' },
      field('server.saved', saved), field('server.name', name),
      el('div', { class: 'field-pair' }, field('server.protocol', protocol), field('server.port', el('div', {}, port, portHint))),
      field('server.host', host),
      el('div', { class: 'field-pair' }, field('server.user', username), field('server.password', secret)),
      field('server.path', dir), sshFields, field('server.side', pane),
      el('label', { class: 'check' }, save, t('server.save')),
      el('label', { class: 'check' }, remember, t('server.remember'))
    )
    const pending = choose({ title: t('server.connect'), extra: form, buttons: [
      { id: 'cancel', label: t('btn.cancel') },
      { id: 'remove', label: t('server.remove') },
      { id: 'save', label: t('server.saveOnly') },
      { id: 'connect', label: t('server.connectNow'), kind: 'primary' }
    ], cancelId: 'cancel' })
    if (profile.id && !profile.hasPassword) (profile.privateKeyPath ? phrase : secret).focus()
    else if (profiles.length) saved.focus()
    else host.focus()
    const result = await pending
    if (result === 'cancel') return null
    importUrl()
    profile = { id: profile.id, name: name.value, protocol: protocol.value as ServerProtocol, host: host.value, port: Number(port.value || portFor(protocol.value)), username: username.value, remoteDir: dir.value, privateKeyPath: key.value, rememberPassword: remember.checked, hasPassword: profile.hasPassword }
    portValue = port.value; password = secret.value; passphrase = phrase.value; saveProfile = save.checked; side = pane.value as PaneSide
    if (result === 'remove') {
      if (!profile.id) await alertBox(t('server.remove'), t('server.pickToRemove'))
      else if (await confirmRemove(profile.id)) { profiles = await api.serverProfiles(); profile = defaults(); password = ''; passphrase = '' }
      continue
    }
    if (result === 'save') {
      const stored = await api.saveServerProfile({ profile, password, passphrase, saveProfile: true })
      if (stored.ok) return null
      await alertBox(t('dlg.error.title'), stored.error || '')
      continue
    }
    const progress = busy(t('server.connecting'))
    let connected
    try { connected = await api.connectServer({ profile, password, passphrase, saveProfile }) }
    finally { progress.close() }
    if (connected.ok && connected.value) return { connection: connected.value, side }
    await alertBox(t('dlg.error.title'), connected.error || '')
  }
}

/** Asks before removing a saved server and its stored credential; true when removed. */
export async function confirmRemove(id: string): Promise<boolean> {
  const ok = await choose({ title: t('server.remove'), message: t('server.removeConfirm'), buttons: [{ id: 'cancel', label: t('btn.cancel') }, { id: 'remove', label: t('server.remove'), kind: 'danger' }], cancelId: 'cancel' })
  if (ok === 'remove') await api.removeServerProfile(id)
  return ok === 'remove'
}

/**
 * Connects a saved server from the Server menu. Uses the saved password, key or anonymous login
 * directly; otherwise, or when that fails, opens the connection dialog with the server selected.
 */
export async function connectSaved(id: string, side: PaneSide): Promise<{ connection: ServerConnection; side: PaneSide } | null> {
  const open = (await api.serverConnections()).find(c => c.id === id)
  if (open) return { connection: open, side }
  const profile = (await api.serverProfiles()).find(p => p.id === id)
  if (!profile) return null
  if (profile.hasPassword || profile.privateKeyPath || profile.username === 'anonymous') {
    const progress = busy(t('server.connecting'))
    let connected
    try { connected = await api.connectServer({ profile, password: '', passphrase: '', saveProfile: true }) }
    finally { progress.close() }
    if (connected.ok && connected.value) return { connection: connected.value, side }
    await alertBox(t('dlg.error.title'), connected.error || '')
  }
  return connectDialog({ profileId: id, side })
}
