import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import ssh2 from 'ssh2'
import { FileService } from '../src/main/file-service'
import { expandHome } from '../src/main/home-path'
import type * as Local from '../src/main/fsops'
import { RemoteManager } from '../src/main/remote'
import type { ServerProtocol } from '../src/shared/types'

for (const protocol of ['ftp', 'ftps', 'ftps-implicit'] as ServerProtocol[]) {
  test(`${protocol}: SSH greeting gives protocol guidance before login`, { timeout: 4000 }, async () => {
    const sockets = new Set<Socket>(), received: string[] = []
    const server = createServer(socket => {
      sockets.add(socket)
      socket.on('error', () => {})
      socket.on('data', data => received.push(data.toString()))
      socket.write('S')
      setTimeout(() => { if (!socket.destroyed) socket.write('SH-2.0-OpenSSH_8.7\r\n') }, 20)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const remote = new RemoteManager(async () => { throw Error('Unexpected trust prompt') })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await assert.rejects(Promise.race([
        remote.connect({ profile: { id: 'ssh-fixture', name: '', protocol, host: '127.0.0.1', port, username: 'fixture-user', remoteDir: '', privateKeyPath: '', rememberPassword: false }, password: 'fixture-password', passphrase: '', saveProfile: false }),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(Error('No protocol guidance within one second')), 1000) })
      ]), (error: Error) => {
        assert.match(error.message, /SFTP.*SSH/)
        assert.equal(error.cause, protocol === 'ftps-implicit' ? 'server.tlsMismatch' : 'server.sftpRequired')
        return true
      })
      assert.equal(received.some(data => /USER fixture-user|PASS fixture-password/.test(data)), false)
      assert.deepEqual(remote.connections(), [])
    } finally {
      clearTimeout(timer)
      await remote.closeAll()
      for (const socket of sockets) socket.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
}

test('FTP greeting containing SSH text still connects and disconnects normally', async () => {
  const sockets = new Set<Socket>(), commands: string[] = []
  const server = createServer(socket => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.write('220 FTP with SSH-2.0-compatible accounts\r\n')
    let pending = ''
    socket.on('data', data => {
      pending += data.toString()
      const lines = pending.split('\r\n')
      pending = lines.pop()!
      for (const line of lines) {
        commands.push(line)
        const command = line.split(' ')[0]
        const reply = command === 'USER' ? '331 Password required' : command === 'PASS' ? '230 Logged in' : command === 'PWD' ? '257 "/home/user"' : command === 'FEAT' ? '211 No features' : command === 'QUIT' ? '221 Goodbye' : '200 OK'
        socket.write(reply + '\r\n')
      }
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const remote = new RemoteManager(async () => false)
  try {
    const connection = await remote.connect({ profile: { id: 'ftp-fixture', name: '', protocol: 'ftp', host: '127.0.0.1', port, username: 'fixture-user', remoteDir: '~/docs', privateKeyPath: '', rememberPassword: false }, password: 'fixture-password', passphrase: '', saveProfile: false })
    assert.equal(remote.connections().length, 1)
    assert.ok(commands.includes('USER fixture-user'))
    assert.ok(commands.includes('PASS fixture-password'))
    assert.ok(commands.includes('CWD /home/user/docs'), '~ in the start folder is the login folder')
    await remote.disconnect(connection.root)
    assert.deepEqual(remote.connections(), [])
  } finally {
    await remote.closeAll()
    for (const socket of sockets) socket.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('~ expands only as a leading path segment', () => {
  assert.equal(expandHome('~', '/h', path.posix.join), '/h')
  assert.equal(expandHome('~/a', '/', path.posix.join), '/a')
  for (const p of ['', '/a/~', '~user/a', 'a~']) assert.equal(expandHome(p, '/h', path.posix.join), p)
})

test('SFTP: ~ works in the private key path, start folder and path bar', { timeout: 10000 }, async () => {
  const local = await fs.mkdtemp(path.join(os.tmpdir(), 'filedesk-home-'))
  const variable = process.platform === 'win32' ? 'USERPROFILE' : 'HOME', original = process.env[variable]
  const pair = ssh2.utils.generateKeyPairSync('ed25519')
  await fs.writeFile(path.join(local, 'id'), pair.private)
  const expected = ssh2.utils.parseKey(pair.public) as ssh2.ParsedKey
  const server = new ssh2.Server({ hostKeys: [pair.private] }, client => {
    client.on('error', () => {})
    client.on('authentication', ctx => {
      if (ctx.method === 'publickey' && ctx.key.data.equals(expected.getPublicSSH())) ctx.accept()
      else ctx.reject(['publickey'])
    })
    client.on('session', accept => accept().on('sftp', acceptSftp => {
      const sftp = acceptSftp(), { STATUS_CODE } = ssh2.utils.sftp
      const attrs = { mode: 0o040755, uid: 0, gid: 0, size: 0, atime: 0, mtime: 0 }
      let listed = false
      // Like OpenSSH, ~ has no special meaning to this server.
      sftp.on('REALPATH', (id, p) => sftp.name(id, [{ filename: path.posix.resolve('/home/user', p), longname: '', attrs }]))
      sftp.on('STAT', (id, p) => p === '/home/user/docs' ? sftp.attrs(id, attrs) : sftp.status(id, STATUS_CODE.NO_SUCH_FILE))
      sftp.on('OPENDIR', (id, p) => { listed = false; if (p === '/home/user') sftp.handle(id, Buffer.from('d')); else sftp.status(id, STATUS_CODE.PERMISSION_DENIED) })
      sftp.on('READDIR', id => { if (listed) sftp.status(id, STATUS_CODE.EOF); else { listed = true; sftp.name(id, [{ filename: 'docs', longname: 'drwxr-xr-x 1 u g 0 Jan 1 00:00 docs', attrs }]) } })
      sftp.on('CLOSE', id => sftp.status(id, STATUS_CODE.OK))
    }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const remote = new RemoteManager(async () => true)
  try {
    process.env[variable] = local
    const { root } = await remote.connect({ profile: { id: 'home', name: '', protocol: 'sftp', host: '127.0.0.1', port, username: 'user', remoteDir: '~/docs', privateKeyPath: '~/id', rememberPassword: false }, password: '', passphrase: '', saveProfile: false })
    const base = `sftp://user@127.0.0.1:${port}/home/user`
    assert.equal(root, `${base}/docs`)
    const files = new FileService({} as typeof Local, remote)
    assert.deepEqual(await files.resolve('~', root), { ok: true, value: base })
    assert.deepEqual(await files.resolve('~/docs', root), { ok: true, value: root })
  } finally {
    if (original === undefined) delete process.env[variable]
    else process.env[variable] = original
    await remote.closeAll()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await fs.rm(local, { recursive: true, force: true })
  }
})
