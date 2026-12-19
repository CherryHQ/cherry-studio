import { safeRemoveDirectory } from './skillInstallArchive'

/** Share one preparation per source. Only an installer may take ownership of its temporary directory. */
export class SkillPackagePreview<Source, Prepared extends { tempDir: string }> {
  private entry?: { key: string; ready: Promise<Prepared>; expires: number }

  constructor(
    private readonly identify: (source: Source) => string,
    private readonly prepare: (source: Source) => Promise<Prepared>
  ) {}

  async clear() {
    const entry = this.entry
    this.entry = undefined
    if (entry)
      await entry.ready.then(
        ({ tempDir }) => safeRemoveDirectory(tempDir),
        () => undefined
      )
  }

  expire() {
    if (this.entry && this.entry.expires <= Date.now()) void this.clear()
  }

  async inspect(source: Source) {
    this.expire()
    const key = this.identify(source)
    if (this.entry?.key !== key) {
      void this.clear()
      this.entry = { key, ready: this.prepare(source), expires: Date.now() + 60000 }
    }
    const entry = this.entry
    try {
      return await entry.ready
    } catch (error) {
      if (this.entry === entry) this.entry = undefined
      throw error
    }
  }

  take(source: Source) {
    this.expire()
    if (this.entry?.key !== this.identify(source)) return this.prepare(source)
    const ready = this.entry.ready
    this.entry = undefined
    return ready
  }
}
