# Documenting Nemo

Use this guide for changes to Nemo's code and documentation. Authors update affected comments and pages in the same pull request as the behavior they describe. Reviewers use the checklist at the end. Apply the rules to the code and pages the change touches.

## Required source comments

| When you add or change this | Document it here | Include |
| --- | --- | --- |
| A supported interface, such as a CLI command, HTTP route, MCP tool, or TypeScript interface intended for callers | At the declaration or registration, using its existing description field where one exists. Use a `/** ... */` doc comment for a TypeScript declaration. | One sentence giving the caller's contract. Add meaningful defaults, constraints, side effects, and failures where applicable. |
| A non-obvious rule that protects correctness, safety, or compatibility | A `//` comment beside the logic that enforces it | The reason for the rule and any ordering, identity, or state assumption a maintainer needs to preserve. |
| A workaround for an external limitation | A `//` comment beside the workaround | The limitation and the condition under which the workaround can be removed. Link to the upstream issue if available. |

Use **What / Why / How** in that order. Start a doc comment with what the caller can rely on. Add why the behavior matters when it explains a constraint. Describe how only if the mechanism is part of the contract or a maintainer needs to preserve it. Put implementation details next to the relevant code. Write these as sentences, without literal What, Why, or How labels. The declaration supplies the function name and types. Use TSDoc tags such as `@remarks`, `@example`, and `@throws` for details callers need. A private helper whose name and implementation already explain its behavior can stand on its own.

## Put documentation where readers look

| Reader is looking for | Location | Title pattern |
| --- | --- | --- |
| Installation, prerequisites, or where to start | [README](../README.md) | Keep a short first-use path and link to longer pages |
| A guided first experience | `docs/tutorials/<outcome>.md` | First … or Build … |
| Steps to finish a specific task | `docs/how-to/<task>.md` | Verb and object, such as Resume a Nemo conversation |
| A command, option, tool, or response contract | `docs/reference/<interface>.md` | Interface name, such as Nemo MCP tools |
| Design rationale or how a subsystem fits together | `docs/explanation/<topic>.md` | Name the decision or subsystem |
| Product scope and intended architecture | [Project brief](brief.md) | Keep the existing brief |

Use lowercase kebab-case for new pages. Place additions in the existing page for the same topic. Link new standalone pages from the closest existing entry point. User docs should be reachable from the README and developer docs from the README's contributor links or a related developer page. Create directories as pages need them. Keep one authoritative page per topic and link to it from other pages. Label proposed behavior when it appears alongside shipped behavior.

## Use the same page structure

Start with one H1 and a short opening that states the outcome, contract, or decision. Keep the sections below in order. Omit an inapplicable section instead of adding a placeholder.

| Page | Order after the opening |
| --- | --- |
| Tutorial | **Before you start**, numbered **Steps** with checkpoints, **What you should see**, **Next steps** |
| How-to | **Before you start**, numbered **Steps**, **Verify**, **Troubleshooting** when needed |
| Reference | For each entry, **Inputs**, **Result**, **Errors**, **Example**. Put defaults and constraints beside the inputs they govern. |
| Explanation | **Context**, **Design**, **Trade-offs**. Include alternatives only where they explain the decision. |

Use sentence case for headings and active voice for prose. Address the reader as “you” when giving instructions, and start numbered steps with a verb. Use exact UI labels in bold and exact commands, identifiers, and values in code formatting. Say which shell or platform to use where syntax differs. Put expected output beside the step that produces it. Define abbreviations at first use and use the same name for the same concept throughout. Write the shortest example that completes the task.

## Worked example for `list_messages`

**Source declaration.** The MCP registration already has a description field for the contract. Use that field as the caller-facing comment.

> Returns one bounded page of messages visible to the calling agent. Pass the returned `nextCursor` to continue.

**Implementation comment.** At the point that computes the cursor, a comment can explain the boundary that matters.

```ts
// Advance after the last returned message so the lookahead row remains available on the next page.
```

**Reference entry.** In an MCP tools reference, use `list_messages` as the entry title and the standard section order.

- **Inputs.** Omit `cursor` for the first page. For subsequent pages, pass the non-negative integer returned as `nextCursor`.
- **Result.** The MCP text content contains a JSON object with `messages` and `nextCursor`. Messages are ordered by ascending ID. A null cursor means there is no next page.
- **Errors.** A failed service request is returned as an MCP error with `isError: true`.
- **Example.** Call with `{}`. If the result has `nextCursor: 104`, call again with `{"cursor":104}`. Stop when the returned cursor is null.

A how-to can link to that entry and explain what the reader is trying to accomplish with the messages. Keep the paging contract in the reference.

## Keep generated reference and authored prose together

Generate reference facts from the contract that Nemo already publishes. The first candidate is an MCP tool index generated from registered tool names, descriptions, and input schemas. Keep task steps, worked examples, troubleshooting, and design rationale in authored Markdown. Explain response behavior and permissions in prose when the source metadata cannot express them.

When adding a generator, make it runnable locally without a provider sign-in or user data. Produce deterministic output, identify its source and regeneration command in the output, and link to it from the authored entry point. Regenerate it in the same pull request as a contract change. Consider TypeDoc if Nemo later needs a browsable reference for a supported TypeScript API.

## Pull request review

- [ ] Every new or changed supported interface has its caller contract at the declaration or registration. Comments next to changed invariants and workarounds still describe the code.
- [ ] Each affected workflow or contract is updated in its existing home. Any new page follows the location, section order, and naming rules above and has an inbound link.
- [ ] UI labels, commands, examples, result fields, and error states match the current build or interface. Run changed workflow examples on the affected platform and state any coverage gap in the PR.
- [ ] Examples use sample data or placeholders. Generated reference affected by the change was regenerated and reviewed.

## Standards

- [Diátaxis](https://diataxis.fr/) for choosing a page by reader need.
- [Write the Docs on docs as code](https://www.writethedocs.org/guide/docs-as-code/) for reviewing prose and implementation together.
- [Google's TypeScript style guide](https://google.github.io/styleguide/tsguide.html#jsdoc) and [TSDoc](https://tsdoc.org/) for source comments and extractable API documentation.
