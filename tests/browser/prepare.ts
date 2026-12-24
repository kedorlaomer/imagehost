import { execFile } from 'node:child_process'
import { copyFile, mkdir, open, rm, truncate } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'vite'

export const CACHE = join(import.meta.dirname, '../../node_modules/.cache/browser-tests')
export const APP = join(CACHE, 'app')
export const file = (name: string) => join(CACHE, name)
export const MB = 1024 * 1024

/** Builds the app, and makes the files the tests upload and a certificate for localhost. */
export default async function prepare(): Promise<void> {
  const exec = promisify(execFile)
  await rm(CACHE, { recursive: true, force: true })
  await mkdir(CACHE, { recursive: true })
  await build({ logLevel: 'warn', build: { outDir: APP, emptyOutDir: true } })

  const subject = ['-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost']
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', ...subject, '-keyout', file('key.pem'), '-out', file('cert.pem')])

  const ffmpeg = (...args: string[]) => exec('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', ...args])
  await ffmpeg('testsrc=size=640x360', '-frames:v', '1', file('photo.jpg'))
  await ffmpeg('testsrc2=size=300x400', '-frames:v', '1', file('portrait.png'))
  await ffmpeg('testsrc=size=320x240:rate=25:duration=4', '-c:v', 'libvpx', file('film.webm'))
  // Ten chunks: a film followed by zeros, which players ignore.
  await copyFile(file('film.webm'), file('large.webm'))
  await truncate(file('large.webm'), 38 * MB)
  for (const [name, size] of [['huge.webm', 1024 * MB + 1], ['huge.png', 16 * MB + 1], ['empty.png', 0]] as const) {
    const handle = await open(file(name), 'w')
    await handle.truncate(size)
    await handle.close()
  }
}
