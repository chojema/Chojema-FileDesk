// Run: npm run test:mouse -- <packaged app executable> [renderer index.html]
// FILEDESK_TEST_APP and FILEDESK_TEST_RENDERER are also accepted for CI.
// The win32 case uses the same production preload/renderer with its platform flag
// changed in a temporary preload; it does not claim to replace native Windows QA.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'

const binary = process.argv[2] || process.env.FILEDESK_TEST_APP
const rendererFile = process.argv[3] || process.env.FILEDESK_TEST_RENDERER
if (!binary) throw new Error('Set FILEDESK_TEST_APP to the packaged app executable')
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'filedesk-mouse-'))
const left = path.join(work, 'left'), right = path.join(work, 'right'), user = path.join(work, 'user')
for (const dir of [left, right, user]) fs.mkdirSync(dir)
fs.mkdirSync(path.join(left, '01 Folder'))
fs.writeFileSync(path.join(left, '01 Folder', 'inside.txt'), 'inside')
const longName = `z${'a'.repeat(179)}.txt`
fs.writeFileSync(path.join(left, '01 Folder', longName), 'long path')
fs.writeFileSync(path.join(left, '02 File.txt'), 'test')
fs.writeFileSync(path.join(left, '03 Other.txt'), 'other')
for (let i = 0; i < 180; i++) fs.writeFileSync(path.join(left, `item-${String(i).padStart(3, '0')}.txt`), String(i))
for (const file of ['Right-1.txt', 'Right-2.txt']) fs.writeFileSync(path.join(right, file), file)
const dropDir = path.join(right, 'Drop target')
fs.mkdirSync(dropDir)
const settings = { lang: 'en', theme: 'light', showHidden: false, showDotFiles: false, confirmDelete: true, checkUpdatesOnStart: false, recentDirs: [], favorites: [], panes: { left: { path: left, sortKey: 'name', sortAsc: true }, right: { path: right, sortKey: 'name', sortAsc: true } } }
fs.writeFileSync(path.join(user, 'settings.json'), JSON.stringify(settings))
const log = fs.openSync(path.join(work, 'app.log'), 'w')
const child = spawn(binary, [`--user-data-dir=${user}`, '--remote-debugging-port=19581', '--inspect=19582'], { stdio: ['ignore', log, log] })
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const sockets = [], results = []
async function until(fn, label) {
  for (let i = 0; i < 300; i++) { if (await fn()) return; if (child.exitCode !== null) throw new Error('App exited'); await pause(100) }
  throw new Error(`Timed out: ${label}`)
}
async function targets(port) { return (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) }
async function client(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl), pending = new Map()
  sockets.push(socket)
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
  let serial = 0
  socket.onmessage = e => {
    const m = JSON.parse(e.data), request = pending.get(m.id)
    if (request) { clearTimeout(request.timer); pending.delete(m.id); m.error ? request.reject(new Error(JSON.stringify(m.error))) : request.resolve(m.result) }
  }
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial, timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)) }, 10000)
    pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }))
  })
  const evaluate = async expression => {
    const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails))
    return r.result.value
  }
  return { call, evaluate }
}
let main
async function testPlatform(platform, target, native = false) {
  const c = await client(target), ev = c.evaluate, call = c.call
  const checks = [], host = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : process.platform
  const name = native ? `${host} native` : `Windows renderer on ${host}`
  const pass = label => { checks.push(label); console.log(`PASS ${name}: ${label}`) }
  try {
    await until(() => ev('!!window.filedesk && !!document.querySelector(\'.pane[data-side="left"] .row[title="02 File.txt"]\')'), 'fixture rows')
    assert.equal(await ev('window.filedesk.platform'), platform)
    await call('Page.enable')
    await ev(`window.__pointerTrace=[];for(const type of ['mousedown','mouseup','click','dblclick'])document.addEventListener(type,e=>{window.__pointerTrace.push({type,detail:e.detail,trusted:e.isTrusted});if(type==='mousedown')window.__pressed=e.target},true)`)
    const point = async (side, title, part = '.name span') => ev(`(() => {
      const row=[...document.querySelectorAll('.pane[data-side="${side}"] .row')].find(x=>${title === '..' ? "x.querySelector('.name span')?.textContent==='..'" : `x.title===${JSON.stringify(title)}`});
      if(!row)throw new Error('Missing row');const r=(row.querySelector(${JSON.stringify(part)})||row).getBoundingClientRect();return {x:r.x+Math.min(10,r.width/2),y:r.y+r.height/2}
    })()`)
    const click = async (position, count = 1, modifiers = 0, button = 'left') => {
      if (process.platform === 'darwin' && platform === 'win32' && modifiers === 2 && button === 'left') {
        // macOS turns a native Ctrl-click into a context click before the Windows renderer receives it.
        await ev(`{
          const { x, y } = ${JSON.stringify(position)}
          const element = document.elementFromPoint(x, y)
          for (const type of ['mousedown', 'mouseup', 'click']) {
            element.dispatchEvent(new MouseEvent(type, { bubbles: true, detail: ${count}, ctrlKey: true, clientX: x, clientY: y }))
          }
        }`)
        return
      }
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...position })
      await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...position, button, clickCount: count, modifiers })
      await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...position, button, clickCount: count, modifiers })
      await pause(40)
    }
    const doubleClick = async (side, title, part) => { const p = await point(side, title, part); await click(p); await click(p, 2); await pause(100) }
    const state = side => ev(`({cursor:document.querySelector('.pane[data-side="${side}"] .row.cursor')?.title,focus:document.activeElement===document.querySelector('.pane[data-side="${side}"] .list'),active:document.querySelector('.pane[data-side="${side}"]').classList.contains('active')})`)
    const current = side => ev(`document.querySelector('.pane[data-side="${side}"] .path-input').value`)
    const selectedPath = () => ev(`document.querySelector('#selection-path')?.textContent`)
    const status = side => ev(`document.querySelector('.pane[data-side="${side}"] .pane-status > :first-child').textContent`)
    await pause(150)
    await click(await point('left', '02 File.txt'))
    assert.equal(await ev('window.__pressed.isConnected'), true, 'mousedown must keep the pointed-to DOM node alive')
    assert.deepEqual(await state('left'), { cursor: '02 File.txt', focus: true, active: true })
    assert.ok((await ev('window.__pointerTrace')).some(e => e.type === 'click' && e.trusted))
    pass('real down/up keeps the row, highlights it and focuses the pane')
    const filePath = path.join(left, '02 File.txt')
    assert.equal(await selectedPath(), filePath)
    assert.equal(await status('left'), '183 items')
    await click(await point('left', '01 Folder', '.name .icon'))
    const folderPath = path.join(left, '01 Folder')
    assert.equal(await selectedPath(), folderPath)
    await click(await point('left', '..'))
    assert.equal(await selectedPath(), '')
    pass('the window-wide status bar shows only a single file or folder path')
    await click(await point('left', '02 File.txt'))
    const mod = platform === 'darwin' ? 4 : 2
    await click(await point('left', '03 Other.txt'), 1, mod)
    assert.deepEqual(await ev(`[...document.querySelectorAll('.pane[data-side="left"] .row.selected')].map(x=>x.title).sort()`), ['02 File.txt', '03 Other.txt'])
    await click(await point('left', '02 File.txt'), 1, mod)
    assert.equal(await selectedPath(), path.join(left, '03 Other.txt'))
    await click(await point('left', '02 File.txt'))
    await click(await point('left', 'item-001.txt'), 1, 8)
    assert.equal(await ev(`document.querySelectorAll('.pane[data-side="left"] .row.selected').length`), 4)
    assert.match(await status('left'), /^4 selected/)
    assert.equal(await selectedPath(), '')
    pass('Ctrl/Cmd toggles and Shift range selection')
    await click(await point('right', 'Right-1.txt'))
    const rightPath = path.join(right, 'Right-1.txt')
    assert.equal(await selectedPath(), rightPath)
    const tab = async () => {
      await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
      await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
    }
    await tab()
    assert.equal(await selectedPath(), '')
    await tab()
    assert.equal(await selectedPath(), rightPath)
    await click(await point('right', 'Right-2.txt'), 1, mod)
    const selectedColor = side => ev(`getComputedStyle(document.querySelector('.pane[data-side="${side}"] .row.selected:not(.cursor)')).backgroundColor`)
    const paneStatusPoint = side => ev(`(() => {
      const r = document.querySelector('.pane[data-side="${side}"] .pane-status').getBoundingClientRect()
      return { x: r.x + 4, y: r.y + r.height / 2 }
    })()`)
    for (const theme of ['light', 'dark']) {
      await ev(`document.documentElement.dataset.theme = '${theme}'`)
      await click(await paneStatusPoint('right'))
      const activeColor = await selectedColor('right')
      const inactiveColor = await selectedColor('left')
      assert.notEqual(activeColor, inactiveColor)
      await click(await paneStatusPoint('left'))
      assert.equal(await selectedColor('left'), activeColor)
      assert.equal(await selectedColor('right'), inactiveColor)
    }
    await ev(`document.documentElement.dataset.theme = 'light'`)
    await click(await point('right', 'Right-1.txt'))
    pass('retained selections use distinct active and inactive colors in both themes')
    await doubleClick('left', '01 Folder', '.name .icon')
    assert.equal(await current('left'), path.join(left, '01 Folder'))
    await click(await point('left', longName))
    assert.equal(await selectedPath(), path.join(left, '01 Folder', longName))
    assert.equal(await ev('window.__pressed.isConnected'), true, 'wrapping a path must keep the pointer target alive')
    assert.equal(await ev(`(() => {
      const label = document.querySelector('#selection-path')
      const previous = label.clientHeight
      label.style.maxWidth = '260px'
      const wraps = label.clientHeight > previous && label.scrollWidth === label.clientWidth && label.scrollHeight === label.clientHeight
      label.style.maxWidth = ''
      return wraps
    })()`), true, 'the full path wraps inside the bar without clipping')
    await doubleClick('left', '..')
    assert.equal(await current('left'), left)
    pass('double-click opens folders and the parent row, including icon clicks')
    await main(`globalThis.__mouseOpens=[]`)
    await doubleClick('left', '02 File.txt')
    await until(async () => (await main('globalThis.__mouseOpens.length')) > 0, 'file open IPC')
    assert.deepEqual(await main('globalThis.__mouseOpens'), [path.join(left, '02 File.txt')])
    pass('file double-click reaches the real shell-open IPC exactly once')
    await click(await point('right', 'Right-1.txt'))
    assert.deepEqual(await state('right'), { cursor: 'Right-1.txt', focus: true, active: true })
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 })
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 })
    assert.equal((await state('right')).cursor, 'Right-2.txt')
    assert.equal(await selectedPath(), path.join(right, 'Right-2.txt'))
    pass('switching pane by mouse preserves keyboard focus and path follows the arrow key')
    const empty = await ev(`(() => {const r=document.querySelector('.pane[data-side="right"] .list').getBoundingClientRect();return {x:r.x+100,y:r.bottom-30}})()`)
    await click(empty)
    assert.equal((await state('right')).cursor, 'Right-2.txt')
    // Right-click selects the row and opens the context menu (recorded instead of shown).
    await main(`globalThis.__mouseMenus=[];__mouseRequire('electron').Menu.prototype.popup=function(o){__mouseMenus.push(this.items.length);o?.callback?.()};true`)
    await click(await point('right', 'Right-1.txt'), 1, 0, 'right')
    await pause(1500)
    assert.equal((await state('right')).cursor, 'Right-1.txt')
    assert.ok((await main('__mouseMenus.length')) > 0, 'context menu shown')
    await click(await point('right', 'Right-2.txt'))
    pass('blank space does not select a row; right-click selects the row and opens its menu')

    const dropPoint = await point('right', 'Drop target')
    const fileInput = '#drop-test-file'
    await ev(`document.body.append(Object.assign(document.createElement('input'), {id:'drop-test-file',type:'file',hidden:true}))`)
    const input = await call('Runtime.evaluate', { expression: `document.querySelector('${fileInput}')` })
    const makeDrop = async (action, buttons, shiftKey = false) => {
      const name = `${platform}-drop-${action}.txt`
      const source = path.join(work, name)
      fs.writeFileSync(source, action)
      await call('DOM.setFileInputFiles', { objectId: input.result.objectId, files: [source] })
      await ev(`{
        const {x,y} = ${JSON.stringify(dropPoint)}
        const target = document.elementFromPoint(x,y)
        const dataTransfer = new DataTransfer()
        dataTransfer.items.add(document.querySelector('${fileInput}').files[0])
        for (const type of ['dragenter', 'dragover', 'drop']) {
          target.dispatchEvent(new DragEvent(type, {
            bubbles:true, cancelable:true, clientX:x, clientY:y, dataTransfer, shiftKey:${shiftKey},
            buttons:type === 'drop' ? 0 : ${buttons}
          }))
        }
      }`)
      return { source, dest: path.join(dropDir, name) }
    }
    const menuRows = () => ev(`[...document.querySelectorAll('[aria-label="Drop file actions"] [role="menuitem"]')].map(row=>row.textContent)`)
    const transferring = () => ev('!!document.querySelector(".overlay")')
    const key = async (key, code) => {
      await call('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode: code })
      await call('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: code })
    }
    const canceled = await makeDrop('cancel', 2)
    assert.deepEqual(await menuRows(), ['Copy Here', 'Move Here', 'Cancel'])
    assert.ok(!fs.existsSync(canceled.dest), 'dropping alone must not transfer')
    await key('Escape', 27)
    assert.deepEqual(await menuRows(), [])
    assert.ok(fs.existsSync(canceled.source) && !fs.existsSync(canceled.dest))
    const shifted = await makeDrop('shift', 1, true)
    if (platform === 'darwin') {
      assert.deepEqual(await menuRows(), ['Copy Here', 'Move Here', 'Cancel'])
      await key('Escape', 27)
      assert.ok(fs.existsSync(shifted.source) && !fs.existsSync(shifted.dest))
    } else {
      await until(async () => fs.existsSync(shifted.dest) && !await transferring(), 'Windows Shift drop moves directly')
      assert.deepEqual(await menuRows(), [])
      assert.ok(!fs.existsSync(shifted.source))
    }
    const copied = await makeDrop('copy', 2)
    await key('Enter', 13)
    await until(async () => fs.existsSync(copied.dest) && !await transferring(), 'right drop copy')
    assert.ok(fs.existsSync(copied.source))
    const moved = await makeDrop('move', 2)
    await key('ArrowDown', 40)
    await key('Enter', 13)
    await until(async () => fs.existsSync(moved.dest) && !await transferring(), 'right drop move')
    assert.ok(!fs.existsSync(moved.source))
    const normal = await makeDrop('normal', 1)
    await until(async () => fs.existsSync(normal.dest) && !await transferring(), 'normal drop copy')
    assert.deepEqual(await menuRows(), [])
    assert.ok(fs.existsSync(normal.source))
    pass('external right drop waits for copy, move or cancel; left drop copies directly')

    const list = await ev(`(() => {const r=document.querySelector('.pane[data-side="left"] .list').getBoundingClientRect();return {x:r.x+100,y:r.y+100}})()`)
    await call('Input.dispatchMouseEvent', { type: 'mouseWheel', ...list, deltaX: 0, deltaY: 2300 })
    await until(() => ev(`document.querySelector('.pane[data-side="left"] .list').scrollTop > 500`), 'virtual list scroll')
    await pause(100)
    const visible = await ev(`(() => {const list=document.querySelector('.pane[data-side="left"] .list');const b=list.getBoundingClientRect();return [...list.querySelectorAll('.row')].find(x=>{const r=x.getBoundingClientRect();return x.title&&r.top>b.top+30&&r.bottom<b.bottom-10}).title})()`)
    await click(await point('left', visible, '.meta.num'))
    assert.equal((await state('left')).cursor, visible)
    assert.equal(await ev('window.__pressed.isConnected'), true)
    pass('scrolled virtual rows and non-name columns select the correct item')
    await main(`globalThis.__mouseWindow.webContents.setZoomFactor(1.25)`)
    await pause(150)
    const zoomed = await ev(`(() => {const list=document.querySelector('.pane[data-side="left"] .list');const b=list.getBoundingClientRect();return [...list.querySelectorAll('.row')].find(x=>{const r=x.getBoundingClientRect();return x.title&&r.top>b.top+30&&r.bottom<b.bottom-10}).title})()`)
    await click(await point('left', zoomed))
    assert.equal((await state('left')).cursor, zoomed)
    pass('mouse hit testing at 125% zoom')
    await ev(`{const input=document.querySelector('.pane[data-side="left"] .path-input');input.focus();input.select()}`)
    await call('Input.insertText', { text: path.join(left, '01 Folder') })
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
    await until(() => ev(`!![...document.querySelectorAll('.pane[data-side="left"] .row')].find(x=>x.title==='inside.txt')`), 'directory after scrolled selection')
    assert.equal(await current('left'), path.join(left, '01 Folder'))
    await click(await point('left', 'inside.txt'), 1, 8)
    assert.equal(await ev(`document.querySelectorAll('.pane[data-side="left"] .row.selected').length`), 1)
    pass('Shift selection resets its anchor after changing folders')
    const screenshot = await call('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(path.join(work, `${platform}.png`), Buffer.from(screenshot.data, 'base64'))
    const many = fs.mkdtempSync(path.join(work, 'folders-'))
    for (let i = 0; i < 100; i++) fs.mkdirSync(path.join(many, String(i)))
    await ev(`{const input=document.querySelector('.pane[data-side="left"] .path-input');input.focus();input.select()}`)
    await call('Input.insertText', { text: many })
    await key('Enter', 13)
    await until(() => ev(`!!document.querySelector('.pane[data-side="left"] .row[title="0"]')`), 'folder list')
    await key('F7', 118)
    await until(() => ev('document.activeElement.matches(".field input")'), 'new folder dialog')
    await call('Input.insertText', { text: 'zzz' })
    await ev(`document.querySelector('form.modal .btn.primary').click()`)
    await until(async () => (await state('left')).cursor === 'zzz', 'new folder cursor')
    assert.ok(await ev(`(() => {
      const list = document.querySelector('.pane[data-side="left"] .list')
      const row = list.querySelector('.row.cursor').getBoundingClientRect()
      const bounds = list.getBoundingClientRect()
      return row.top >= bounds.top && row.bottom <= bounds.bottom + 1
    })()`), 'last folder must be fully visible')
    pass('new folder at the end of a long list stays in view')
    results.push({ platform, environment: name, checks, passed: true })
  } catch (e) {
    results.push({ platform, environment: name, checks, passed: false, error: e.message, trace: await ev('window.__pointerTrace').catch(() => null) })
    console.error(`FAIL ${name}: ${e.message}`)
  }
}
try {
  let target
  await until(async () => { try { target = (await targets(19582))[0]; return !!target } catch { return false } }, 'main inspector')
  main = (await client(target)).evaluate
  assert.equal(await main('process.pid'), child.pid, 'Inspector must belong to this test process')
  await main(`globalThis.__mouseRequire=process.getBuiltinModule('module').createRequire(process.resourcesPath+'/app.asar/package.json');globalThis.__mouseWindow=__mouseRequire('electron').BrowserWindow.getAllWindows()[0];globalThis.__mouseOpens=[];__mouseRequire('electron').shell.openPath=async p=>{__mouseOpens.push(p);return ''};true`)
  await until(() => main(`__mouseRequire('electron').BrowserWindow.getAllWindows().length>0`), 'main window')
  await main(`globalThis.__mouseWindow=__mouseRequire('electron').BrowserWindow.getAllWindows()[0];true`)
  let renderer
  await until(async () => { try { renderer = (await targets(19581)).find(t => t.type === 'page'); return !!renderer } catch { return false } }, 'renderer')
  const initial = await client(renderer)
  await until(async () => { try { return await initial.evaluate('document.querySelectorAll(".row").length>4') } catch { return false } }, 'initial application load')
  if (rendererFile) await main(`__mouseWindow.loadFile(${JSON.stringify(path.resolve(rendererFile))})`)
  await testPlatform(process.platform, renderer, true)
  if (process.platform !== 'win32') {
  const original = await main(`__mouseRequire('node:fs').readFileSync(process.resourcesPath+'/app.asar/out/preload/index.js','utf8')`)
  assert.ok(original.includes('platform: process.platform'))
  const preload = path.join(work, 'win32-preload.js')
  fs.writeFileSync(preload, original.replace('platform: process.platform', 'platform: "win32"'))
  const c = await client(renderer)
  // Let the production window finish its debounced settings save before
  // seeding an independent Windows-branch test window.
  await pause(550)
  await c.evaluate(`window.filedesk.saveSettings(${JSON.stringify(settings)})`)
  const ids = (await targets(19581)).map(t => t.id)
  await main(`globalThis.__mouseWindow=new (__mouseRequire('electron').BrowserWindow)({width:1280,height:800,webPreferences:{preload:${JSON.stringify(preload)},contextIsolation:true,nodeIntegration:false,sandbox:true}});__mouseWindow.loadFile(${rendererFile ? JSON.stringify(path.resolve(rendererFile)) : "process.resourcesPath+'/app.asar/out/renderer/index.html'"})`)
  let windows
  await until(async () => { windows = (await targets(19581)).find(t => t.type === 'page' && !ids.includes(t.id)); return !!windows }, 'Windows renderer')
  await testPlatform('win32', windows)
  }
  fs.writeFileSync(path.join(work, 'results.json'), JSON.stringify({ work, results }, null, 2))
  console.log('MOUSE_QA_RESULT', path.join(work, 'results.json'))
  if (results.some(r => !r.passed)) process.exitCode = 1
} finally {
  sockets.forEach(s => s.close()); child.kill('SIGTERM'); await pause(500); fs.closeSync(log)
}
