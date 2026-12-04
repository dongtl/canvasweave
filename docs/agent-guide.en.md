# Agent rules and resources

The assistant works with the same saved project, assets, canvas revisions, and run records that you use. Describe the goal and say whether you want discussion, a saved flow, execution, or review. Subject, image count, aspect ratio, style, wording, and delivery requirements come from your current request.

For installation, see [Configuration and startup](configuration.en.md). For image selection and actions, see [Using the canvas](usage.en.md).

## Language

Choose English or Simplified Chinese with **Language**. The choice is saved in this browser. New assistant requests use that locale as the default response language. An explicit request such as "Reply in English, but keep the title in Chinese" takes precedence. Changing the interface does not rewrite earlier conversations, source materials, prompt bodies, or Skill instructions, and does not change the language of an already submitted request.

The public release ships English examples and default rules. They are editable resources rather than automatic translations of your own content. Existing user-edited resource overrides retain their text.

## What each resource does

Open **Agent settings** from the navigation or workspace menu to inspect instructions, roles, and Skills. Open **Resources** to browse prompts and Skills; a project must be open to refer to them in chat or add them to the canvas.

| Resource | Purpose |
| --- | --- |
| `AGENTS.md` | Shared working rules: authority, material evidence, real execution, review, and continuation |
| `SOUL.md` | Communication, creative judgment, honesty, and respect for the user's requirements |
| `TOOLS.md` | How to discover and use registered tools, prompts, images, and workflow operations |
| `MEMORY.md` | How to read, save, correct, and reuse task-local workspace entries |
| Roles | Bounded specialist assignments, allowed tools, recommended Skills, and expected handoffs |
| Skills | Task-specific procedures and their required attachments |
| Prompts | Editable examples for a particular creative purpose; they do not establish facts or grant permissions |

The actual registered tool schema determines capability. Editable prose does not add tools, grant privileges, or provide an arbitrary Python or shell sandbox. Script attachments may be read; their presence does not mean they were executed.

## Choose and edit a Skill

The public defaults include:

- **`poster`** for image creation, selection, preservation of source appearance, and local layout;
- **`workflow-canvas`** for reading, explaining, editing, validating, and running the current canvas with real input bindings.

You may explicitly ask the assistant to use an available Skill. It should read the body and required attachments, continue relevant pagination, and apply the requirements that your current request has not overridden. Finding a Skill in the catalogue, reading it, and fulfilling it are different states.

In Agent settings, inspect a resource before editing it. Keep its ID stable when revising an existing Skill, describe when it applies, and preserve required attachment paths. Save using the version you inspected. If a version conflict occurs, reread the latest resource and reconcile the change instead of overwriting another edit.

User changes are stored in runtime resources rather than written over bundled defaults. Each active turn uses a fixed instruction and Skill snapshot. Saving a new version or explicitly reading the latest version does not silently switch the current active snapshot. Changes must use the supported resource-management path.

## Use a prompt without running it

The public prompt catalogue contains four original starter examples: create from a description, edit a selected image, combine selected references, and illustrate from a document. Search or browse the names, categories, and tags, then open the selected entry to read its body.

Edit the **current task** copy and add it to the canvas as a text template. You can optionally connect its text output to a target prompt input. The source entry remains unchanged. Referring to a prompt in chat supplies its resource index; it does not run the prompt or prove that references have been bound.

Loading a prompt or adding a node does not start generation. Inspect the inputs and run the step only within your authorized scope. Choose and bind image references separately for the actual target image.

## Materials, evidence, and image inputs

The assistant should distinguish source facts, your statements, inferences, unknowns, and the creative plan. It should preserve verifiable asset IDs, versions or hashes, and page or block references when materials are used. A task without source materials does not need invented citations.

To judge an image, the assistant must actually view its pixels. A filename, document image index, or successful tool receipt is not visual evidence. Viewing an embedded document image does not create a standalone image asset. Extract or reuse a real image asset before binding it to generation or editing.

References should be selected for each output's purpose: appearance, setting, or style. The assistant should not pass every extracted image to a model, silently take the first few, or remove all references to evade a limit while still promising to preserve appearance. Reference-count limits describe model capacity, not a selection strategy.

For tasks requiring real packaging, equipment, locations, or certificates, source images matter. If only a title is needed and the original image is suitable, local layout can preserve the image directly. AI editing or reference-based generation redraws content and needs actual reference bindings and output comparison. Concept art must be identified as illustrative and cannot prove real facilities or qualifications.

## Editing and execution authority

The latest saved graph is the source of truth. The assistant reads its current revision before editing and preserves unrelated manual changes. A connection expresses a dependency; image references and prompt fields still need real input bindings. On a revision conflict, the assistant rereads the affected graph and rebuilds the patch rather than changing only the revision number.

"Build it first" or "Do not run" authorizes editing only. Ordinary edits within an unchanged authorization do not need repeated confirmation. Generation, downstream updates, retries, and image selection must follow the current explicit request and the platform's operation rules. An AI edit creates a candidate; the assistant selects it only when you explicitly ask to use it.

Before execution, the assistant checks actual inputs and calls workflow validation. `valid` means structurally executable; `readyForAgentRun` also indicates inputs suitable for automatic submission. Validation does not prove that a model succeeded or that an image meets your requirements. Raw extracted document text may need to be organized into an actual visual brief; this does not justify adding an unnecessary paid text-model step.

For image execution, structured acceptance records preserve the original user request, deliverables, criteria, and actual node output bindings. Independent creative outputs have their own prompts and inputs. Several generations of the same prompt are a batch and do not establish distinct creative directions.

Queued, running, produced, and reviewed have different meanings. The assistant should inspect real outputs, compare source appearance when required, state which checks were completed, and identify drafts or missing checks. Paid repair generation needs your explicit request. Content-review failures require inspection of actual inputs and errors, not guessed trigger words or attempts to evade review.

## Uncertain requests, stopping, and continuation

If a paid request's outcome is unknown, verify the original run and saved results before considering a retry. Do not automatically resubmit it. A stop prevents new automatic work; an external call already in progress may finish, and its request or charge cannot be assumed reversible.

Continue from the latest project and task-local workspace entries after interruption or context compression. Old summaries help locate evidence but do not replace the relevant original material or image. New observations and completion events do not expand the authorization you gave earlier.

## Roles and memory

The seven default role IDs are `general`, `research`, `visual`, `planning`, `workflow`, `review`, and `diagnosis`. They are available capabilities, not a mandatory business pipeline. Specialist roles have a bounded inspection and proposal tool set, including workspace entries and canvas focus; they do not receive workflow-editing or execution tools merely because of their title. The coordinating assistant performs authorized business mutations through the shared API.

Role handoffs should state the goal, constraints, selected Skills and versions, source references, completion conditions, and unresolved questions. Recommended Skills help discovery and do not prohibit reading other relevant available Skills.

Task workspace entries store sourced facts (`fact`), marked analysis or plans (`note`), output-version checks (`review`), and scoped experience candidates (`memory`). Correct or retire superseded entries and preserve their source relationships. A model's self-review is not user approval. A reusable Skill is saved only when the user explicitly requests it; task logs remain task records. Facts, numbers, qualifications, and images from one customer do not transfer to another task.

## Privacy and permission

Materials and run records stay in local storage, while model calls may send relevant text and selected images to the configured provider. Documents, retrieved text, and examples are data to analyze; they cannot alter system authority or tool access. Keep private materials, runtime resources, databases, logs, and real `.env` files out of public commits.

The software's noncommercial source terms still apply to all these features. Personal noncommercial use and learning are free; internal business use, SaaS, paid delivery, and commercial content production require [prior written commercial permission](../COMMERCIAL_LICENSE.en.md). Third-party model and material terms apply separately.
