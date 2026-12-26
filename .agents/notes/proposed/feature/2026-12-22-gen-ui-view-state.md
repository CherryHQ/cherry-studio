# Agent Note: Local view state for generative UI

Status: proposed

English | [中文](2026-12-22-gen-ui-view-state.zh.md)

Extends [Generative UI in conversations](../../implemented/feature/2026-12-06-generative-ui.md) and builds on the four entries of the [protocol core module](../../implemented/architecture/2026-12-14-gen-ui-protocol-core-module.md). It changes when controls are disabled, adds a Slider component and adds to the request size that note records. The tool, the catalog's other components, lenient reading, permanence and the offering rules stay as those notes decide.

## Problem

A `render_ui` UI changes only through a new message. Its one interaction is a form whose Button sends a message. Stepping through instructions, switching between views, dragging an amount to see a result recompute and checking a quiz answer each cost a model turn. The user waits for a whole reply, and the conversation fills with clicks.

Output tokens are latency, not only cost. The UI is drawn from the tool input as it streams, so every token the model writes delays what the user sees. Interaction has to be cheap to write, and it must not hold back the first elements.

OpenAI's [intelligent UI](https://openai.com/index/how-we-built-intelligent-ui/) has the model write code that a server compiles and a sandboxed client runtime runs, with native renderers on each platform, and trains its models to write it. Cherry Studio runs models it does not train, including weaker and local ones. What the model writes has to be short, checkable before it is drawn and learnable from the tool schema and a short prompt.

## Proposal

A UI may declare local state: values that its own controls change and that its elements read through short expressions. Clicking such a control updates the UI at once, sends nothing and costs no model turn. A Button can still send a message, and the message can carry state.

### Writing state

The tool input gains two optional top-level keys, written in this order before `elements`:

- `state` maps names to initial JSON values.
- `computed` maps names to expressions over state and the computed names before it. A computed name cannot repeat a state name, and no Button can set it.

With `state` declared, elements may use state:

- Any element may take `when`, an expression. The element and its subtree show only while the expression is true.
- Any string prop may embed `{expression}`, which is replaced by the value's text. A string that is exactly one `{expression}` yields the value itself; that is how a Progress `value` and Chart series values take computed numbers. Other number props stay literal.
- A Button may take `set`, which maps state names to expressions. A click evaluates every entry against the state before the click, applies them together, then sends `message` if the Button has one. A Button needs `message`, `set` or both. Each `{name}` in a message may name a field, a state value or a computed value.
- A field whose `name` is a state name reads and writes that state value, and its initial value comes from state rather than `defaultValue`.

The catalog gains Slider in the Input group: `name`, `label`, `required`, `min`, `max`, `step` (default 1) and `defaultValue`. It shows its current value beside the track. Like the other fields, it fills `{name}` in a message.

An input without `state` reads exactly as before. `when`, `set` and `computed` require `state`.

```json
{
  "state": { "step": 1 },
  "elements": [
    { "id": "card", "type": "Card", "props": { "title": "Tiramisu" }, "children": ["label", "s1", "s2", "next"] },
    { "id": "label", "type": "Text", "props": { "text": "Step {step} of 2" } },
    { "id": "s1", "type": "Text", "when": "step === 1", "props": { "text": "Whisk the yolks and sugar over hot water." } },
    { "id": "s2", "type": "Text", "when": "step === 2", "props": { "text": "Fold in the mascarpone." } },
    { "id": "next", "type": "Button", "props": { "label": "Next", "set": { "step": "min(2, step + 1)" } } }
  ]
}
```

### Expressions

An expression is a subset of JavaScript. The protocol package parses it into a tree and evaluates the tree against state; model text never runs as code.

- Literals: numbers, strings, `true`, `false` and `null`. Names refer to state and computed values.
- Access: `a.b`, `a[i]`, and `.length` of a string or an array.
- Operators: `!`, unary `-` and `+`; `*`, `/`, `%`; `+`, `-`; `<`, `<=`, `>`, `>=`; `===`, `!==`, `==`, `!=`, where both pairs compare strictly; `&&`, `||`; and `?:`.
- Functions: `round(x, digits)`, `floor`, `ceil`, `abs`, `sqrt`, `pow`, `min`, `max`, `sum(array)`, `fixed(x, digits)` and `join(array, separator)`.

`+` joins text when either side is text. Access reads only a value's own properties, and only a bare function name can be called, so `constructor` and prototype methods are out of reach. Text shown from a number rounds away floating-point noise beyond six decimal places, and an array shows as its items joined by ", ". The evaluator lives in the protocol package, so Desktop and Mobile compute the same values. The language grows only by addition, like the catalog.

### Reading

This extends the four entries of the protocol core module:

- The Read entry takes the current state values along with the tool arguments. It starts from the declared state, applies the user's changes, then evaluates `computed` in order. The document it returns is the UI in that state: an element whose `when` is false is left out with its subtree, and string props carry computed values.
- The Card that wraps a form without one is decided over every element, hidden ones included, so switching views never adds or removes it.
- While a UI streams, a Grid holds space for the children still to come. A child hidden by its `when` is not one of them, so it leaves no empty cell.
- Reading stays lenient. An expression that fails leaves its text as written, so `{foo}` stays visible, and so does code in a Text that happens to contain braces. A `when` that fails hides its element. A computed value that fails is left out, so the expressions that use it fail as well. A `set` entry that fails is skipped, and the others still apply.
- `state` and `computed` come before `elements`, so they are complete before any element is drawn. While an element streams, a `when` that cannot be evaluated yet keeps it hidden, and a string is cut at a `{` that has not been closed.
- The Form entry also returns, for each Button, the state updates its `set` applies to the current state.
- A field hidden by `when` stays in the form. It keeps its value and still fills `{name}` in a message, so a form split into steps can be sent from its last step. `required` applies only while the field is shown: a hidden empty field fills in as nothing and does not disable the Button. When a shown and a hidden field share a name, the shown one counts.
- The Text entry writes the document it is given. A copy of a UI shows the state the user sees, and a stored UI read without live state shows its initial state.

The model does not see local state. A Button message that names state values carries them into the conversation.

### Interaction

- Controls that change only local state send nothing: a field or Slider bound to a state name, and a Button with `set` and no `message`. They work wherever the UI is drawn: while it streams, while a reply generates and in read-only history. A Button with a `message` keeps the rules of the generative UI and protocol core module notes.
- State changes are kept with unsent field input in the renderer's memory cache, under the message ID and the tool call ID. They survive scrolling away and switching conversations. After an app restart the UI comes back in its initial state.
- The protocol evaluates state itself. json-render's own state and action features stay unused, so the stored format does not depend on them.

### Checks

The Check entry reports these as typed issues, and the model receives them like the other structural issues:

- `when`, `set` or `computed` without `state`;
- an expression that does not parse, one that uses a name that neither state nor an earlier computed value declares, and one that fails against the initial state;
- a computed name that repeats a state name;
- a `set` target that is not a state name, with a hint when it names a computed value;
- a Button with neither `message` nor `set`;
- a Slider bound to a state value that is not a number.

Braces in a string that do not parse as an expression are literal text, not an issue.

### Schema and prompt

- `when` is explained once, in the description of `state`, rather than in each of the 22 component schemas.
- Only Progress `value` and Chart series values accept `"{expression}"` in place of a number.
- The tool description gains one paragraph: declare state to let the user step through, switch or adjust a UI without a new message; the expression subset; and keep state to small values, so long content such as the text of each step goes in elements shown with `when` and streams.
- The Inline UI section names the uses: steps to click through, an amount to drag and see results recompute, options or views to switch between, and a detail to pick from several items.
- The note returned after a call says to end the turn only when the UI has Buttons that send a message.

### Evidence from the prototype

A prototype on the branch `eurfelux/gen-ui-state-prototype`, not meant for merging, implemented this proposal. In Electron, DeepSeek V4.1 Flash answered 40 prompts that did not mention interaction, in five rounds, plus three probes that asked for it.

- 34 of the 40 drew UI, and 15 declared state that the UI used: loan, investment and BMI calculators with sliders, step-by-step recipes and rhythm lessons, hiragana quizzes and a city comparison with a slider. Asked for a loan payment "with a rate between 3% and 4%", the model drew the slider all five times. Prompts with a few fixed values, such as savings after 10, 20 and 30 years, mostly stayed static. Two UIs declared state they did not need: one empty, one copying the defaults of Selects that only fed a message.
- Every call that declared state passed the state checks on its first attempt. One failed a structural check, a missing child, and the model fixed it in the same turn.
- The UIs that were exercised behaved correctly. The monthly loan payment went from 4,490 to 4,660 when the rate moved from 3.5% to 3.8%. BMI went from 22.9 to 20.6 when the weight moved from 70 to 63 kg. Quizzes kept score, four of five with one answer deliberately wrong, gave feedback and ended on a result screen. Recipe steps went forward and back, and a servings slider doubled the quantities. In a probe, city views switched.
- Interaction added about 70–150 output tokens to a stepper or a calculator. A calculator written before `computed` existed repeated its formula nine times and spent 240. One quiz spent about 590 more (39%), because each option was its own Button with its own `set`.
- In the loan calculators, formulas took 114–125 tokens without `computed` and 58–81 with it. All five stateful UIs written after `computed` was offered used it.
- Before the guidance on small state, a recipe put the text of each step in state, so about 930 tokens were written before the first element. With the guidance, state held only small values.
- The tool schema grew from 3,266 to 3,782 tokens (o200k) and the prompt text by 176, about 690 tokens per request that offers the tool. A first version that described `when` in every component and accepted expressions for every number added about 1,550.

### Out of scope

- A choice control bound to state, so that a quiz needs one control rather than one Button per option. The quiz cost above makes it the likely next step.
- Repeating an element over an array.
- Timers, animation, network requests and arbitrary code.
- State shared between UIs, or kept across app restarts.

### Delivery

1. This Spec.
2. The protocol, on the four entries merged in [#27692](https://github.com/CherryHQ/cherry-studio/pull/27692): the evaluator; `state`, `computed`, `when` and `set`; Slider; the checks; the Read and Form entries taking state; fixtures; and a Storybook page for Slider. A minor changeset records the release. Covers AC1–AC5 and AC7.
3. The integration: the Desktop adapter's bound fields, local Buttons and interaction rules, the state cache, the tool description and the Inline UI section. This layer updates the generative UI note's Interaction section and request size, and moves this note to implemented. Covers AC6 and AC8–AC10.

## Alternatives considered

- **Code written by the model, as in OpenAI's intelligent UI.** It is the most flexible. It needs a compiler, a sandboxed runtime on every platform and models trained to write it. Models Cherry Studio does not train would write longer and less reliable code, and a stored UI would depend on a runtime both apps keep forever.
- **json-render's own state syntax.** For the same three-step lesson, its `$state` bindings and `on.press.setState` actions took about 196 tokens against about 112 with expression strings. It would also tie the stored format to json-render, which the protocol avoids.
- **State without expressions.** Literal values in `set` and equality in `when` cover tabs and steps without arithmetic, but not a calculator, a score or "next step". Expressions are what make the common cases short.
- **Long content in state.** Putting each step's text in a state array and showing `{steps[step]}` is shorter, but state comes before the elements, so nothing can be drawn until all the content is written.
- **No `computed`.** Each formula would be repeated wherever its value appears: the loan formulas took 114–125 tokens that way against 58–81 with `computed`.
- **Explaining `when` in every component schema.** It cost about 638 schema tokens against about 154 when explained once in `state`.
- **Expressions for every number prop.** It cost about 144 schema tokens against about 42, and the model only needed them for Progress and Chart.
- **A separate optional prop such as `valueExpr`.** Older readers would keep drawing a literal `value`, but the model would write two props, and an older reader still could not show the rest of a stateful UI.
- **Local controls that wait like message Buttons.** A stepper would stay disabled while the model writes text after the UI, though clicking it sends nothing.
- **Leaving hidden fields out of the form.** A Button that references a hidden field would count it as missing and stay disabled, so a form split into steps could never be sent from its last step.
- **Enforcing `required` on hidden fields.** It would catch a required field skipped in an earlier step. But a model can easily mark a conditional field as required, such as the details shown only for "Other". A user who picks another option could then never enable the Button, and could not see why.
- **Storing state in the database.** Unsent field input already lives only in memory. State is the same kind of disposable view data, and keeping it would need the persistence that drafts do not have.

## Acceptance criteria

- AC1 — An input without `state` reads, checks and renders as before, and every existing fixture renders unchanged (verification: unit)
- AC2 — With `state` declared, an element shows only while its `when` is true, `{expression}` in a string prop shows the computed value, a string that is one expression supplies a number to Progress `value` and Chart series values, and `computed` values resolve in declaration order (verification: unit)
- AC3 — The evaluator computes the documented subset and refuses assignment, calls on members, unknown functions and inherited properties such as `constructor`, without running model text as code (verification: unit)
- AC4 — The Check entry reports `when`, `set` or `computed` without `state`, an unparsable expression, an undeclared name, an expression that fails against the initial state, a computed name that repeats a state name, a `set` target that is not a state name, a Button with neither `message` nor `set`, and a Slider bound to a non-number (verification: unit)
- AC5 — A click applies every `set` update evaluated against the state before the click, then sends the Button's `message` if it has one, and a field or Slider named after a state value reads and writes it; a field hidden by `when` still fills the message with its value, and does not disable the Button when it is required and empty (verification: unit and renderer)
- AC6 — Fields and Sliders bound to state and Buttons that only set state work while the UI streams, while a reply generates and in read-only history, and a Button with a `message` keeps its existing rules (verification: renderer and Electron)
- AC7 — While a stateful UI streams, an element whose `when` cannot be evaluated yet stays hidden, a string never shows a half-written `{expression}`, and the wrapping Card neither appears nor disappears as views switch, and a Grid holds no space for a hidden child (verification: unit)
- AC8 — State changes survive scrolling a UI away and switching conversations, and after an app restart the UI shows its initial state (verification: Electron)
- AC9 — The tool schema and prompt text add at most 700 tokens (o200k) to a request that offers `render_ui`, measured against main (verification: script recorded in the PR)
- AC10 — In Electron with DeepSeek V4.1 Flash, prompts that do not mention interaction, for a loan with a rate range, a step-by-step recipe, a hiragana quiz and a rhythm lesson, produce stateful UIs that pass the checks and behave correctly when used, and prompts with fixed values stay static (verification: Electron)

## Risks

- **Permanence.** Every shipped operator, function and evaluation rule must give the same result forever, on both apps. The subset starts small and grows only by addition.
- **Older readers.** A reader that predates this ignores `state`, `computed`, `when` and `set`. It draws every element at once, shows braces as written, skips Slider, drops a Progress or Chart whose required number is an expression and disables a Button without `message`. Accepting an expression for a required number widens a required prop, which the protocol core module's compatibility rules forbid. This Spec limits that exception to inputs that declare `state`, because an older reader cannot show a stateful UI faithfully in any case. Mobile has not adopted the package yet. Desktop and mobile release protocol changes together, and how an older mobile app presents what it cannot read stays mobile's decision.
- **Request size.** About 690 more tokens on every request that offers the tool, on top of the cost the generative UI note records. Prompt caching offsets it on providers that support it, and the global switch still withdraws all of it.
- **Model variance.** The evaluation measured one model. The checks catch unknown names and expressions that fail, not wrong logic: one BMI UI showed "-10.2 kg to go" once the weight fell below the target, because its formula had no floor at zero.
- **Verbose quizzes.** Until a choice control exists, each option is a Button with its own `set`, and quizzes cost the most output.
- **Skipped required fields.** A form split into steps can be sent with a required field of an earlier step left empty, because that field is hidden by then. The message shows the gap, and the model can ask for the missing value.
- **Overlap with the offering rule.** The protocol core module's offering-rule layer has not shipped yet. It moves the Inline UI section into `resolveAgentMcpToolExposure`, while this Spec's integration layer edits that section's text. Whichever lands second adapts.
