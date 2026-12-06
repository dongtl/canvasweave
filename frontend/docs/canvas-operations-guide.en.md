# Working with the canvas

The canvas shows the complete workflow, including inputs, document extraction, text and prompt steps, image processing, and candidates. Expand **Quick edit** to edit a node directly, or open **Settings** for all parameters and branch choices. The operation catalogue, manual connections, image actions, and **Add a step after this** remain available in this single view.

Solid lines show execution dependencies. Dashed lines show material sources configured on a node, including fixed asset versions. Source lines are read-only and are never saved as execution dependencies. Change the target node's inputs to change a source. A configured source does not prove that a run has used it; check the image's source panel and saved execution record for actual inputs.

When two nodes already have an execution connection, a source line is not drawn on top of it. The execution connection stays editable, and the exact asset references remain available in node inputs and source details.

Selecting an image identifies the object for the next operation or chat. **Use this version** changes the current image selection. Looking at a historical version leaves the current selection unchanged. Undoing a selection or deleting a step does not reject the project's overall style.

**Organize canvas** moves every workflow card according to execution dependencies. It does not run the workflow or change image content. **Undo organization** restores the previous positions while they still match. Canvas positions are different from text coordinates, crop, dimensions, and other rendering parameters inside a layout node, which change the output file.

**Add operation only** saves a step without running it. **Add and run** starts processing after its inputs have been checked. Unsaved edits remain local drafts; chat and execution wait for a successful save before proceeding. A failed save is not shared project state.

Use **Replace image**, **AI edit**, **Versions**, and **Update downstream results** for image changes. AI edits first become candidates; select a candidate explicitly to use it. A pending or unknown submission must be checked before retrying to avoid duplicate work.
