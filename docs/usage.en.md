# Using the canvas

Think of the canvas as images and the steps that process them. Select the image you want to work on, then choose an action. You can begin without building a workflow manually.

For setup, see [Configuration and startup](configuration.en.md). For assistant rules and editable resources, see the [Agent guide](agent-guide.en.md).

## Choose a language

Use **Language** to switch between **English** and **Simplified Chinese**. The first visit uses the browser's language preference: Chinese variants select Chinese; other languages select English. An explicit choice is saved in this browser and takes precedence on later visits.

The switch updates interface text without reloading the application or changing the graph, current project, draft, or run. Project names, uploaded materials, conversation history, and editable prompt or Skill bodies keep their original text. New assistant requests use the selected language by default; an explicit language or output requirement in your message takes precedence. Switching the interface does not translate earlier messages or change an already submitted request.

## Start with your goal

Describe your goal on the home page, optionally add multiple mixed PPTX, DOCX, PDF or image files, then choose **Start creating**. Naming is optional; rename the project later from its menu. Uploading files without a message saves them for your next conversation. If a chat model is missing, setup retains your goal and file selection. Specify the subject, count, aspect ratio, required text, style, and what to preserve. You may ask to discuss or build the flow first, without running it.

If submission is interrupted, **Check and continue this creation** reuses this page's known project, upload receipts and conversation request ID. If you refresh, find the saved project in the project list before starting again.

The canvas shows one complete editable workflow, including inputs, extraction, prompts, processing steps and results. Select an image to see its exact version and actions: replace, AI edit, compare, add a next step or update downstream results. Open detailed parameters when needed.

**View sources and relationships** opens read-only evidence for that image version. Current downstream links describe the current plan; actual reference use is established by execution evidence. Solid lines show execution dependencies; dashed lines show material sources. Source lines are read-only: change their input bindings in node settings. Execution links remain directly editable.

All saved steps are visible without switching modes. Use **Fit view** to see the whole workflow, or locate a specific step from an image's source panel. Viewing does not rerun extraction or generation.

Execution links describe scheduling dependencies; source links are derived from saved input bindings. Fixed material versions do not automatically follow later changes. A direct execution link takes visual precedence over a duplicate source link. To check which materials were actually submitted for an image, select it and choose **View sources**, using execution evidence rather than line counts.

Recovery cards distinguish automatic recovery, missing information, model configuration and uncertain outcomes. Follow their next action. **Verify original request** refreshes existing records without submitting a new image request. Details retain the failures and corrections.

For example:

> Use the uploaded image to propose two different directions. After I choose one, adjust that image and add my title. Keep the original and earlier versions.

You decide the creative subject and style. A task without source materials can proceed without invented source fields. Reading a document does not automatically send all of its images to the image model.

## Arrange the canvas and make room

Use **Auto arrange** when cards overlap or a flow becomes long. It arranges the full graph by processing relationships. Separate branches wrap to fit the current canvas width. Arrangement only moves cards and does not regenerate images.

You can undo the arrangement during the current page session. Later manual moves, additions, or deletions prevent an old undo from overwriting the newer layout. Refreshing preserves saved coordinates, while the undo action belongs to the current page session.

Collapse the navigation to an icon rail and hover over icons for their names. Expand it to restore labels. This choice is remembered locally. The task summary normally shows one status line; expand it for the full goal and task actions.

New steps are placed in free space near their source image, or near the current view when there is no source. Existing cards keep their positions. Arrange again if new results make cards taller.

If an arrangement receipt is lost, the page first reads the latest coordinates. If another content change, such as a rename, invalidated the old request, inspect the current graph and arrange again using its latest state.

## Browse a large set of images

Multi-image nodes show the first four images in their original output order. Choose **View all images** to open a gallery over the current canvas. This preview limit keeps every asset available and does not choose which references a model will use.

Filter by source file, page or filename. Click an image to enlarge it, use the left/right arrows to browse, and press Esc to return to the grid; another Esc closes the gallery. Missing page numbers and unavailable images are identified explicitly. Lists load 24 images at a time; choose **Load more images** to continue.

Select images and use **Selected only** to review the entire selection. Other filters pause until this mode is turned off. **Reference in chat** places up to 100 images in the composer; **Use for next step** opens the operation picker with those exact images. Cancelling that picker preserves your earlier chat draft. Selection order is preserved. Browsing, filtering and selection do not run models; execution still requires submission. Replaced or deleted versions must be reviewed and removed from the selection before continuing. Legacy outputs without a canvas slot can be quoted individually.

Reopening the same node remembers filters, selections, loaded count and scroll position for the current page session. On phones, the gallery fills the screen and keeps its actions at the bottom.

## Replace an image with an uploaded file

1. Click a specific canvas image to show its image actions.
2. Choose **Replace image**, then select an existing project asset or upload an image.
3. Check the preview and choose **Use this image**.

This uses the uploaded file directly, with zero model calls. For a node with several outputs, only the selected image position changes. The original remains in the version history, and you can undo the last selection.

## See what a result used

Select an image and open **View sources**. The panel belongs to that image's original execution. It shows verifiable reference images, source files, page numbers, and file versions, and lets you preview references and expand the actual prompt.

Materials that the task read separately are listed separately. A read record is not proof that a material was passed to the image model.

To inspect an earlier image, select its entry in **Version history** and open that version's sources. Inspection does not select the older image or change the current image. An uploaded replacement shows its own upload origin. Creation without reference images is supported; incomplete historical evidence is identified as unconfirmed.

Source records describe input relationships. They do not guarantee factual accuracy or exact visual reproduction. Inspecting sources does not call a model.

## Ask AI to edit one image

Select an image, choose **AI edit**, describe what to change and preserve, then generate an edited version. Compare the result first. **Use this version** replaces the current image; keeping it as a candidate leaves the current image in place.

You can select an older image in the version history and continue editing from it. The edit uses that selected older version without first switching the current image back. AI edits redraw content, so compare details that matter rather than assuming they are unchanged.

## Continue after a node

Use **Add next step** at the bottom of a general node. Pick an available operation; the system binds the current node's output to the new step and adds the connection. Text processing, document extraction, and export are also available here.

When one result fits, it is linked automatically. If there are several outputs, choose their purpose in the normal settings form. To use one list item, choose its position starting at 1. For a conditional node, select the branch to continue from. Selecting a particular image before adding the step uses that exact image position. Whole-list inputs are explicitly identified; the system does not silently take the first few items.

**Add operation only** saves the flow without running a model. **Add and run** requires a reusable current result from the preceding step. If that result is missing or stale, complete or update the preceding step first. The separate **Add operation** entry remains available.

## Process several images together

Use **Select multiple**, then click images in the order you want, or hold Shift while clicking. The selection order is retained in actions and chat.

| Goal | Operation | Processing |
| --- | --- | --- |
| Create a scene from text | Generate image | Model call, optionally with references |
| Redraw elements from several images into one scene | Blend multiple images | Model call; requires combination instructions |
| Arrange original images together in order | Combine into one image | Local composition |
| Add titles and descriptions | Add text and layout | Local processing |
| Read PPTX, DOCX, or PDF materials | Read documents | Local extraction |
| Package selected files | Export selected | Local ZIP creation |

The operation picker explains inputs, results, and whether a model is called. **Add operation only** saves settings; **Add and run** begins processing. The complete node catalogue remains available in the same workflow.

## Download results

- **One image:** select a canvas image and choose **Download current image**, or download the file displayed in its large preview. A historical preview downloads that exact historical file.
- **All results:** choose **Download all results** to package the currently adopted outputs. Uploaded sources, extracted images, old versions and unadopted candidates are excluded by default. An uploaded image explicitly adopted at a result position is included. Duplicate references to the same result file are packaged once.
- **Selected images:** select images in the desired order and choose **Download selected**. Distinct positions using the same file remain separate selected entries. The image gallery also offers single and selected downloads, including explicitly selected source images.

Batch downloads create a local ZIP without model calls, Agent availability, export-node setup or workflow changes. The existing **Export selected** operation remains available when packaging should be a workflow step.

Packaging shows **Preparing download…**. Missing files, changed versions and packaging failures retain the selection and explain the issue instead of substituting another version or silently omitting files.

Each batch supports up to 5000 files, 256 MiB per file and 1 GiB in total. Larger requests receive guidance to download smaller batches.

## Update results after changing a source

Existing blends, compositions, and export packages remain after a source image is replaced. Select that source and choose **Update downstream results**. Review dependencies, select the scope, and check the expected processing count before confirming.

The system reuses known source files and successful results. If one step fails, you can retry the failed item without remaking every successful image. A source change before confirmation requires a fresh confirmation.

## Point chat at the right image

Select a specific image before writing your request. The composer shows the affected image and its position. The same file used in two positions can be targeted separately.

After uploading an image, refer to the target position and ask to replace it with the upload. If the file is ambiguous, name it or select the asset explicitly. Referencing a historical image in chat refers to the image shown at that time and its identifiable position; it does not automatically select the old version.

"Image 1 / Image 2" means positions within one node. "V1 / V2" means historical versions of that position. An asset's file version is the underlying file's actual version, which is a separate concept.

## Understand status and cancellation

| Status | Meaning |
| --- | --- |
| Candidate | A new image exists and has not been selected |
| Needs update | A downstream result still uses earlier inputs |
| Failed | Inspect the cause and retry an explicitly failed step when appropriate |
| Needs verification | The original request's outcome is uncertain; verify it before generating again |

Queued, running, generated, and reviewed are distinct states. An accepted request is not proof of a finished image, and successful structural validation is not a quality review. Check the actual output and any reported missing checks.

Stopping prevents new automatic work within the task. An external model call already in progress may need to finish; stopping cannot promise to recall a submitted provider request or reverse its charge. Do not automatically resubmit a paid request whose result is unknown.

Files, versions, and run records are stored locally. Selecting images, inspecting history, and reviewing an update plan do not start generation. Model features can send relevant text and selected images to the configured provider; local storage does not make them offline.

## Continue after a failure

Read the task summary in chat when a round ends. The assistant explains what was completed, where the results are saved, which checks remain incomplete, and whether it needs information from you. The header keeps a short overview; **View summary** switches to the matching conversation. Older tasks without a saved summary show a clearly labelled read-only task record in chat.

Recovered errors remain in processing history instead of appearing as current to-dos. An incomplete internal check record does not mean you failed to upload a file. When material, configuration or a decision is actually missing, the assistant explains what it needs and why. Viewing summaries or history does not call a model or generate new images.

Conversation tasks return input and local-processing failures to the assistant with their phase, affected node and saved results. The assistant can use existing tools and diagnostic specialists to correct inputs or plans within your original goal, validate, continue and verify the actual outputs. Successful results are reused when inputs and versions match. Recovery does not delete materials, take the first few images, weaken acceptance criteria or switch models to hide an error.

Reviews also receive the original graph, current graph and actual execution records to check process requirements. A correct image does not prove that a requested processing step occurred. A long text value represented only by its length and hash is not supplied content and cannot support a content-verification claim.

An uncertain submission is checked before another paid request. Missing decisions, access or configuration become a specific saved question. Repeated lack of progress is reported as incomplete. Explicit review-only requests and stopping still prevent automatic creation. This mechanism enables recovery; it does not guarantee the model can solve every problem.
