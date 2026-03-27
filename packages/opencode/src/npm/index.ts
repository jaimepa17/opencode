import semver from "semver"
import z from "zod"
import { NamedError } from "@opencode-ai/util/error"
import { Global } from "../global"
import { Lock } from "../util/lock"
import { Log } from "../util/log"
import path from "path"
import { mkdir, readdir, rm } from "fs/promises"
import { Filesystem } from "@/util/filesystem"
import { Process } from "@/util/process"

export namespace Npm {
  const log = Log.create({ service: "npm" })

  export const InstallFailedError = NamedError.create(
    "NpmInstallFailedError",
    z.object({
      pkg: z.string(),
    }),
  )

  function directory(pkg: string) {
    return path.join(Global.Path.cache, "packages", pkg)
  }

  function name(spec: string) {
    if (!spec.startsWith("@")) return spec.split("@")[0]
    const at = spec.lastIndexOf("@")
    if (at <= 0) return spec
    const slash = spec.indexOf("/")
    if (slash === -1 || at < slash) return spec
    return spec.slice(0, at)
  }

  export async function outdated(pkg: string, cachedVersion: string): Promise<boolean> {
    const response = await fetch(`https://registry.npmjs.org/${pkg}`)
    if (!response.ok) {
      log.warn("Failed to resolve latest version, using cached", { pkg, cachedVersion })
      return false
    }

    const data = (await response.json()) as { "dist-tags"?: { latest?: string } }
    const latestVersion = data?.["dist-tags"]?.latest
    if (!latestVersion) {
      log.warn("No latest version found, using cached", { pkg, cachedVersion })
      return false
    }

    const range = /[\s^~*xX<>|=]/.test(cachedVersion)
    if (range) return !semver.satisfies(latestVersion, cachedVersion)

    return semver.lt(cachedVersion, latestVersion)
  }

  export async function add(pkg: string) {
    using _ = await Lock.write(`npm-install:${pkg}`)
    log.info("installing package", {
      pkg,
    })
    const dir = directory(pkg)
    await mkdir(dir, { recursive: true })

    const spec = name(pkg)
    const mod = path.join(dir, "node_modules", spec)
    if (await Filesystem.exists(mod)) return mod

    const result = await Process.run(["npm", "install", "--save-prod", "--no-audit", "--no-fund", pkg], {
      cwd: dir,
      nothrow: true,
    })
    if (result.code !== 0) {
      throw new InstallFailedError(
        { pkg },
        {
          cause: result.stderr.toString() || result.stdout.toString(),
        },
      )
    }

    if (!(await Filesystem.exists(mod))) throw new InstallFailedError({ pkg })
    return mod
  }

  export async function install(dir: string) {
    using _ = await Lock.write(`npm-install:${dir}`)
    log.info("checking dependencies", { dir })

    const result = await Process.run(["npm", "install", "--no-audit", "--no-fund"], {
      cwd: dir,
      nothrow: true,
    })
    if (result.code === 0) {
      log.info("dependencies in sync")
      return
    }

    log.warn("npm install failed", {
      dir,
      code: result.code,
      stderr: result.stderr.toString(),
    })
  }

  export async function which(pkg: string) {
    const dir = directory(pkg)
    const binDir = path.join(dir, "node_modules", ".bin")

    const pick = async () => {
      const files = await readdir(binDir).catch(() => [])
      if (files.length === 0) return undefined
      if (files.length === 1) return files[0]
      // Multiple binaries — resolve from package.json bin field like npx does
      const pkgJson = await Filesystem.readJson<{ bin?: string | Record<string, string> }>(
        path.join(dir, "node_modules", pkg, "package.json"),
      ).catch(() => undefined)
      if (pkgJson?.bin) {
        const unscoped = pkg.startsWith("@") ? pkg.split("/")[1] : pkg
        const bin = pkgJson.bin
        if (typeof bin === "string") return unscoped
        const keys = Object.keys(bin)
        if (keys.length === 1) return keys[0]
        return bin[unscoped] ? unscoped : keys[0]
      }
      return files[0]
    }

    const bin = await pick()
    if (bin) return path.join(binDir, bin)

    await rm(path.join(dir, "package-lock.json"), { force: true })
    await add(pkg)
    const resolved = await pick()
    if (!resolved) return
    return path.join(binDir, resolved)
  }
}
