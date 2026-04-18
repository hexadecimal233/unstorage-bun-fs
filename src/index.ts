
import { resolve, relative, join, isAbsolute, matchesGlob } from 'node:path'
import { watch, type FSWatcher } from 'node:fs'
import { createError, createRequiredError, defineDriver } from 'unstorage/drivers/utils/index'
import { readdir } from 'node:fs/promises'
const PATH_TRAVERSE_RE = /\.\.:|\.\.$/
const DRIVER_NAME = 'bun-fs'

function unwrapKey(str: string) {
  // if key starts with `:?:` then will use stream mode for read/write raws
  if (str.startsWith(':?:')) {
    return {
      stream: true,
      key: str.replace(/:?:/, '')
    }
  }
  return {
    stream: false,
    key: str
  }
}

export const bunFsDriver = defineDriver((userOptions) => {
  if (!userOptions.base) {
    throw createRequiredError(DRIVER_NAME, 'base')
  }

  const base = resolve(userOptions.base)

  const ignorePatterns = userOptions.ignore || ['**/node_modules/**', '**/.git/**']
  const ignore = (path: string) => {
    const relativePath = relative(base, path)
    return ignorePatterns.some((pattern: string) => {
      if (isAbsolute(pattern)) {
        return path.startsWith(pattern)
      }
      return matchesGlob(relativePath, pattern)
    })
  }

  const r = (key: string) => {
    if (PATH_TRAVERSE_RE.test(key)) {
      throw createError(
        DRIVER_NAME,
        `Invalid key: ${JSON.stringify(key)}. It should not contain .. segments`
      )
    }
    const resolved = join(base, key.replace(/:/g, '/'))
    return resolved
  }

  let _watcher: FSWatcher | undefined
  const _unwatch = async () => {
    if (_watcher) {
      _watcher.close()
      _watcher = undefined
    }
  }

  return {
    name: DRIVER_NAME,
    options: userOptions,
    flags: {
      maxDepth: true
    },
    async hasItem(key) {
      try {
        return await Bun.file(r(key)).exists()
      } catch {
        return false
      }
    },
    async getItem(key) {
      const file = Bun.file(r(key))
      return await file.text()
    },
    async getItemRaw(key: string) {
      const { stream, key: resolvedKey } = unwrapKey(key)
      const file = Bun.file(r(resolvedKey))
      if (stream) {
        return file.stream()
      }
      return file.arrayBuffer()
    },
    async getMeta(key) {
      const stat = await Bun.file(r(key)).stat()

      return {
        size: stat?.size,
        atime: stat?.atime,
        mtime: stat?.mtime,
        birthtime: stat?.birthtime,
        ctime: stat?.ctime
      }
    },
    async setItem(key, value) {
      if (userOptions.readOnly) {
        return
      }
      await Bun.write(r(key), value)
    },
    async setItemRaw(key: string, value: any) {
      const { stream, key: resolvedKey } = unwrapKey(key)
      if (userOptions.readOnly) {
        return
      }

      if (!stream) {
        await Bun.write(r(resolvedKey), value)
        return
      }

      const writer = Bun.file(r(resolvedKey)).writer()
      const reader = value.getReader()

      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          writer.write(value)
        }
      } finally {
        writer.end()
      }
    },
    async removeItem(key) {
      if (userOptions.readOnly) {
        return
      }
      await Bun.file(r(key)).unlink?.()
    },
    async getKeys(_base, topts) {
      const entries: string[] = []

      async function walk(dir: string, depth = 0) {
        if (topts?.maxDepth && depth > topts.maxDepth) {
          return
        }

        for (const entry of await readdir(dir, { withFileTypes: true })) {
          const fullPath = join(dir, entry.name)
          const relativePath = relative(base, fullPath)

          if (!ignore(fullPath)) {
            if (entry.isDirectory()) {
              await walk(fullPath, depth + 1)
            } else {
              entries.push(relativePath)
            }
          }
        }
      }

      await walk(r('.'))
      return entries
    },
    async clear() {
      if (userOptions.readOnly || userOptions.noClear) {
        return
      }

      async function rmRecursive(dir: string) {
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          const fullPath = join(dir, entry.name)
          if (entry.isDirectory()) {
            await rmRecursive(fullPath)
            await Bun.file(fullPath).unlink?.()
          } else {
            await Bun.file(fullPath).unlink?.()
          }
        }
      }

      await rmRecursive(r('.'))
    },
    async dispose() {
      if (_watcher) {
        _watcher.close()
      }
    },
    async watch(callback) {
      if (_watcher) {
        return _unwatch
      }

      await new Promise<void>((resolve) => {
        _watcher = watch(base, { recursive: true }, (event, path) => {
          if (!path || ignore(join(base, String(path)))) {
            return
          }

          const relativePath = relative(base, String(path))
          if (event === 'change') {
            callback('update', relativePath)
          } else if (event === 'rename') {
            callback('remove', relativePath)
          }
        })

        resolve()
      })

      return _unwatch
    }
  }
})

