# Models and optional gateway

[中文](models.md) · [Configuration](configuration.en.md)

CanvasWeave separates **connections**, **model profiles** and **purpose selection**. A connection holds server-side credentials and an API address. A profile declares an exact model ID, API protocol and capabilities. Purpose selection uses public profile IDs. Existing runs retain their submitted model snapshots.

## Connect from the interface

Open **Model settings → Add model connection** in the navigation or workspace menu. Enter the service type, URL, key and enabled chat or image model IDs, then choose **Save and use this connection**. Chat and image generation appear first; independent vision, editing and protocol options are under advanced settings. Declare capabilities and image-count limits from your provider's actual model specifications.

Saving does not invoke a provider or run paid tests. The key is sent only in the current form submission to the local server, cleared from the form after registration, never written to browser local storage and never returned by the API. The Agent stores it in `model-connections.local.json` beside its checkpoint database, with one Agent process per store. This file and its temporary write files are ignored by Git. It contains plaintext credentials; protect machine access and backups accordingly.

New connections are merged with administrator configuration without overwriting environment files, existing profiles or historical snapshots. Purpose selection uses version checks; compare the latest settings after a conflict. The environment and manifest configuration below remains supported.

Advanced controls filter protocols for direct providers and retain every existing adapter for gateways. Enabling vision or references requires an actual per-model image limit. The form's caps of 20/100 are local configuration bounds, not provider guarantees. Editing without additional references uses one base image. Fields without a corresponding model ID are omitted. Image gateways also require explicit single-submission confirmation. Editing options and reading validation guidance do not run model tests.

Before registering an image connection, a credential-free request reads the existing local model rules. Recognized models show a more specific reference limit, and an excessive count must be corrected before registration. Enterprise endpoints and gateways do not inherit guessed limits from their names. This check neither calls a provider nor changes purpose bindings.

## Choose a setup

| Setup | What to configure | Intended use |
| --- | --- | --- |
| Legacy Ark | Existing four environment fields | Keep an existing Volcengine installation working |
| Direct OpenAI | `agent/model-profiles.openai.example.json`, one OpenAI key | Chat, vision and images through separate profiles on one connection |
| Direct Gemini | `agent/model-profiles.gemini.example.json`, one Gemini key | Native chat/vision and Interactions image requests |
| Mixed providers | `agent/model-profiles.example.json` | Independent chat, vision and image connections |
| Optional gateway | `agent/model-profiles.gateway.example.json` | External administration, routing and usage records |

Templates contain placeholders, **not tested or enabled account model IDs**. Replace them with models enabled for your own account. Review each capability and limit against that model's documentation. The same API address or an OpenAI-compatible label does not establish image-edit, reference, vision or tool support.

### One-key example

1. Create `agent/.env` from `agent/.env.example` if it does not exist.
2. Create `agent/config/` and copy the chosen example to `agent/config/model-profiles.json`.
3. Replace every `YOUR_ENABLED_…_MODEL_ID`. Adjust declarations, sizes and reference limits to the selected models. The sample numbers are conservative examples, not discovered limits.
4. In `agent/.env`, set:

```dotenv
MODEL_PROFILES_FILE=config/model-profiles.json
OPENAI_API_KEY=your-own-key
# For the Gemini template, use GEMINI_API_KEY instead.
```

5. Restart the Agent, then open **Model settings** in the navigation or workspace menu. Select a profile for each purpose and save.

For new vision profiles, declare `maxInputImages`. Optional `maxImageBytes` and `maxPixels` impose stricter input budgets; the application always caps each image at 25 MiB and 30 million pixels. Those are local transport limits, not a promise of provider support. Missing vision count policy blocks pixels before submission.

The `agent/config/` directory and real environment files are ignored by Git. Do not place credentials in profile labels, IDs, model IDs or URLs. URLs must not contain passwords, query strings or fragments. Relative manifest paths resolve from `agent/` in source runs and `/app/` in the container.

For Docker, create `agent/.env` before starting, even for local-only use. Compose mounts this file read-only as `/app/models.env` and `agent/config/` as `/app/config/`. The Agent reads only the model allowlist and manifest-referenced credential names. It does not import service addresses or internal tokens from that model file. The fixed legacy Ark field allowlist also passes defined shell/Compose values through; unset entries do not inject an empty override over the mounted file. Compose's `--env-file agent/.env` separately supplies interpolation such as `INTERNAL_TOKEN`; the API and Agent must use the same token.

Existing installations can leave `MODEL_PROFILES_FILE` blank and retain `VOLCENGINE_API_KEY` / `ARK_API_KEY`, `DEMO_TEXT_MODEL`, `IMAGE_MODEL` and `ARK_BASE_URL`. An enterprise endpoint is used exactly as entered. Unknown endpoint limits are not inferred from its name.

## Four purposes

| Purpose | Required capability | Behavior |
| --- | --- | --- |
| Chat & planning | Tool calling | Interprets requests and orchestrates tools |
| Image understanding & review | Vision | Reads image pixels and creates recorded observations |
| Image generation | Generation | Creates images from text or supplied references |
| Image editing | Editing | Creates a candidate from an explicitly selected source |

Vision can follow chat only if that profile declares vision support. Editing can follow image generation only if it declares editing. **Disabled** is explicit: work requiring that purpose fails before a model submission. Upload, direct image replacement, local layout, grids and export need no model.

A text-only main model can use a separate vision model. A vision-capable main model is audited in its own call, without adding a second call. Persisted observations are reused for historical messages; an explicit new view action inspects again. Pixels go to the vision profile; the main model receives its recorded textual observations. Observations record the snapshot, profile and pixel hashes. Missing or failed visual inspection stays unverified. An image input being sent does not prove every detail was used or the result is accurate.

### API forms

| `apiFlavor` | Supported use |
| --- | --- |
| `chat_completions` | Tool-capable chat and/or vision through the Chat Completions protocol |
| `responses` | Chat and/or vision through the Responses protocol |
| `ark_images` | Existing Ark image generation/edit behavior |
| `openai_images` | JSON generation; multipart editing/reference requests carrying original image bytes |
| `gemini_generate_content` | Native Gemini chat/vision; image models accepting this API |
| `gemini_interactions` | Native Gemini image requests, with `store:false` |

Main/vision currently use chat protocols; `gemini_interactions` is an image adapter, not an Interactions chat client. Mask-based inpainting is not exposed by this release. Arbitrary non-square Gemini pixel sizes are rejected rather than silently approximated. Protocol support is covered by synthetic tests, and still needs verification against your actual enabled account.

### Reference formats and validation

Preflight and execution read the selected files and share format, byte, pixel and model-profile checks. PNG, JPEG and WebP keep their original bytes. JPG files containing MPO data use their primary frame, apply EXIF orientation and get a lossless PNG compatibility copy; the original remains intact. Invalid inputs are not silently resized, dropped or changed to text-only generation.

Compatibility copies are stored locally with `metadata.preparedFrom` identifying the source asset, original hash and conversion version. Generated assets keep original selections in `referenceAssets`, map them to submitted images in `referencePreparations`, and record actual submitted byte hashes in `modelReceipt.referenceHashes`. Missing, undecodable or oversized references fail before submission; unavailable byte checks cannot report readiness.

## Check capabilities deliberately

**Check configuration** makes zero model calls. It validates registration, credentials and declared required capability; it does not prove network access, billing, image quality or every parameter combination.

**Run live test** shows a confirmation before submitting synthetic inputs:

| Check | Maximum application calls | Passing evidence |
| --- | --- | --- |
| Tool calling | 2 | Actual tool request and response round trip |
| Vision | 1 | An image request with a textual observation |
| Generation | 1 | A decodable raster response |
| References | 1 | Two synthetic reference images submitted and a raster response |
| Editing | 1 | A synthetic source image submitted and a raster response |

These checks do not establish semantic quality. They never run on load, save or ordinary startup. Check history persists locally before a call is made. A lost response becomes **outcome needs verification**, with no automatic replay. Refresh history to inspect the original request. Counts cover this application's calls; an external gateway or provider may have its own internal behavior and billing.

## Existing runs do not change models

The server captures model profiles when a task is admitted. Child runs, retries and resumes inherit that snapshot. Changing defaults affects new tasks; it does not regenerate accepted pictures or silently switch an existing task to another provider. If a captured connection changes or disappears, the run fails explicitly. A legacy queued paid run without a snapshot must be started again as a new task.

Selecting downstream updates previews model choices and checks them again on submission. Refresh the preview after settings change. Model changes invalidate paid-result caches for the affected purpose, while explicit selections of existing versions continue to reuse those versions.

Image source details distinguish the requested provider/model, any model reported by the response, ordered input byte hashes, user prompt and effective prompt. Missing reported identity stays unknown. Gateway receipts prove submission to the gateway; downstream routing requires gateway records. Application receipts are operational records, not independent cryptographic proof of a provider's implementation.

## Optional Bifrost deployment

The optional external service is pinned to [Bifrost HTTP v2.8.0](https://github.com/maximhq/bifrost/releases/tag/transports%2Fv2.8.0), commit `310ffd6e4a27231083399c5f206b5ef8265f95e4`. The default stack remains three application services with local SQLite and files. No PostgreSQL or Redis is required by this sample. Bifrost has its own Apache-2.0 licence; CanvasWeave's noncommercial licence is unchanged.

1. Copy `api/deploy/bifrost.example.json` to ignored `api/deploy/bifrost.local.json` and replace the two model placeholders in both the provider and virtual-key allowlists.
2. Create ignored `api/deploy/bifrost.env.local`:

```dotenv
OPENAI_API_KEY=your-upstream-provider-key
CANVASWEAVE_GATEWAY_KEY=your-generated-restricted-application-key
BIFROST_ADMIN_PASSWORD=your-strong-admin-password
BIFROST_ENCRYPTION_KEY=your-long-random-persistent-encryption-secret
```

3. Preserve the encryption secret with your backup. The sample enables inference authentication and creates one restricted application virtual key, separate from the administrator login. Never give the application the administrator password. Upstream credentials belong in the gateway, not CanvasWeave.
4. Copy the gateway profile template to `agent/config/model-profiles.json`. Set `GATEWAY_API_KEY` in `agent/.env` to the same application key, and `MODEL_MANAGER_URL=http://127.0.0.1:8088`. Inside Compose the model base URL is `http://model-gateway:8080/openai`; from a source Agent use `http://127.0.0.1:8088/openai`. The example routes use `openai/YOUR_ENABLED_…_MODEL_ID`.
5. Start explicitly:

```sh
docker compose --env-file agent/.env -f api/deploy/compose.yaml -f api/deploy/compose.models.yaml --profile models up --build -d
```

The sample upstream timeout is 600 seconds, exceeding the image adapter’s 480-second request deadline; the application proxy permits 1800 seconds.

The management port is bound to host loopback, 8088. Configuration and usage metadata use a separate local named volume. Content logging and raw payload storage are disabled in the sample. The config file is authoritative on startup; changes through the UI may be reset by that file on the next restart.

### One-submission requirement

For paid image work, retain **one upstream provider, one key, zero retries, no fallback routes, no semantic cache and no automatic model substitution**. [Bifrost can rotate keys even when retries are zero](https://docs.getbifrost.ai/features/retries-and-fallbacks); zero retries alone is insufficient when multiple keys exist. Audit any gateway changes before re-enabling image work.

The profile template starts with `gateway.singleSubmission:false`, so paid image tasks are blocked. After validating the pinned gateway's generation, multipart reference/edit bytes, model routing and single-attempt behavior in your deployment, set it to `true` and restart the Agent. This flag is an **administrator assertion**, not an automatic gateway audit. A runtime gateway check remains necessary. The example JSON is validated against the pinned upstream schema; the Windows implementation environment did not have Docker, so no real Bifrost container validation is claimed.

[LiteLLM](https://docs.litellm.ai/docs/) or [New API](https://github.com/QuantumNous/new-api) can be external alternatives when they expose the exact chosen API form and satisfy these constraints. Configure their own database, authentication, keys and licence obligations separately. They are not bundled or automatically installed, and their image compatibility is not established merely by pointing the base URL at them.

## Troubleshooting

- **No profiles / connection unavailable:** check `MODEL_PROFILES_FILE`, registered IDs and referenced key variables; restart the Agent after configuration changes.
- **Save conflict:** the draft is kept. Refresh, compare the latest choices and acknowledge before saving.
- **Outcome unknown:** inspect the original request and supplier/gateway logs before choosing a new call.
- **Old task refuses a changed model:** restore its captured profile, or explicitly start a new task.
- **Image limit/size error:** edit the administrator declaration only when the selected model actually supports that value. Text capability does not imply image support.

Provider references: [OpenAI image API](https://developers.openai.com/api/docs/guides/image-generation), [Gemini images](https://aistudio.google.com/docs/image-generation), [Gemini Interactions](https://aistudio.google.com/docs/interactions-overview), [pinned Bifrost configuration schema](https://github.com/maximhq/bifrost/blob/310ffd6e4a27231083399c5f206b5ef8265f95e4/transports/config.schema.json).
