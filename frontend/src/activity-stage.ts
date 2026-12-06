import type {ActivityStage} from './generated/contracts';
import {translateSystemText} from './i18n.ts';

export function activityStageTitle(stage:Pick<ActivityStage,'title'|'titleSource'>,legacy=false):string {
 return stage.titleSource==='system'||stage.titleSource===undefined&&legacy?translateSystemText(stage.title):stage.title;
}
