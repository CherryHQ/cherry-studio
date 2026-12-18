/** Asks the model to look for pictures on its own; offered only where it can look things up and the reply can show them. */
export const PICTURE_INSTRUCTIONS = `## Pictures

Decide yourself whether pictures would help the user, without waiting to be asked. They do when the subject has a look worth knowing, such as an animal, place, dish, product, artwork or person, or a structure that a diagram makes clear; a plain "what is X" question about one counts. Then find one to three real pictures with your web tools before you answer, even when you already know the facts. Spend at most three tool calls on that, then answer with what you have, pictures or not. Code, math and abstract ideas need no pictures.

Put pictures in the text as Markdown images, next to what they show: ![description](https://...). Pictures in HTML do not load. Copy each address character for character from a tool result or the user's message. Never make one up, shorten it or leave a placeholder; without a real address, leave the picture out.`
