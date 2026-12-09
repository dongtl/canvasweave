import type {Locale} from './contracts.js';
import {ApiError} from './domain.js';

/** Locale is optional intent metadata. Missing values retain the legacy behavior. */
export function normalizeLocale(value:unknown):Locale|undefined {
  if(value===undefined)return undefined;
  if(typeof value==='string'&&value.length<=100) {
    try {
      const language=Intl.getCanonicalLocales(value.trim())[0]?.split('-')[0];
      if(language==='en')return 'en';
      if(language==='zh')return 'zh-CN';
    }catch{/* Reject malformed language tags with the same public error. */}
  }
  throw new ApiError(400,'INVALID_LOCALE','不支持的交互语言，请选择 en 或 zh-CN');
}

/** Capture a new manual action's UI language; an absent header retains legacy behavior. */
export function localeFromHeader(header:string|string[]|undefined):Locale|undefined {
  if(typeof header!=='string')return undefined;
  const preferences=header.split(',').map((part,index)=>{
    const [tag,...parameters]=part.trim().split(';');
    const quality=parameters.find(value=>value.trim().startsWith('q='));
    return {tag,index,quality:quality?Number(quality.trim().slice(2)):1};
  }).filter(item=>Number.isFinite(item.quality)&&item.quality>0&&item.quality<=1)
    .sort((a,b)=>b.quality-a.quality||a.index-b.index);
  for(const preference of preferences) {
    try {const locale=normalizeLocale(preference.tag);if(locale)return locale;}catch{/* Try the next supported language. */}
  }
  return undefined;
}

/** Error presentation never alters an already captured chat or action intent. */
export function englishErrors(header:string|string[]|undefined):boolean {
  return localeFromHeader(header)==='en';
}

const messages:Record<string,string>={
  INVALID_DOWNLOAD_REQUEST:'Check the download request and select the files again.',
  INVALID_DOWNLOAD_SELECTION:'A selected file does not belong to this project. Select the intended files again.',
  DOWNLOAD_SELECTION_CHANGED:'The selected image position or file version changed. Confirm the current selection before downloading.',
  DOWNLOAD_EMPTY:'There are no files to download. Select saved files or produce a result first.',
  DOWNLOAD_FILE_UNAVAILABLE:'A selected file is unavailable or differs from its saved contents. No archive was created. Check the files and retry.',
  DOWNLOAD_TOO_LARGE:'This download exceeds the limit of 5000 files, 256 MiB per file or 1 GiB total. Download smaller batches.',
  DOWNLOAD_FAILED:'The files could not be packaged. No archive was created. Retry the download.',
  DOWNLOAD_CANCELLED:'The download was cancelled.',
  TASK_SUMMARY_STALE:'The task facts changed before the summary could be saved. Refresh the activity for the current results.',
  INVALID_SUMMARY_EVIDENCE:'The task summary evidence is invalid.',
  DELIVERY_REVIEW_ONLY:'This turn reviews existing results only. It cannot change the goal, plan, constraints or acceptance criteria.',
  MODEL_SETTINGS_CONFLICT:'Model choices changed elsewhere. Your draft is preserved. Reload, compare the latest choices and confirm before saving.',
  MODEL_CATALOG_CHANGED:'The model catalog changed. Reload and confirm the selection again.',
  CANVAS_MODEL_CHANGED:'Model choices changed after this preview. Refresh the update scope before confirming.',
  MODEL_SELECTION_INVALID:'Choose registered model profiles and a valid settings version.',
  MODEL_SERVICE_UNAVAILABLE:'The model configuration service is unavailable. Check the Agent and configuration. No new model task was submitted.',
  MODEL_UNAVAILABLE:'Credentials or a model profile are unavailable for this purpose. Check server configuration.',
  MODEL_CAPABILITY_UNAVAILABLE:'This model profile does not declare the required capability. Choose a compatible profile.',
  MODEL_GATEWAY_UNVERIFIED:'Image requests require a gateway route configured for one submission without retries or fallbacks.',
  MODEL_SNAPSHOT_REQUIRED:'The original run has no model snapshot. Start an explicit new task to use current model choices.',
  MODEL_CONNECTION_CHANGED:'The captured model connection changed. Restore it or explicitly start a new task.',
  MODEL_CONNECTION_INVALID:'Check the endpoint, model IDs, credential and capabilities. No model request was sent.',
  MODEL_CONNECTION_CONFLICT:'This registration ID was used with different details. Check the saved connections.',
  MODEL_CHECK_INVALID:'Select a registered profile, capability and explicit call budget for this check.',
  MODEL_CHECK_NOT_FOUND:'This model check is unavailable. Refresh the check history.',
  MODEL_ORIGIN_FORBIDDEN:'Change model settings from this application’s own page.',
  INVALID_LOCALE:'Choose English (en) or Simplified Chinese (zh-CN) as the interaction language.',
  INVALID_MESSAGE:'Enter a message and check its referenced items before sending.',
  INVALID_ACCEPTANCE:'Check the reported acceptance field and submit a corrected acceptance contract.',
  IDEMPOTENCY_CONFLICT:'This request ID was already used for different content or a different language. Check the existing run before sending a new request.',
  REVISION_CONFLICT:'The project changed. Refresh its current state and apply your change again.',
  TASK_NOT_FOUND:'This project is unavailable. Return to the project list and select an existing project.',
  NODE_NOT_FOUND:'A referenced step is unavailable. Refresh the canvas and select it again.',
  ASSET_NOT_FOUND:'A referenced file is unavailable in this project. Select an existing file.',
  INVALID_ASSET:'A material reference is unavailable in this project. Read its current assets and use an owned asset ID.',
  ASSET_REFERENCE_VERSION_UNDECLARED:'This asset has no declared version. Omit version and copy its current asset reference; a canvas display version is not an asset version.',
  ASSET_REFERENCE_VERSION_MISMATCH:'The material reference version does not match the asset’s declared version. Read the current asset reference and copy its exact version.',
  ASSET_REFERENCE_MIME_MISMATCH:'The material reference MIME type does not match the asset. Copy its actual mimeType; a document cannot be used as an image asset.',
  ASSET_VERSION_CONFLICT:'The selected image version changed. Refresh the canvas and select the intended version again.',
  IMAGE_VERSION_CONFLICT:'The selected image version changed. Refresh the canvas and select the intended version again.',
  INVALID_CANVAS_CONTEXT:'The selected canvas positions and file versions do not match. Select the images again.',
  ACTIVITY_CONFLICT:'The active task changed. Refresh activity details and select the intended task again.',
  ACTIVITY_SCOPE_CHANGED:'The output versions or review scope changed. Refresh the activity before requesting a review.',
  DELIVERY_SCOPE_CHANGED:'This update changes the reviewed delivery scope. Submit only the completion status, or review the changed scope first.',
  QUESTION_CLOSED:'This question has already been answered or stopped. Check the latest task status before continuing.',
  RUN_FINISHED:'This run has ended or its outcome needs verification. Check the activity before continuing.',
  RUN_CANCELLED:'This run was cancelled or replaced. Check the latest activity.',
  GOAL_STOPPED:'This task has stopped. Send a new message to begin a new task.',
  GOAL_NOT_READY:'This task still has unfinished steps, changes or questions. Check the current activity.',
  REVIEW_ONLY:'This turn only reviews existing outputs. Send a separate instruction to request new execution.',
  AGENT_NOT_CONFIGURED:'The Agent service is unavailable or not configured. Check the service settings and status.',
  AGENT_UNAVAILABLE:'The Agent service is unavailable. Check the service status and existing activity before trying again.',
  UNAUTHORIZED:'This request is not authorized. Check the service connection settings.',
  REQUEST_BODY_TOO_LARGE:'The JSON request exceeds the 1 MiB transport limit. No content was saved or truncated. Upload larger source materials as files; this limit is separate from the model context window.',
  FILE_TOO_LARGE:'The upload exceeds the allowed size. Choose a smaller file or split the upload.',
  INVALID_MULTIPART:'The upload is incomplete or malformed and was not saved. Select the files again and retry the upload.',
  UNSUPPORTED_FILE_TYPE:'This file type is not supported. Choose a supported document or image file.',
  INTERNAL_ERROR:'The request could not be completed. Check the latest project and activity status. If the problem continues, share the request ID for troubleshooting.'
};

/** Never reuse provider responses or user input as translated error guidance. */
export function englishErrorMessage(code:string,status:number):string {
  return messages[code]??(status>=500
    ?'This service is currently unavailable. Check the latest activity and service status before trying again later.'
    :status===409?'The project state conflicts with this request. Refresh the project and check the latest activity before continuing.'
    :'This request could not be accepted. Check the supplied values and referenced items, then refresh the project before continuing.');
}
