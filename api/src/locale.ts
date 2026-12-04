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
  INVALID_LOCALE:'Choose English (en) or Simplified Chinese (zh-CN) as the interaction language.',
  INVALID_MESSAGE:'Enter a message and check its referenced items before sending.',
  IDEMPOTENCY_CONFLICT:'This request ID was already used for different content or a different language. Check the existing run before sending a new request.',
  REVISION_CONFLICT:'The project changed. Refresh its current state and apply your change again.',
  TASK_NOT_FOUND:'This project is unavailable. Return to the project list and select an existing project.',
  NODE_NOT_FOUND:'A referenced step is unavailable. Refresh the canvas and select it again.',
  ASSET_NOT_FOUND:'A referenced file is unavailable in this project. Select an existing file.',
  ASSET_VERSION_CONFLICT:'The selected image version changed. Refresh the canvas and select the intended version again.',
  IMAGE_VERSION_CONFLICT:'The selected image version changed. Refresh the canvas and select the intended version again.',
  INVALID_CANVAS_CONTEXT:'The selected canvas positions and file versions do not match. Select the images again.',
  ACTIVITY_CONFLICT:'The active task changed. Refresh activity details and select the intended task again.',
  ACTIVITY_SCOPE_CHANGED:'The output versions or review scope changed. Refresh the activity before requesting a review.',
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
