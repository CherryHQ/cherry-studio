# Shell startup and integration

The terminal pane starts the user's configured `$SHELL` on POSIX. When no shell is configured, it uses zsh on macOS and Bash on other POSIX systems. The PowerShell action remains available; Windows defaults to PowerShell when no `$SHELL` is configured. Agent Bash and PowerShell calls retain their explicit shell choice.

Zsh starts as an interactive login shell. The startup wrappers load the user's `.zshenv`, `.zprofile`, `.zshrc` and `.zlogin` in order, including an existing custom `ZDOTDIR`, then restore that directory before the interactive session. Zsh's `add-zsh-hook` appends prompt and command observation hooks. User themes, syntax-highlighting plugins, completion and ZLE bindings remain owned by the user's configuration. No line editor or highlighting plugin is bundled or installed.

Zsh reports editor readiness from a ZLE line-init hook only when the buffer, queued keys and pending terminal input are empty. The Host matches this marker to its prompt revision before accepting a whole command. A prompt alone cannot prove that typeahead was consumed.

When zsh prompt expansion is enabled, nonprinting OSC 133 markers surround the existing primary and continuation prompts. The primary prompt explicitly enables Ghostty's prompt redraw on resize; command start ends the input region. Powerlevel10k uses its native terminal-integration option, so its asynchronous prompt rebuilding retains those markers. Ghostty clears the active prompt and draft before zsh redraws them at the new width, preserving completed output. These public display markers do not authorize commands or replace the nonce-verified command facts. Existing shells load this integration when a new terminal starts.

Agent terminals skip Bash startup files and PowerShell profiles. Agent commands require a verified prompt. Agent stdin requires separate approval and matching control revision, command ID and program revision. These identify a command block. Successive readers inside it can receive input, so the Host cannot identify an individual recipient.

For Agent-submitted blocks, managed Bash, Zsh and PowerShell consume pending input before returning to the editor. The shell emits a fresh drain challenge and the Host ends input admission for that block before writing the delimiter. The shell discards through that delimiter and exits if the handshake fails. Without this integration, Agent raw input is unavailable. Users can take control and type directly.

Bash allows automatic submission only when Readline binds all 95 printable ASCII keys to `self-insert`, binds Enter and Ctrl-J to `accept-line` and reports no keyboard macros. A printable key sequence or macro can invoke `operate-and-get-next` and prefill history. If either query fails, the shell remains interactive and automatic submission stays disabled.

In user terminals, Bash loads the user's `.bashrc`, preserves prompt hooks and chains any `DEBUG` trap defined there. PowerShell loads its profiles and retains its existing prompt and PSReadLine configuration. Other shells start with their own configuration and remain user-interactive; without a supported integration their shell state stays unknown, so Agent command submission is refused.

The Host submits Bash and Zsh commands as a single ASCII line using ANSI-C quoting. The shell decodes the original UTF-8 bytes, quotes, backslashes and line breaks before evaluation. This keeps Readline and ZLE from interpreting command bytes as editor shortcuts, including under the C locale, without changing the user's locale or interactive input.

Host-submitted PowerShell commands capture their final status inside `Invoke-Expression`, before that wrapper can reset `$?`. The next prompt consumes this result once; ordinary interactive commands use their own status, with a failed cmdlet remaining a failure even after a native exit code of zero.

PowerShell reports the prompt boundary before PSReadLine starts reading. Whole-command admission waits for a separate, prompt-fenced readiness marker from the native `PowerShell.OnIdle` event after PSReadLine verifies an empty editor buffer. This event runs after the reader's idle timeout, not a Host sleep. A late readiness marker cannot clear a user edit or authorize a different prompt. The original prompt marker still anchors the terminal's visible prompt correctly.

At each prompt, Bash, zsh and PowerShell report an empty job table when they can verify one. PowerShell ignores completed, failed and stopped jobs. The close action uses this snapshot until the next prompt. Jobs that finish in the meantime can still trigger confirmation. Detached processes outside the shell's job table are invisible to this check.

Verified prompt, cwd and command markers carry a per-process nonce and sequence. The Host removes those markers before capture and VT parsing. ANSI colors are emitted by the shell and applications, parsed by Ghostty and drawn by Canvas.

Zsh preexec and PowerShell's console-read-line hook also report complete command text as bounded base64 metadata. PowerShell delegates to the existing `PSConsoleHostReadLine` function and observes its accepted result, including commands omitted from history. Invalid UTF-8, malformed encoding or over-limit metadata leaves that command unavailable for Run again. Bash commands submitted through the Host retain their admitted text; interactive Bash command text remains unavailable rather than being inferred from `BASH_COMMAND` or screen contents. These hooks do not replace the user's editor or syntax highlighting.
