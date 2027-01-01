# Confirm deletion of an individual agent reply

## Behavior

In a writable Agent / Work conversation, show **Delete** on an assistant reply using the same shared message-toolbar action as in ordinary Assistant conversations, including its icon, label, and position. Keep the action disabled while the reply is generating. Do not add an overflow-menu item or enable batch deletion for selections containing agent replies. Ordinary Assistant conversations and deletion of the user's own messages retain their existing behavior.

Always ask for confirmation before deleting an agent reply, even when the general message-delete confirmation setting is off. Reuse the shared confirmation dialog with **Cancel** and **Delete**. The body explains: “This removes the reply from the conversation. It does not remove it from the agent’s context, so the agent may still refer to it in later replies.” Dismissing or cancelling the dialog makes no changes.

## Storage boundary

On confirmation, delete the application message through the existing Agent Session deletion operation. Let the authoritative message-list refresh remove the reply; it must stay gone after reopening the conversation. Keep the existing storage guards and failure reporting. A rejected delete must leave the reply visible. Do not rewrite or rewind the runtime-owned transcript, add a separate hidden-message state, or change deletion behavior for any other message type.

[PR #24093](https://github.com/CherryHQ/cherry-studio/pull/24093) removed the action because it implied that deleting an application message also removed native context. Restore only the confirmed single-message action, with an explicit warning at that action's confirmation boundary. The ownership rule in the [Agent Session runtime reference](../../dev/references/ai/agent-session-runtime.md) still applies; update its description of UI availability when the action ships.

## Verification

- Compare the ordinary Assistant and Agent reply toolbars, including the action position and disabled state while generating. Verify that read-only Agent conversations offer no delete action.
- With general message-delete confirmation disabled, open the Agent reply dialog and check the context warning. Cancel and verify that no write occurs. Confirm on a second attempt and verify that only the target reply disappears and stays absent after reopening the conversation.
- Reject a confirmed deletion through an existing storage guard and verify that the reply remains visible and the failure is surfaced. Verify that user-message and ordinary Assistant deletion still follow the general setting and that selections containing agent replies get no bulk delete action.
- Verify that deletion does not rewrite the runtime-owned transcript using an isolated agent session and synthetic messages.
