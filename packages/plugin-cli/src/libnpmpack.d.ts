declare module 'libnpmpack' {
  export default function pack(
    directory: string,
    options: { ignoreScripts: true; dryRun: true; offline: true }
  ): Promise<Buffer & { integrity: string }>
}
