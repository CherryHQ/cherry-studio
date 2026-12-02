# Repairing Cherry Studio when it will not start

Cherry Studio Doctor repairs an installation that cannot start. It needs an internet connection, about 100 MB of free space, and a model provider configured in the app.

## Run it

macOS or Linux:

```sh
curl -fsSL https://cdn.cherry-ai.com/doctor/doctor.sh | sh
```

Windows (PowerShell):

```powershell
irm https://cdn.cherry-ai.com/doctor/doctor.ps1 | iex
```

On Windows you can also download `doctor.cmd` and double-click it; it fetches and runs the PowerShell entrypoint.

## What happens

1. The tool finds your Cherry Studio data and checks the database, logs, and restore state. It does not change anything in this step.
2. It lists the providers and models stored in the app and recommends one for the repair. You can accept it or choose another. Using a model may incur charges from that provider.
3. It tests the model with a tiny request. If the model fails, it tries the next candidate; if none works, it stops without touching your data.
4. It creates a backup of your data, verifies the archive, and shows you exactly what the repair may change.
5. It asks you to type a confirmation. The repair agent then runs with maximum permission and can execute commands on your computer. **You carry the risk.**
6. When the agent finishes, the tool starts Cherry Studio and checks that it stays open. If the app still fails, the tool restores the backup and starts the app again.
7. After a successful repair you can delete the temporary files. The backup is kept unless you explicitly delete it.

## If something goes wrong

- The backup archive stays on disk in the reported session directory. Keep the report if you need support.
- If the tool says it restored the backup to a quarantine directory, your live data had changed since the check. Compare the two and choose the one you want.
- Re-running the tool with the same `--work-dir` offers to roll back a repair that did not finish.

## Limits

- Only OpenAI-compatible providers with an API key are validated. OAuth, IAM, Anthropic-only, Gemini-only, and Cherry-managed providers are not supported in this version.
- Repairs are limited by the model's judgment and by the backup scope. Files created outside your Cherry Studio data directory are not restored.
- Linux support targets glibc distributions.
